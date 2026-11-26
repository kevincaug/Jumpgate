use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ca_ssh::sftp::{DirEntry, SftpClient};
use serde_json::json;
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

/// Reports `{done, total}` at most ~10 times a second.
fn progress_reporter(ch: Channel<serde_json::Value>) -> impl FnMut(u64, u64) {
    let mut last = Instant::now() - Duration::from_secs(1);
    move |done, total| {
        if done == total || last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            let _ = ch.send(json!({ "done": done, "total": total }));
        }
    }
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    session_id: String,
    remote: String,
    local: PathBuf,
    on_progress: Channel<serde_json::Value>,
) -> CmdResult<()> {
    let c = client(&state, &session_id).await?;
    c.download(&remote, &local, progress_reporter(on_progress)).await?;
    Ok(())
}

#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    session_id: String,
    local: PathBuf,
    remote: String,
    on_progress: Channel<serde_json::Value>,
) -> CmdResult<()> {
    let c = client(&state, &session_id).await?;
    c.upload(&local, &remote, progress_reporter(on_progress)).await?;
    Ok(())
}
