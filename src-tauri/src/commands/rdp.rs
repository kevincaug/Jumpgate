use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use jumpgate_core::Protocol;
use jumpgate_rdp::cert::CertPrompt;
use jumpgate_rdp::session::{CertVerifier, Stream};
use jumpgate_rdp::{Input, Output, RdpParams};
use jumpgate_ssh::client::{LoginPrompt, SecretKind, SecretPrompt};
use jumpgate_ssh::{Interaction, SshConnection};
use serde::Deserialize;
use serde_json::json;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::{bail_cmd, CmdResult};
use crate::hops::{effective_username, hop_infos, hops_for};
use crate::prompts::{PromptBroker, SessionUi};
use crate::state::{AppState, RdpSession, SessionSlot};

fn send_json(ch: &Channel<InvokeResponseBody>, value: serde_json::Value) {
    let _ = ch.send(InvokeResponseBody::Json(value.to_string()));
}

struct UiCertVerifier {
    broker: Arc<PromptBroker>,
    session_id: String,
}

#[async_trait]
impl CertVerifier for UiCertVerifier {
    async fn verify(&self, prompt: CertPrompt) -> bool {
        self.broker.ask(&self.session_id, "rdpCertificate", prompt).await.and_then(|v| v.as_bool()).unwrap_or(false)
    }
}

/// How many times to ask again after the server rejects the user name or password.
const MAX_LOGON_ATTEMPTS: usize = 3;

enum AttemptError {
    /// The server rejected the credentials; asking for others may help.
    Logon(String),
    Cancelled,
    Other(String),
}

/// Opens an embedded RDP session. Screen updates arrive on `on_event` as
/// binary messages (see `jumpgate_rdp::session::encode_frame`); everything else as
/// JSON objects with a `type` field.
///
/// A missing user name or password is asked for first; if the server
/// rejects the logon (NLA), the user is asked again, up to three times.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn rdp_open(
    state: State<'_, AppState>,
    session_id: String,
    connection_id: Uuid,
    width: u16,
    height: u16,
    scale_factor: u32,
    on_event: Channel<InvokeResponseBody>,
    adhoc: Option<jumpgate_core::Connection>,
) -> CmdResult<()> {
    let (conn, hops, mut username, mut password, infos) = {
        let doc = crate::commands::ssh::with_adhoc(&state.doc.lock().unwrap(), adhoc.as_ref());
        let vault = state.vault.lock().unwrap();
        let conn = doc.connection(connection_id).cloned().ok_or_else(|| anyhow::anyhow!("connection not found"))?;
        if conn.protocol != Protocol::Rdp {
            bail_cmd!("not an RDP connection");
        }
        let agent = state.settings.lock().unwrap().ssh.agent_location();
        let hops = hops_for(&doc, vault.as_ref(), connection_id, &agent)?;
        let username = effective_username(&doc, &conn);
        let password = conn
            .credential_id
            .and_then(|id| vault.as_ref().and_then(|v| v.get(id)))
            .and_then(|s| s.password.clone())
            .filter(|p| !p.is_empty())
            .map(Zeroizing::new);
        (conn, hops, username, password, crate::commands::ssh::mark_unsaved(hop_infos(&doc, connection_id), adhoc.as_ref()))
    };
    let ui = Arc::new(SessionUi::new(state.prompts.clone(), session_id.clone(), Box::new(|_| {}), infos));
    // The RDP server itself comes after its SSH gateways in the hop numbering.
    let rdp_hop = hops.len();
    let host = conn.host.trim().to_string();
    let port = conn.effective_port();

    // Through an SSH gateway: connect the SSH chain once (on the main runtime).
    let gateway: Option<Arc<SshConnection>> = if hops.is_empty() {
        None
    } else {
        Some(Arc::new(SshConnection::connect(hops, state.known_hosts.clone(), ui.clone()).await?))
    };

    let (w, h) = match (conn.rdp.width, conn.rdp.height) {
        (Some(w), Some(h)) if w >= 200 && h >= 200 => (w, h),
        _ => (width.clamp(200, 8192) & !1, height.clamp(200, 8192)),
    };

    let mut asked_login = false;
    let mut typed_password: Option<Zeroizing<String>> = None;
    let mut rejected: Option<String> = None;
    for attempt in 0..MAX_LOGON_ATTEMPTS {
        // Ask for what is missing, or for everything after a rejected logon.
        if rejected.is_some() || username.is_none() {
            let prompt = LoginPrompt {
                host: conn.name.clone(),
                hop: rdp_hop,
                username: username.clone(),
                retry: rejected.is_some(),
                error: rejected.clone(),
            };
            let Some((u, p)) = ui.ask_login(prompt).await else { bail_cmd!("cancelled") };
            username = Some(u);
            password = Some(p.clone());
            typed_password = Some(p);
            asked_login = true;
        } else if password.is_none() {
            let prompt = SecretPrompt {
                host: conn.name.clone(),
                username: username.clone().unwrap_or_default(),
                kind: SecretKind::Password,
                retry: false,
                hop: rdp_hop,
            };
            let Some(p) = ui.ask_secret(prompt).await else { bail_cmd!("cancelled") };
            password = Some(p.clone());
            typed_password = Some(p);
        }

        // A fresh tunnel through the gateway for every attempt.
        let tunnel = match &gateway {
            None => None,
            Some(ssh) => {
                let channel = ssh
                    .open_tcp(&host, port)
                    .await
                    .map_err(|e| anyhow::anyhow!("the gateway could not reach {host}:{port}: {e}"))?;
                // Bridge the SSH channel to a plain in-memory pipe the RDP thread can own.
                let (near, mut far) = tokio::io::duplex(256 * 1024);
                tokio::spawn(async move {
                    let mut channel = channel;
                    let _ = tokio::io::copy_bidirectional(&mut far, &mut channel).await;
                });
                Some(near)
            }
        };
        let params = RdpParams {
            host: host.clone(),
            port,
            username: username.clone().unwrap_or_default(),
            password: password.clone().unwrap_or_default(),
            domain: conn.rdp.domain.clone(),
            width: w,
            height: h,
            scale_factor: if conn.rdp.width.is_some() { 100 } else { scale_factor.clamp(100, 500) },
            client_name: hostname(),
            clipboard: conn.rdp.clipboard,
        };
        let outcome =
            attempt_session(&state, &session_id, params, tunnel, gateway.clone(), conn.rdp.ignore_certificate, &on_event)
                .await;
        match outcome {
            Ok(()) => {
                // Logged on, so whatever was typed is right: save it if asked to.
                if asked_login {
                    ui.login_accepted(rdp_hop, username.as_deref().unwrap_or_default(), typed_password.as_ref()).await;
                } else if let Some(pw) = &typed_password {
                    ui.secret_accepted(rdp_hop, SecretKind::Password, pw).await;
                }
                send_json(&on_event, json!({ "type": "connected" }));
                return Ok(());
            }
            Err(AttemptError::Logon(reason)) if attempt + 1 < MAX_LOGON_ATTEMPTS => rejected = Some(reason),
            Err(AttemptError::Logon(reason)) => bail_cmd!("{reason}"),
            Err(AttemptError::Cancelled) => bail_cmd!("cancelled"),
            Err(AttemptError::Other(e)) => bail_cmd!("{e}"),
        }
    }
    bail_cmd!("the server did not accept the logon")
}

