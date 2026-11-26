use std::net::SocketAddr;

use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use ironrdp_connector::connection_activation::ConnectionActivationState;
use ironrdp_connector::{BitmapConfig, ConnectionOutcome, ConnectionResult, Credentials, DesktopSize, ServerName};
use ironrdp_core::WriteBuf;
use ironrdp_displaycontrol::client::DisplayControlClient;
use ironrdp_displaycontrol::pdu::MonitorLayoutEntry;
use ironrdp_dvc::DrdynvcClient;
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_input::{Database, MouseButton, MousePosition, Operation, Scancode, WheelRotations};
use ironrdp_pdu::geometry::InclusiveRectangle;
use ironrdp_pdu::rdp::capability_sets::{client_codecs_capabilities, MajorPlatformType};
use ironrdp_session::image::DecodedImage;
use ironrdp_session::{ActiveStageBuilder, ActiveStageOutput};
use ironrdp_tokio::{single_sequence_step_read, split_tokio_framed, FramedWrite, NetworkClient, TokioFramed};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::cert::{fingerprint, CertPrompt, CertStatus, CertStore};
use crate::clipboard::{ChannelBackend, ClipAction, ClipEvent, ClipboardState};

/// What is needed to log on to an RDP server.
pub struct RdpParams {
    /// Server name, used for TLS and for NLA's service principal name.
    pub host: String,
    pub port: u16,
    /// `user`, `DOMAIN\user` or `user@domain`.
    pub username: String,
    pub password: Zeroizing<String>,
    pub domain: Option<String>,
    pub width: u16,
    pub height: u16,
    /// Desktop scale in percent; 100 means no scaling.
    pub scale_factor: u32,
    /// Name this computer reports to the server.
    pub client_name: String,
    /// Share clipboard text with the server.
    pub clipboard: bool,
}

/// Asks the user whether to trust a server certificate.
#[async_trait]
pub trait CertVerifier: Send + Sync {
    async fn verify(&self, prompt: CertPrompt) -> bool;
}

/// Input from the UI.
#[derive(Debug)]
pub enum Input {
    MouseMove { x: u16, y: u16 },
    /// `button` uses DOM numbering (0 left, 1 middle, 2 right, 3 back, 4 forward).
    MouseButton { button: u8, down: bool },
    Wheel { vertical: bool, units: i16 },
    /// PS/2 set-1 scancode; extended keys carry the 0xE0 prefix (e.g. 0xE048 = Up).
    Key { scancode: u16, down: bool },
    Unicode { ch: char, down: bool },
    /// Release every pressed key and button (the tab lost focus).
    ReleaseAll,
    Resize { width: u16, height: u16 },
    /// Text currently on the local clipboard (offered to the server).
    ClipboardText(String),
    Close,
}

/// Output for the UI. Frames and pointer images are pre-encoded binary
/// messages (see [`encode_frame`] and [`encode_pointer`]).
#[derive(Debug)]
pub enum Output {
    DesktopSize { width: u16, height: u16 },
    Frame(Vec<u8>),
    PointerBitmap(Vec<u8>),
    PointerDefault,
    PointerHidden,
    PointerPosition { x: u16, y: u16 },
    /// The server cannot change resolution on the fly; the UI should scale instead.
    ResizeUnsupported,
    /// Text copied on the server, for the local clipboard.
    ClipboardText(String),
}

#[derive(Debug)]
pub enum Ended {
    /// The session ended normally; the text says why.
    Disconnected(String),
}

pub const MSG_FRAME: u8 = 1;
pub const MSG_POINTER: u8 = 2;

