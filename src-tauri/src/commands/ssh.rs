use std::sync::Arc;

use jumpgate_core::{Connection, Tunnel, TunnelKind};
use jumpgate_ssh::forward::{self, Forward};
use jumpgate_ssh::shell::{open_shell, ShellEvent};
use jumpgate_ssh::SshConnection;
use serde::Serialize;
use serde_json::json;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;
use uuid::Uuid;

use crate::error::{bail_cmd, CmdResult};
use crate::hops::{hop_infos, hops_for};
use crate::prompts::SessionUi;
use crate::state::{AppState, SessionSlot, SshSession, TunnelState};

fn send_json(ch: &Channel<InvokeResponseBody>, value: serde_json::Value) {
    let _ = ch.send(InvokeResponseBody::Json(value.to_string()));
}

/// Opens an SSH terminal session. `session_id` is chosen by the UI so the tab
/// can cancel while connecting. Terminal output arrives on `on_event` as raw
/// bytes; status changes arrive as JSON objects with a `type` field.
#[tauri::command]
pub async fn ssh_open(
    state: State<'_, AppState>,
    session_id: String,
    connection_id: Uuid,
    cols: u32,
    rows: u32,
    on_event: Channel<InvokeResponseBody>,
    adhoc: Option<Connection>,
) -> CmdResult<()> {
    let (hops, settings, targets) = {
        let doc = with_adhoc(&state.doc.lock().unwrap(), adhoc.as_ref());
        let vault = state.vault.lock().unwrap();
        let agent = state.settings.lock().unwrap().ssh.agent_location();
        let hops = hops_for(&doc, vault.as_ref(), connection_id, &agent)?;
        let conn = doc.connection(connection_id).cloned().ok_or_else(|| anyhow::anyhow!("connection not found"))?;
        (hops, conn.ssh, mark_unsaved(hop_infos(&doc, connection_id), adhoc.as_ref()))
    };
    let banner_ch = on_event.clone();
    let ui = Arc::new(SessionUi::new(
        state.prompts.clone(),
        session_id.clone(),
        Box::new(move |text| send_json(&banner_ch, json!({ "type": "banner", "text": text }))),
        targets,
    ));
    let known_hosts = state.known_hosts.clone();
    let term = settings.term.clone();
    let startup = settings.startup_command.clone();
    let task = tokio::spawn(async move {
        let conn = SshConnection::connect(hops, known_hosts, ui).await?;
        let (writer, reader) = open_shell(&conn, &term, cols, rows, startup.as_deref()).await?;
        Ok::<_, jumpgate_ssh::client::SshError>((conn, writer, reader))
    });
    state.sessions.lock().await.insert(session_id.clone(), SessionSlot::Connecting(task.abort_handle()));

    let outcome = task.await;
    let mut sessions = state.sessions.lock().await;
    let still_wanted = matches!(sessions.get(&session_id), Some(SessionSlot::Connecting(_)));
    let (conn, writer, mut reader) = match outcome {
        Ok(Ok(parts)) if still_wanted => parts,
        Ok(Ok((conn, writer, _))) => {
            writer.close().await;
            conn.disconnect().await;
            bail_cmd!("cancelled");
        }
        Ok(Err(e)) => {
            sessions.remove(&session_id);
            return Err(e.into());
        }
        Err(_) => {
            sessions.remove(&session_id);
            bail_cmd!("cancelled");
        }
    };

    let out = on_event.clone();
    let log: Arc<std::sync::Mutex<Option<crate::logging::SessionLog>>> = Default::default();
    let log_for_reader = log.clone();
    let reader_task = tokio::spawn(async move {
        while let Some(ev) = reader.next().await {
            match ev {
                ShellEvent::Output(bytes) => {
                    if let Some(l) = log_for_reader.lock().unwrap().as_mut() {
                        if let Err(e) = l.write(&bytes) {
                            tracing::warn!("session log: {e:#}");
                        }
                    }
                    if out.send(InvokeResponseBody::Raw(bytes)).is_err() {
                        break;
                    }
                }
                ShellEvent::Exit(code) => send_json(&out, json!({ "type": "closed", "exitCode": code })),
            }
        }
    });

    let session = Arc::new(SshSession {
        connection_id,
        conn: Arc::new(conn),
        shell: writer,
        reader: reader_task.abort_handle(),
        tunnels: Default::default(),
        sftp: Default::default(),
        log,
    });
    sessions.insert(session_id, SessionSlot::Ssh(session.clone()));
    drop(sessions);

    for t in settings.tunnels.iter().filter(|t| t.auto_start) {
        let state = start_tunnel(&session, t).await;
        session.tunnels.lock().await.insert(t.id, state);
    }
    send_json(&on_event, json!({ "type": "connected" }));
    Ok(())
}

