use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use jumpgate_ssh::sftp::{DirEntry, SftpClient};
use jumpgate_ssh::transfer::{CancelFlag, Progress, Report};
use tauri::ipc::Channel;
use tauri::State;

use crate::commands::ssh::ssh_session;
use crate::error::CmdResult;
use crate::state::AppState;

async fn client(state: &AppState, session_id: &str) -> CmdResult<Arc<SftpClient>> {
    let s = ssh_session(state, session_id).await?;
    let mut slot = s.sftp.lock().await;
    if let Some(c) = slot.as_ref() {
        return Ok(c.clone());
    }
    let c = Arc::new(SftpClient::open(&s.conn).await?);
    *slot = Some(c.clone());
    Ok(c)
}

/// Starts SFTP on the session's connection and returns the home directory.
#[tauri::command]
pub async fn sftp_home(state: State<'_, AppState>, session_id: String) -> CmdResult<String> {
    Ok(client(&state, &session_id).await?.home().await?)
}

#[tauri::command]
pub async fn sftp_list(state: State<'_, AppState>, session_id: String, path: String) -> CmdResult<Vec<DirEntry>> {
    let c = client(&state, &session_id).await?;
    let path = c.canonicalize(&path).await.unwrap_or(path);
    Ok(c.list(&path).await?)
}

#[tauri::command]
pub async fn sftp_mkdir(state: State<'_, AppState>, session_id: String, path: String) -> CmdResult<()> {
    Ok(client(&state, &session_id).await?.mkdir(&path).await?)
}

#[tauri::command]
pub async fn sftp_rename(state: State<'_, AppState>, session_id: String, from: String, to: String) -> CmdResult<()> {
    Ok(client(&state, &session_id).await?.rename(&from, &to).await?)
}

#[tauri::command]
pub async fn sftp_remove(state: State<'_, AppState>, session_id: String, path: String) -> CmdResult<()> {
    Ok(client(&state, &session_id).await?.remove(&path).await?)
}

/// Sends progress to the UI at most ~10 times a second (and always the
/// last update of a file or of the scan).
struct Reporter {
    channel: Channel<Progress>,
    last: std::sync::Mutex<Instant>,
}

impl Reporter {
    fn new(channel: Channel<Progress>) -> Self {
        Self { channel, last: std::sync::Mutex::new(Instant::now() - Duration::from_secs(1)) }
    }

    fn report(&self, p: &Progress) {
        let mut last = self.last.lock().unwrap();
        let finished = p.done == p.total && !p.scanning;
        if finished || last.elapsed() >= Duration::from_millis(100) {
            *last = Instant::now();
            let _ = self.channel.send(p.clone());
        }
    }
}

/// Registers a transfer so [`sftp_cancel`] can stop it; unregisters on drop.
struct Running<'a> {
    state: &'a AppState,
    id: String,
    cancel: CancelFlag,
}

impl<'a> Running<'a> {
    fn new(state: &'a AppState, id: String) -> Self {
        let cancel = CancelFlag::default();
        state.transfers.lock().unwrap().insert(id.clone(), cancel.clone());
        Self { state, id, cancel }
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.state.transfers.lock().unwrap().remove(&self.id);
    }
}

/// A cancelled transfer fails with exactly "cancelled", which the UI shows
/// as such; other errors read as one line.
fn finish(result: anyhow::Result<Report>) -> CmdResult<Report> {
    result.map_err(|e| anyhow::anyhow!(jumpgate_ssh::transfer::describe(&e)).into())
}

/// Copies a remote file or folder to `local` (the path of the copy).
#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    session_id: String,
    transfer_id: String,
    remote: String,
    local: PathBuf,
    on_progress: Channel<Progress>,
) -> CmdResult<Report> {
    let c = client(&state, &session_id).await?;
    let running = Running::new(&state, transfer_id);
    let reporter = Reporter::new(on_progress);
    let report = |p: &Progress| reporter.report(p);
    finish(c.download(&remote, &local, &running.cancel, &report).await)
}

/// Copies a local file or folder to `remote` (the path of the copy).
#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    session_id: String,
    transfer_id: String,
    local: PathBuf,
    remote: String,
    on_progress: Channel<Progress>,
) -> CmdResult<Report> {
    let c = client(&state, &session_id).await?;
    let running = Running::new(&state, transfer_id);
    let reporter = Reporter::new(on_progress);
    let report = |p: &Progress| reporter.report(p);
    finish(c.upload(&local, &remote, &running.cancel, &report).await)
}

/// Stops a running transfer; it ends with the error "cancelled".
#[tauri::command]
pub fn sftp_cancel(state: State<'_, AppState>, transfer_id: String) {
    if let Some(flag) = state.transfers.lock().unwrap().get(&transfer_id) {
        flag.cancel();
    }
}

/// Whether something exists at a local path (to ask before replacing it).
#[tauri::command]
pub fn local_path_exists(path: PathBuf) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}