/// Any byte stream an RDP connection can run over.
pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send + Sync {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + Sync> Stream for T {}
type Upgraded = TokioFramed<Box<dyn Stream>>;

/// A logged-on session, ready for [`run`].
pub struct Connected {
    framed: Upgraded,
    result: ConnectionResult,
    scale_factor: u32,
    clipboard: Option<mpsc::UnboundedReceiver<ClipEvent>>,
}

impl Connected {
    pub fn desktop_size(&self) -> (u16, u16) {
        (self.result.desktop_size.width, self.result.desktop_size.height)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RdpError {
    #[error("the server certificate was not accepted")]
    CertificateRejected,
    /// The user name or password was not accepted (or the account may not
    /// log on remotely). Asking for other credentials may help.
    #[error("{0}")]
    LogonFailed(String),
}

/// Runs the connection sequence over `stream` (already connected to the
/// server). The server certificate is checked against `certs`; unknown or
/// changed certificates are shown to the user unless `skip_cert_check`.
pub async fn connect<S>(
    stream: S,
    client_addr: SocketAddr,
    params: &RdpParams,
    certs: &CertStore,
    verifier: &dyn CertVerifier,
    skip_cert_check: bool,
) -> Result<Connected>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    let mut framed = TokioFramed::new(stream);
    let drdynvc = DrdynvcClient::new().with_dynamic_channel(DisplayControlClient::new(|_| Ok(Vec::new())));
    let mut connector = ironrdp_connector::ClientConnector::new(connector_config(params), client_addr)
        .with_static_channel(drdynvc);
    let clipboard = params.clipboard.then(|| {
        let (tx, rx) = mpsc::unbounded_channel();
        connector.attach_static_channel(ironrdp_cliprdr::CliprdrClient::new(Box::new(ChannelBackend::new(tx))));
        rx
    });

    let should_upgrade = ironrdp_tokio::connect_begin(&mut framed, &mut connector)
        .await
        .map_err(|e| anyhow!("RDP negotiation failed: {}", e.report()))?;

    let (initial, leftover) = framed.into_inner();
    let (tls, cert) = ironrdp_tls::upgrade(initial, &params.host).await.context("TLS handshake failed")?;

    // Check the certificate before any credentials are sent.
    let der = x509_cert::der::Encode::to_der(&cert).context("reading the server certificate")?;
    let fp = fingerprint(&der);
    if !skip_cert_check {
        let status = certs.check(&params.host, params.port, &fp);
        if status != CertStatus::Trusted {
            let tbs = cert.tbs_certificate();
            let prompt = CertPrompt {
                host: params.host.clone(),
                port: params.port,
                fingerprint: fp.clone(),
                subject: tbs.subject().to_string(),
                issuer: tbs.issuer().to_string(),
                not_after: tbs.validity().not_after.to_string(),
                changed: status == CertStatus::Changed,
            };
            if !verifier.verify(prompt).await {
                return Err(RdpError::CertificateRejected.into());
            }
            if let Err(e) = certs.trust(&params.host, params.port, &fp) {
                tracing::warn!("could not save the certificate: {e:#}");
            }
        }
    }

    let upgraded = ironrdp_tokio::mark_as_upgraded(should_upgrade, &mut connector);
    let server_public_key = ironrdp_tls::extract_tls_server_public_key(&cert)
        .ok_or_else(|| anyhow!("the server certificate has no public key"))?
        .to_owned();
    let erased: Box<dyn Stream> = Box::new(tls);
    let mut framed = TokioFramed::new_with_leftover(erased, leftover);

    let outcome = ironrdp_tokio::connect_finalize(
        upgraded,
        connector,
        &mut framed,
        &mut NoKerberosProxy,
        ServerName::new(params.host.clone()),
        server_public_key,
        None,
    )
    .await
    .map_err(classify_connect_error)?;

    match outcome {
        ConnectionOutcome::Connected(result) => {
            Ok(Connected { framed, result, scale_factor: params.scale_factor, clipboard })
        }
        ConnectionOutcome::Redirected(_) => {
            bail!("the server redirected the connection to another host (RD Connection Broker), which is not supported yet")
        }
    }
}

/// Turns logon rejections into [`RdpError::LogonFailed`] with a readable
/// reason, so the caller can ask for other credentials. (Servers without NLA
/// show their own logon screen instead of failing here.)
fn classify_connect_error(e: ironrdp_connector::ConnectorError) -> anyhow::Error {
    use ironrdp_connector::ConnectorErrorKind;
    let report = e.report().to_string();
    let reason = match e.kind() {
        ConnectorErrorKind::AccessDenied => Some("This account is not allowed to log on to this server remotely."),
        ConnectorErrorKind::Credssp(inner) => logon_reason(&report.to_lowercase()).or(
            (inner.error_type == ironrdp_connector::sspi::ErrorKind::LogonDenied)
                .then_some("The user name or password is incorrect."),
        ),
        _ => None,
    };
    match reason {
        Some(r) => RdpError::LogonFailed(r.to_string()).into(),
        None => anyhow!("{report}"),
    }
}

/// Reasons for the NTSTATUS codes a CredSSP server reports for bad logons.
fn logon_reason(report: &str) -> Option<&'static str> {
    const CODES: &[(&str, &str)] = &[
        ("c000006d", "The user name or password is incorrect."),
        ("c000006a", "The user name or password is incorrect."),
        ("c0000064", "The user name or password is incorrect."),
        ("c0000072", "This account is disabled."),
        ("c0000234", "This account is locked out."),
        ("c0000193", "This account has expired."),
        ("c0000071", "The password has expired and must be changed."),
        ("c0000224", "The password must be changed before logging on."),
        ("c000006e", "This account is restricted from logging on now or from this computer."),
        ("c000015b", "This account is not allowed to log on to this server remotely."),
    ];
    CODES.iter().find(|(code, _)| report.contains(code)).map(|(_, reason)| *reason)
}

/// Kerberos KDC requests are not supported yet; NTLM is used instead.
struct NoKerberosProxy;

impl NetworkClient for NoKerberosProxy {
    async fn send(
        &mut self,
        request: &ironrdp_connector::sspi::generator::NetworkRequest,
    ) -> ironrdp_connector::ConnectorResult<Vec<u8>> {
        Err(ironrdp_connector::general_err!("Kerberos is not supported yet").with_source(std::io::Error::other(
            format!("KDC request to {} skipped", request.url),
        )))
    }
}

fn split_user(username: &str, domain: Option<&str>) -> (String, Option<String>) {
    if let Some((d, u)) = username.split_once('\\') {
        return (u.to_string(), Some(d.to_string()));
    }
    (username.to_string(), domain.map(str::to_string).filter(|d| !d.trim().is_empty()))
}

fn connector_config(p: &RdpParams) -> ironrdp_connector::Config {
    let (username, domain) = split_user(&p.username, p.domain.as_deref());
    let has_password = !p.password.is_empty();
    ironrdp_connector::Config {
        desktop_size: DesktopSize { width: p.width, height: p.height },
        monitor_layout: None,
        desktop_scale_factor: if p.scale_factor > 100 { p.scale_factor } else { 0 },
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: None,
        monitor_extended_layout: None,
        relative_mouse_input: false,
        enable_tls: true,
        enable_credssp: true,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword { username, password: p.password.to_string() },
        domain,
        client_build: 0,
        client_name: p.client_name.chars().take(15).collect(),
        keyboard_type: ironrdp_pdu::gcc::KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0,
        connection_type: ironrdp_pdu::gcc::ConnectionType::Lan,
        ime_file_name: String::new(),
        bitmap: Some(BitmapConfig {
            lossy_compression: true,
            color_depth: 32,
            codecs: client_codecs_capabilities(&[]).unwrap_or_default(),
        }),
        dig_product_id: String::new(),
        client_dir: String::new(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: ironrdp_pdu::rdp::capability_sets::RailSupportLevel::empty(),
        platform: if cfg!(target_os = "macos") {
            MajorPlatformType::MACINTOSH
        } else if cfg!(windows) {
            MajorPlatformType::WINDOWS
        } else {
            MajorPlatformType::UNIX
        },
        hardware_id: None,
        request_data: None,
        autologon: has_password,
        enable_audio_playback: false,
        enable_audio_capture: false,
        performance_flags: Default::default(),
        license_cache: None,
        timezone_info: Default::default(),
        compression_type: None,
        enable_server_pointer: true,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: false,
    }
}

/// Drives an established session until it ends. Screen changes and pointer
/// updates are passed to `emit`; `input` carries keyboard/mouse/resize events.
pub async fn run(
    connected: Connected,
    mut input: mpsc::UnboundedReceiver<Input>,
    mut emit: impl FnMut(Output) + Send,
) -> Result<Ended> {
    let Connected { framed, result, scale_factor, clipboard: mut clip_rx } = connected;
    let mut clip = ClipboardState::default();
    let mut clip_timer = tokio::time::interval(std::time::Duration::from_secs(5));
    let (mut reader, mut writer) = split_tokio_framed(framed);
    let mut image = DecodedImage::new(PixelFormat::RgbA32, result.desktop_size.width, result.desktop_size.height);
    emit(Output::DesktopSize { width: image.width(), height: image.height() });

    let activation_factory = result.activation_factory;
    let mut stage = ActiveStageBuilder {
        static_channels: result.static_channels,
        user_channel_id: result.user_channel_id,
        io_channel_id: result.io_channel_id,
        message_channel_id: result.message_channel_id,
        share_id: result.share_id,
        compression_type: result.compression_type,
        enable_server_pointer: result.enable_server_pointer,
        pointer_software_rendering: result.pointer_software_rendering,
    }
    .build();
    let mut keys = Database::new();
    let mut closing = false;

    let reason = 'outer: loop {
        let outputs = tokio::select! {
            frame = reader.read_pdu() => {
                let (action, payload) = match frame {
                    Ok(f) => f,
                    Err(e) if closing || e.kind() == std::io::ErrorKind::UnexpectedEof => {
                        break 'outer "the connection was closed".to_string();
                    }
                    Err(e) => return Err(anyhow!("connection lost: {e}")),
                };
                stage.process(&mut image, action, &payload, None).map_err(|e| anyhow!("{}", e.report()))?
            }
            Some(ev) = async {
                match clip_rx.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                let action = clip.handle(ev);
                clipboard_action(&mut stage, action, &mut emit)?
            }
            _ = clip_timer.tick(), if clip_rx.is_some() => {
                cliprdr_frames(&mut stage, |c| c.drive_timeouts())?
            }
            ev = input.recv() => {
                let Some(ev) = ev else {
                    break 'outer "closed".to_string();
                };
                match ev {
                    Input::Close => {
                        closing = true;
                        stage.graceful_shutdown().map_err(|e| anyhow!("{}", e.report()))?
                    }
                    Input::ClipboardText(text) => {
                        if clip_rx.is_none() {
                            continue;
                        }
                        let action = clip.local_text(text);
                        clipboard_action(&mut stage, action, &mut emit)?
                    }
                    Input::Resize { width, height } => {
                        let (w, h) = MonitorLayoutEntry::adjust_display_size(width.into(), height.into());
                        let scale = (scale_factor > 100).then_some(scale_factor);
                        match stage.encode_resize(w, h, scale, None) {
                            Some(frame) => vec![ActiveStageOutput::ResponseFrame(frame.map_err(|e| anyhow!("{}", e.report()))?)],
                            None => {
                                emit(Output::ResizeUnsupported);
                                Vec::new()
                            }
                        }
                    }
                    other => {
                        let events = match other {
                            Input::ReleaseAll => keys.release_all(),
                            ev => match to_operation(ev) {
                                Some(op) => keys.apply([op]),
                                None => continue,
                            },
                        };
                        stage.process_fastpath_input(&mut image, &events).map_err(|e| anyhow!("{}", e.report()))?
                    }
                }
            }
        };

        for out in outputs {
            match out {
                ActiveStageOutput::ResponseFrame(frame) => {
                    writer.write_all(&frame).await.context("sending to the server")?;
                }
                ActiveStageOutput::GraphicsUpdate(rect) => {
                    if let Some(msg) = encode_frame(&image, &rect) {
                        emit(Output::Frame(msg));
                    }
                }
                ActiveStageOutput::PointerDefault => emit(Output::PointerDefault),
                ActiveStageOutput::PointerHidden => emit(Output::PointerHidden),
                ActiveStageOutput::PointerPosition { x, y } => emit(Output::PointerPosition { x, y }),
                ActiveStageOutput::PointerBitmap(p) => {
                    emit(Output::PointerBitmap(encode_pointer(p.width, p.height, p.hotspot_x, p.hotspot_y, &p.bitmap_data)))
                }
                ActiveStageOutput::DeactivateAll => {
                    // Deactivation-Reactivation Sequence, e.g. after a resolution change.
                    let mut seq = activation_factory.create();
                    let mut buf = WriteBuf::new();
                    loop {
                        let written = single_sequence_step_read(&mut reader, &mut seq, &mut buf)
                            .await
                            .map_err(|e| anyhow!("reactivation failed: {}", e.report()))?;
                        if written.size().is_some() {
                            writer.write_all(buf.filled()).await.context("sending to the server")?;
                        }
                        if let ConnectionActivationState::Finalized {
                            desktop_size,
                            share_id,
                            static_channel_chunk_size,
                            enable_server_pointer,
                            pointer_software_rendering,
                            ..
                        } = seq.connection_activation_state()
                        {
                            image = DecodedImage::new(PixelFormat::RgbA32, desktop_size.width, desktop_size.height);
                            stage.reactivate(
                                seq.io_channel_id(),
                                seq.user_channel_id(),
                                share_id,
                                enable_server_pointer,
                                pointer_software_rendering,
                                static_channel_chunk_size,
                            );
                            emit(Output::DesktopSize { width: desktop_size.width, height: desktop_size.height });
                            break;
                        }
                    }
                }
                ActiveStageOutput::Terminate(reason) => break 'outer reason.description(),
                _ => {}
            }
        }
    };
    Ok(Ended::Disconnected(reason))
}

/// Runs `f` on the clipboard channel and returns the frames to send.
fn cliprdr_frames(
    stage: &mut ironrdp_session::ActiveStage,
    f: impl FnOnce(
        &mut ironrdp_cliprdr::CliprdrClient,
    ) -> ironrdp_pdu::PduResult<ironrdp_cliprdr::CliprdrSvcMessages<ironrdp_cliprdr::Client>>,
) -> Result<Vec<ActiveStageOutput>> {
    let Some(cliprdr) = stage.get_svc_processor_mut::<ironrdp_cliprdr::CliprdrClient>() else {
        return Ok(Vec::new());
    };
    let messages = f(cliprdr).map_err(|e| anyhow!("clipboard: {}", e.report()))?;
    let frame = stage.process_svc_processor_messages(messages).map_err(|e| anyhow!("clipboard: {}", e.report()))?;
    Ok(if frame.is_empty() { Vec::new() } else { vec![ActiveStageOutput::ResponseFrame(frame)] })
}

fn clipboard_action(
    stage: &mut ironrdp_session::ActiveStage,
    action: ClipAction,
    emit: &mut impl FnMut(Output),
) -> Result<Vec<ActiveStageOutput>> {
    match action {
        ClipAction::Advertise(formats) => {
            let ready = stage.get_svc_processor_mut::<ironrdp_cliprdr::CliprdrClient>().is_some_and(|c| c.is_ready());
            // Before the channel is ready, the offer goes out with the initial
            // format list (RequestFormatList) instead.
            if !ready && !formats.is_empty() {
                return Ok(Vec::new());
            }
            cliprdr_frames(stage, |c| c.initiate_copy(&formats))
        }
        ClipAction::Fetch(format) => cliprdr_frames(stage, |c| c.initiate_paste(format)),
        ClipAction::Reply(response) => cliprdr_frames(stage, |c| c.submit_format_data(*response)),
        ClipAction::ToLocal(text) => {
            emit(Output::ClipboardText(text));
            Ok(Vec::new())
        }
        ClipAction::Nothing => Ok(Vec::new()),
    }
}

fn to_operation(ev: Input) -> Option<Operation> {
    Some(match ev {
        Input::MouseMove { x, y } => Operation::MouseMove(MousePosition { x, y }),
        Input::MouseButton { button, down } => {
            let b = MouseButton::from_web_button(button)?;
            if down {
                Operation::MouseButtonPressed(b)
            } else {
                Operation::MouseButtonReleased(b)
            }
        }
        Input::Wheel { vertical, units } => {
            Operation::WheelRotations(WheelRotations { is_vertical: vertical, rotation_units: units })
        }
        Input::Key { scancode, down } => {
            let sc = Scancode::from_u16(scancode);
            if down {
                Operation::KeyPressed(sc)
            } else {
                Operation::KeyReleased(sc)
            }
        }
        Input::Unicode { ch, down } => {
            if down {
                Operation::UnicodeKeyPressed(ch)
            } else {
                Operation::UnicodeKeyReleased(ch)
            }
        }
        Input::ReleaseAll | Input::Resize { .. } | Input::ClipboardText(_) | Input::Close => return None,
    })
}

/// `[1][x:u16][y:u16][w:u16][h:u16][RGBA…]`, little-endian; alpha forced opaque.
pub fn encode_frame(image: &DecodedImage, r: &InclusiveRectangle) -> Option<Vec<u8>> {
    let (iw, ih) = (image.width(), image.height());
    if iw == 0 || ih == 0 || r.left >= iw || r.top >= ih {
        return None;
    }
    let right = r.right.min(iw - 1);
    let bottom = r.bottom.min(ih - 1);
    if right < r.left || bottom < r.top {
        return None;
    }
    let (x, y) = (r.left as usize, r.top as usize);
    let w = right as usize - x + 1;
    let h = bottom as usize - y + 1;
    let stride = image.stride();
    let data = image.data();
    let mut out = Vec::with_capacity(9 + w * h * 4);
    out.push(MSG_FRAME);
    for v in [r.left, r.top, w as u16, h as u16] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for row in y..y + h {
        let start = row * stride + x * 4;
        out.extend_from_slice(&data[start..start + w * 4]);
    }
    for px in out[9..].chunks_exact_mut(4) {
        px[3] = 0xFF;
    }
    Some(out)
}

/// `[2][w:u16][h:u16][hotspot_x:u16][hotspot_y:u16][RGBA…]`, little-endian.
pub fn encode_pointer(w: u16, h: u16, hx: u16, hy: u16, rgba: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(9 + rgba.len());
    out.push(MSG_POINTER);
    for v in [w, h, hx, hy] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(rgba);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_down_level_logon_names() {
        assert_eq!(split_user("CORP\\alice", None), ("alice".into(), Some("CORP".into())));
        assert_eq!(split_user("alice@corp.example", None), ("alice@corp.example".into(), None));
        assert_eq!(split_user("alice", Some("CORP")), ("alice".into(), Some("CORP".into())));
        assert_eq!(split_user("alice", Some(" ")), ("alice".into(), None));
    }

    #[test]
    fn frame_rect_is_clipped_and_opaque() {
        let mut img = DecodedImage::new(PixelFormat::RgbA32, 4, 3);
        let _ = &mut img;
        let msg = encode_frame(&img, &InclusiveRectangle { left: 2, top: 1, right: 10, bottom: 10 }).unwrap();
        assert_eq!(msg[0], MSG_FRAME);
        assert_eq!(u16::from_le_bytes([msg[5], msg[6]]), 2); // width clipped to 4-2
        assert_eq!(u16::from_le_bytes([msg[7], msg[8]]), 2); // height clipped to 3-1
        assert_eq!(msg.len(), 9 + 2 * 2 * 4);
        assert!(msg[9..].chunks(4).all(|p| p[3] == 0xFF));
    }
}