pub async fn ssh_session(state: &AppState, session_id: &str) -> CmdResult<Arc<SshSession>> {
    match state.sessions.lock().await.get(session_id) {
        Some(SessionSlot::Ssh(s)) => Ok(s.clone()),
        Some(_) => bail_cmd!("still connecting"),
        None => bail_cmd!("the session is closed"),
    }
}

#[tauri::command]
pub async fn ssh_input(state: State<'_, AppState>, session_id: String, data: String) -> CmdResult<()> {
    let s = ssh_session(&state, &session_id).await?;
    s.shell.write(data.into_bytes()).await?;
    Ok(())
}

#[tauri::command]
pub async fn ssh_resize(state: State<'_, AppState>, session_id: String, cols: u32, rows: u32) -> CmdResult<()> {
    if let Ok(s) = ssh_session(&state, &session_id).await {
        s.shell.resize(cols, rows).await?;
    }
    Ok(())
}

/// Closes any kind of session (also cancels one that is still connecting).
#[tauri::command]
pub async fn session_close(state: State<'_, AppState>, session_id: String) -> CmdResult<()> {
    state.prompts.cancel_session(&session_id);
    let slot = state.sessions.lock().await.remove(&session_id);
    match slot {
        Some(SessionSlot::Connecting(abort)) => abort.abort(),
        Some(SessionSlot::Ssh(s)) => s.shutdown().await,
        Some(SessionSlot::Rdp(r)) => crate::commands::rdp::shutdown(r),
        None => {}
    }
    Ok(())
}

/// The document plus a quick-connect connection, which is never saved.
pub fn with_adhoc(doc: &jumpgate_core::Document, adhoc: Option<&Connection>) -> jumpgate_core::Document {
    let mut d = doc.clone();
    if let Some(a) = adhoc {
        d.connections.retain(|c| c.id != a.id);
        d.connections.push(a.clone());
    }
    d
}

/// Quick-connect hops have nothing to save login details to.
pub fn mark_unsaved(mut hops: Vec<crate::hops::HopInfo>, adhoc: Option<&Connection>) -> Vec<crate::hops::HopInfo> {
    if let Some(a) = adhoc {
        for h in hops.iter_mut().filter(|h| h.connection_id == a.id) {
            h.saved = false;
        }
    }
    hops
}

// ---------------------------------------------------------------- session logs

/// Starts recording a terminal's output to `path` (appending).
#[tauri::command]
pub async fn session_log_start(state: State<'_, AppState>, session_id: String, path: String, header: String) -> CmdResult<()> {
    let s = ssh_session(&state, &session_id).await?;
    let log = crate::logging::SessionLog::open(std::path::Path::new(&path), &header)?;
    *s.log.lock().unwrap() = Some(log);
    Ok(())
}

#[tauri::command]
pub async fn session_log_stop(state: State<'_, AppState>, session_id: String) -> CmdResult<()> {
    if let Ok(s) = ssh_session(&state, &session_id).await {
        s.log.lock().unwrap().take();
    }
    Ok(())
}

/// Reads a small text file the user picked (e.g. a colour scheme to import).
#[tauri::command]
pub fn read_text_file(path: String) -> CmdResult<String> {
    let meta = std::fs::metadata(&path)?;
    if meta.len() > 2 * 1024 * 1024 {
        bail_cmd!("the file is too large");
    }
    Ok(std::fs::read_to_string(&path)?)
}