/// One connection attempt: starts the session thread, registers the
/// session, and waits until it is logged on or has failed.
async fn attempt_session(
    state: &AppState,
    session_id: &str,
    params: RdpParams,
    tunnel: Option<tokio::io::DuplexStream>,
    gateway: Option<Arc<SshConnection>>,
    skip_cert: bool,
    on_event: &Channel<InvokeResponseBody>,
) -> Result<(), AttemptError> {
    let (input_tx, input_rx) = mpsc::unbounded_channel::<Input>();
    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    let (ready_tx, ready_rx) = oneshot::channel::<Result<(), AttemptError>>();
    let certs = state.rdp_certs.clone();
    let verifier = UiCertVerifier { broker: state.prompts.clone(), session_id: session_id.to_string() };
    let events = on_event.clone();

    // IronRDP's session future is not Send, so each session gets a thread
    // with its own single-threaded runtime.
    std::thread::Builder::new()
        .name(format!("rdp-{}", &session_id[..8.min(session_id.len())]))
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                Ok(rt) => rt,
                Err(e) => {
                    let _ = ready_tx.send(Err(AttemptError::Other(e.to_string())));
                    return;
                }
            };
            rt.block_on(async move {
                let work = async {
                    let (stream, client_addr): (Box<dyn Stream>, SocketAddr) = match tunnel {
                        Some(t) => (Box::new(t), SocketAddr::from(([127, 0, 0, 1], 0))),
                        None => {
                            let tcp = tokio::time::timeout(
                                Duration::from_secs(20),
                                tokio::net::TcpStream::connect((params.host.as_str(), params.port)),
                            )
                            .await
                            .map_err(|_| anyhow::anyhow!("could not reach {}:{}: timed out", params.host, params.port))?
                            .map_err(|e| anyhow::anyhow!("could not reach {}:{}: {e}", params.host, params.port))?;
                            let _ = tcp.set_nodelay(true);
                            let addr = tcp.local_addr()?;
                            (Box::new(tcp), addr)
                        }
                    };
                    jumpgate_rdp::connect(stream, client_addr, &params, &certs, &verifier, skip_cert).await
                };
                let connected = tokio::select! {
                    r = work => r,
                    _ = cancel_rx => return,
                };
                let connected = match connected {
                    Ok(c) => {
                        let _ = ready_tx.send(Ok(()));
                        c
                    }
                    Err(e) => {
                        let err = match e.downcast_ref::<jumpgate_rdp::session::RdpError>() {
                            Some(jumpgate_rdp::session::RdpError::LogonFailed(reason)) => AttemptError::Logon(reason.clone()),
                            _ => AttemptError::Other(format!("{e:#}")),
                        };
                        let _ = ready_tx.send(Err(err));
                        return;
                    }
                };
                let ev = events.clone();
                let emit = move |out: Output| match out {
                    Output::Frame(bytes) | Output::PointerBitmap(bytes) => {
                        let _ = ev.send(InvokeResponseBody::Raw(bytes));
                    }
                    Output::DesktopSize { width, height } => {
                        send_json(&ev, json!({ "type": "desktopSize", "width": width, "height": height }))
                    }
                    Output::PointerDefault => send_json(&ev, json!({ "type": "pointer", "mode": "default" })),
                    Output::PointerHidden => send_json(&ev, json!({ "type": "pointer", "mode": "hidden" })),
                    Output::PointerPosition { .. } => {}
                    Output::ResizeUnsupported => send_json(&ev, json!({ "type": "resizeUnsupported" })),
                    Output::ClipboardText(text) => send_json(&ev, json!({ "type": "clipboard", "text": text })),
                };
                // From here on, closing the input channel ends the session.
                let result = jumpgate_rdp::run(connected, input_rx, emit).await;
                let reason = match result {
                    Ok(jumpgate_rdp::Ended::Disconnected(r)) => r,
                    Err(e) => format!("{e:#}"),
                };
                send_json(&events, json!({ "type": "closed", "reason": reason }));
            });
        })
        .map_err(|e| AttemptError::Other(format!("could not start the session thread: {e}")))?;

    // Register the session before waiting, so closing the tab can cancel the attempt:
    // `cancel_tx` lives until connecting finishes, and dropping it aborts the thread.
    state.sessions.lock().await.insert(session_id.to_string(), SessionSlot::Rdp(RdpSession { input: input_tx, gateway }));
    let mut ready_rx = ready_rx;
    let ready = loop {
        tokio::select! {
            r = &mut ready_rx => break r,
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                if !state.sessions.lock().await.contains_key(session_id) {
                    drop(cancel_tx);
                    return Err(AttemptError::Cancelled);
                }
            }
        }
    };
    drop(cancel_tx);
    match ready {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => {
            // The thread has ended; forget this attempt's session.
            state.sessions.lock().await.remove(session_id);
            Err(e)
        }
        Err(_) => {
            state.sessions.lock().await.remove(session_id);
            Err(AttemptError::Cancelled)
        }
    }
}