// ---------------------------------------------------------------- tunnels

async fn start_tunnel(session: &SshSession, t: &Tunnel) -> TunnelState {
    let conn = session.conn.clone();
    let bind = if t.bind_host.trim().is_empty() { "127.0.0.1" } else { t.bind_host.trim() };
    let result: anyhow::Result<Forward> = match t.kind {
        TunnelKind::Local => forward::local(conn, bind, t.bind_port, t.dest_host.clone(), t.dest_port).await,
        TunnelKind::Remote => forward::remote(conn, bind, t.bind_port, t.dest_host.clone(), t.dest_port).await,
        TunnelKind::Dynamic => forward::dynamic(conn, bind, t.bind_port).await,
    };
    match result {
        Ok(f) => TunnelState { forward: Some(f), error: None },
        Err(e) => TunnelState { forward: None, error: Some(format!("{e:#}")) },
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    id: Uuid,
    kind: TunnelKind,
    label: String,
    active: bool,
    description: Option<String>,
    error: Option<String>,
}

fn tunnel_label(t: &Tunnel) -> String {
    match t.kind {
        TunnelKind::Local => format!("L {}:{} → {}:{}", t.bind_host, t.bind_port, t.dest_host, t.dest_port),
        TunnelKind::Remote => format!("R {}:{} → {}:{}", t.bind_host, t.bind_port, t.dest_host, t.dest_port),
        TunnelKind::Dynamic => format!("D SOCKS {}:{}", t.bind_host, t.bind_port),
    }
}

#[tauri::command]
pub async fn tunnel_list(state: State<'_, AppState>, session_id: String) -> CmdResult<Vec<TunnelStatus>> {
    let s = ssh_session(&state, &session_id).await?;
    let specs = {
        let doc = state.doc.lock().unwrap();
        doc.connection(s.connection_id).map(|c| c.ssh.tunnels.clone()).unwrap_or_default()
    };
    let tunnels = s.tunnels.lock().await;
    Ok(specs
        .iter()
        .map(|t| {
            let st = tunnels.get(&t.id);
            TunnelStatus {
                id: t.id,
                kind: t.kind,
                label: tunnel_label(t),
                active: st.is_some_and(|s| s.forward.is_some()),
                description: st.and_then(|s| s.forward.as_ref()).map(|f| f.description.clone()),
                error: st.and_then(|s| s.error.clone()),
            }
        })
        .collect())
}

#[tauri::command]
pub async fn tunnel_set(state: State<'_, AppState>, session_id: String, tunnel_id: Uuid, active: bool) -> CmdResult<()> {
    let s = ssh_session(&state, &session_id).await?;
    let spec = {
        let doc = state.doc.lock().unwrap();
        doc.connection(s.connection_id).and_then(|c| c.ssh.tunnels.iter().find(|t| t.id == tunnel_id).cloned())
    };
    let Some(spec) = spec else { bail_cmd!("tunnel not found") };
    let previous = s.tunnels.lock().await.remove(&tunnel_id);
    if let Some(f) = previous.and_then(|p| p.forward) {
        f.stop().await;
    }
    if active {
        let st = start_tunnel(&s, &spec).await;
        let err = st.error.clone();
        s.tunnels.lock().await.insert(tunnel_id, st);
        if let Some(e) = err {
            bail_cmd!("{e}");
        }
    }
    Ok(())
}

/// The keys the SSH agent offers, for checking the agent setting. `path` is
/// the agent path as typed in Settings (empty: the system's agent).
#[tauri::command]
pub async fn ssh_agent_keys(path: String) -> CmdResult<Vec<jumpgate_ssh::agent::AgentKey>> {
    let location = crate::settings::SshPrefs { agent_path: path }.agent_location();
    match jumpgate_ssh::agent::list_keys(&location).await {
        Ok(keys) => Ok(keys),
        Err(e) => bail_cmd!("{e}"),
    }
}