/// Asks the session to log off gracefully, then tears it down.
pub fn shutdown(r: RdpSession) {
    let _ = r.input.send(Input::Close);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        drop(r.input);
        if let Some(gw) = r.gateway {
            gw.disconnect().await;
        }
    });
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum InputEvent {
    Move { x: u16, y: u16 },
    Button { button: u8, down: bool },
    Wheel { vertical: bool, units: i16 },
    Key { code: u16, down: bool },
    Char { ch: char, down: bool },
    ReleaseAll,
    Resize { width: u16, height: u16 },
    Clipboard { text: String },
}

#[tauri::command]
pub async fn rdp_input(state: State<'_, AppState>, session_id: String, events: Vec<InputEvent>) -> CmdResult<()> {
    let sessions = state.sessions.lock().await;
    let Some(SessionSlot::Rdp(r)) = sessions.get(&session_id) else { bail_cmd!("the session is closed") };
    for ev in events {
        let input = match ev {
            InputEvent::Move { x, y } => Input::MouseMove { x, y },
            InputEvent::Button { button, down } => Input::MouseButton { button, down },
            InputEvent::Wheel { vertical, units } => Input::Wheel { vertical, units },
            InputEvent::Key { code, down } => Input::Key { scancode: code, down },
            InputEvent::Char { ch, down } => Input::Unicode { ch, down },
            InputEvent::ReleaseAll => Input::ReleaseAll,
            InputEvent::Resize { width, height } => Input::Resize { width, height },
            InputEvent::Clipboard { text } => Input::ClipboardText(text),
        };
        if r.input.send(input).is_err() {
            bail_cmd!("the session has ended");
        }
    }
    Ok(())
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "Jumpgate".into())
}
