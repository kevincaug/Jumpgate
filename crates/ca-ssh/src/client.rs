use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use russh::client::{self, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{self, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{MethodKind, MethodSet};
use zeroize::Zeroizing;

use crate::known_hosts::{fingerprint, HostKeyStatus, KnownHosts};
use crate::{HostKeyPrompt, KbdPrompt, KbdPromptField};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_PASSWORD_ATTEMPTS: usize = 3;

/// Callbacks into the UI for decisions only the user can make. Each returns
/// `None`/`false` when the user cancels.
#[async_trait]
pub trait Interaction: Send + Sync + 'static {
    async fn verify_host_key(&self, prompt: HostKeyPrompt) -> bool;
    async fn keyboard_interactive(&self, prompt: KbdPrompt) -> Option<Vec<String>>;
    async fn ask_secret(&self, prompt: SecretPrompt) -> Option<Zeroizing<String>>;
    async fn banner(&self, _host: &str, _text: &str) {}
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretPrompt {
    pub host: String,
    pub username: String,
    pub kind: SecretKind,
    /// Set when a previous attempt failed.
    pub retry: bool,
}

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SecretKind {
    Password,
    KeyPassphrase,
}

/// A stored way to log in, tried in order before falling back to prompts.
pub enum Auth {
    Password(Zeroizing<String>),
    /// Key text (OpenSSH, PEM or PuTTY .ppk).
    PrivateKey { text: Zeroizing<String>, passphrase: Option<Zeroizing<String>> },
    KeyFile { path: PathBuf, passphrase: Option<Zeroizing<String>> },
}

/// One server in a connection chain.
pub struct HopSpec {
    /// Display name used in prompts and errors.
    pub label: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: Vec<Auth>,
    /// Ask the user for a password / one-time code if stored methods fail.
    pub allow_prompt: bool,
    pub keepalive_secs: u32,
}

#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error("{0}")]
    Russh(#[from] russh::Error),
    #[error("could not reach {0}: {1}")]
    Connect(String, String),
    #[error("the host key of {0} was not accepted")]
    HostKeyRejected(String),
    #[error("authentication failed for {user}@{host}")]
    AuthFailed { user: String, host: String },
    #[error("could not read the private key: {0}")]
    BadKey(String),
    #[error("cancelled")]
    Cancelled,
}

/// russh connection handler: verifies host keys and relays banners.
pub struct ClientHandler {
    label: String,
    host: String,
    port: u16,
    known_hosts: Arc<KnownHosts>,
    ui: Arc<dyn Interaction>,
    pub(crate) forwards: crate::forward::RemoteForwards,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let key = key.public_key();
        let status = self.known_hosts.check(&self.host, self.port, &key);
        if status == HostKeyStatus::Trusted {
            return Ok(true);
        }
        let prompt = HostKeyPrompt {
            host: self.host.clone(),
            port: self.port,
            algorithm: key.algorithm().to_string(),
            fingerprint: fingerprint(&key),
            changed: status == HostKeyStatus::Changed,
        };
        let accepted = self.ui.verify_host_key(prompt).await;
        if accepted {
            if let Err(e) = self.known_hosts.trust(&self.host, self.port, &key) {
                tracing::warn!("could not save host key: {e:#}");
            }
        }
        Ok(accepted)
    }

    async fn auth_banner(&mut self, banner: &str, _session: &mut client::Session) -> Result<(), Self::Error> {
        self.ui.banner(&self.label, banner).await;
        Ok(())
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        self.forwards.dispatch(channel, connected_address, connected_port);
        Ok(())
    }
}

/// An authenticated SSH connection, possibly reached through jump hosts.
/// Every hop's connection is kept open for as long as this value lives.
pub struct SshConnection {
    hops: Vec<Handle<ClientHandler>>,
    forwards: crate::forward::RemoteForwards,
    label: String,
}

impl SshConnection {
    /// Connects to `hops[0]`, then tunnels to each following hop through the
    /// previous one. The last hop is the target.
    pub async fn connect(
        hops: Vec<HopSpec>,
        known_hosts: Arc<KnownHosts>,
        ui: Arc<dyn Interaction>,
    ) -> Result<Self, SshError> {
        let mut handles: Vec<Handle<ClientHandler>> = Vec::with_capacity(hops.len());
        let mut forwards = crate::forward::RemoteForwards::default();
        let mut label = String::new();
        for hop in hops {
            let config = Arc::new(client::Config {
                inactivity_timeout: None,
                keepalive_interval: (hop.keepalive_secs > 0).then(|| Duration::from_secs(hop.keepalive_secs.into())),
                keepalive_max: 3,
                nodelay: true,
                ..Default::default()
            });
            forwards = crate::forward::RemoteForwards::default();
            let handler = ClientHandler {
                label: hop.label.clone(),
                host: hop.host.clone(),
                port: hop.port,
                known_hosts: known_hosts.clone(),
                ui: ui.clone(),
                forwards: forwards.clone(),
            };
            let mut handle = match handles.last() {
                None => {
                    // Only reaching the server is time-limited: the key exchange may
                    // wait on the user deciding whether to trust the host key.
                    let addr = (hop.host.as_str(), hop.port);
                    let socket = match tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect(addr)).await {
                        Err(_) => return Err(SshError::Connect(hop.label.clone(), "timed out".into())),
                        Ok(Err(e)) => return Err(SshError::Connect(hop.label.clone(), e.to_string())),
                        Ok(Ok(s)) => s,
                    };
                    let _ = socket.set_nodelay(true);
                    client::connect_stream(config, socket, handler).await.map_err(|e| map_connect_error(e, &hop.label))?
                }
                Some(prev) => {
                    let ch = prev
                        .channel_open_direct_tcpip(hop.host.clone(), hop.port.into(), "127.0.0.1", 0)
                        .await
                        .map_err(|e| SshError::Connect(hop.label.clone(), format!("through the jump host: {e}")))?;
                    client::connect_stream(config, ch.into_stream(), handler)
                        .await
                        .map_err(|e| map_connect_error(e, &hop.label))?
                }
            };
            authenticate(&mut handle, &hop, ui.as_ref()).await?;
            label = hop.label.clone();
            handles.push(handle);
        }
        Ok(Self { hops: handles, forwards, label })
    }

    /// The handle of the target server (the last hop).
    pub fn handle(&self) -> &Handle<ClientHandler> {
        self.hops.last().expect("a connection always has at least one hop")
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    pub fn is_closed(&self) -> bool {
        self.hops.iter().any(|h| h.is_closed())
    }

    pub(crate) fn remote_forwards(&self) -> &crate::forward::RemoteForwards {
        &self.forwards
    }

    /// Opens a TCP connection to `host:port` as seen from the target server.
    pub async fn open_tcp(&self, host: &str, port: u16) -> Result<russh::ChannelStream<client::Msg>, SshError> {
        let ch = self.handle().channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0).await?;
        Ok(ch.into_stream())
    }

    pub async fn disconnect(&self) {
        for h in self.hops.iter().rev() {
            let _ = h.disconnect(russh::Disconnect::ByApplication, "", "en").await;
        }
    }
}

fn map_connect_error(e: russh::Error, label: &str) -> SshError {
    match e {
        russh::Error::UnknownKey => SshError::HostKeyRejected(label.to_string()),
        russh::Error::IO(io) => SshError::Connect(label.to_string(), io.to_string()),
        other => SshError::Connect(label.to_string(), other.to_string()),
    }
}

fn allows(methods: &Option<MethodSet>, kind: MethodKind) -> bool {
    methods.as_ref().is_none_or(|m| m.contains(&kind))
}

async fn authenticate(h: &mut Handle<ClientHandler>, hop: &HopSpec, ui: &dyn Interaction) -> Result<(), SshError> {
    let user = hop.username.clone();
    let failed = || SshError::AuthFailed { user: hop.username.clone(), host: hop.label.clone() };

    // Ask which methods the server accepts (like OpenSSH does).
    let mut methods: Option<MethodSet> = match h.authenticate_none(&user).await? {
        russh::client::AuthResult::Success => return Ok(()),
        russh::client::AuthResult::Failure { remaining_methods, .. } => Some(remaining_methods),
    };
    if methods.as_ref().is_some_and(|m| m.is_empty()) {
        methods = None;
    }

    let mut stored_password: Option<Zeroizing<String>> = None;
    for auth in &hop.auth {
        let result = match auth {
            Auth::Password(pw) => {
                stored_password = Some(pw.clone());
                if !allows(&methods, MethodKind::Password) {
                    continue;
                }
                h.authenticate_password(&user, pw.as_str()).await?
            }
            Auth::PrivateKey { text, passphrase } => {
                if !allows(&methods, MethodKind::PublicKey) {
                    continue;
                }
                let key = decode_key(text, passphrase.as_deref().map(|s| s.as_str()), hop, ui).await?;
                try_key(h, &user, key).await?
            }
            Auth::KeyFile { path, passphrase } => {
                if !allows(&methods, MethodKind::PublicKey) {
                    continue;
                }
                let text = Zeroizing::new(
                    std::fs::read_to_string(path).map_err(|e| SshError::BadKey(format!("{}: {e}", path.display())))?,
                );
                let key = decode_key(&text, passphrase.as_deref().map(|s| s.as_str()), hop, ui).await?;
                try_key(h, &user, key).await?
            }
        };
        match result {
            russh::client::AuthResult::Success => return Ok(()),
            russh::client::AuthResult::Failure { remaining_methods, .. } => {
                if !remaining_methods.is_empty() {
                    methods = Some(remaining_methods);
                }
            }
        }
    }

    // Many servers only offer keyboard-interactive for passwords.
    if allows(&methods, MethodKind::KeyboardInteractive) && (stored_password.is_some() || hop.allow_prompt) {
        let prompt_ui = hop.allow_prompt.then_some(ui);
        if keyboard_interactive(h, hop, stored_password.as_ref(), prompt_ui).await? {
            return Ok(());
        }
    }

    if hop.allow_prompt && allows(&methods, MethodKind::Password) {
        for attempt in 0..MAX_PASSWORD_ATTEMPTS {
            let prompt = SecretPrompt {
                host: hop.label.clone(),
                username: user.clone(),
                kind: SecretKind::Password,
                retry: attempt > 0 || stored_password.is_some(),
            };
            let Some(pw) = ui.ask_secret(prompt).await else { return Err(SshError::Cancelled) };
            if h.authenticate_password(&user, pw.as_str()).await?.success() {
                return Ok(());
            }
        }
    }
    Err(failed())
}

async fn try_key(
    h: &mut Handle<ClientHandler>,
    user: &str,
    key: PrivateKey,
) -> Result<russh::client::AuthResult, SshError> {
    let hash = h.best_supported_rsa_hash().await?.flatten();
    Ok(h.authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await?)
}

async fn decode_key(
    text: &str,
    passphrase: Option<&str>,
    hop: &HopSpec,
    ui: &dyn Interaction,
) -> Result<PrivateKey, SshError> {
    match keys::decode_secret_key(text, passphrase) {
        Ok(k) => Ok(k),
        Err(e) if hop.allow_prompt && looks_encrypted(text, &e) => {
            let mut retry = passphrase.is_some();
            loop {
                let prompt = SecretPrompt {
                    host: hop.label.clone(),
                    username: hop.username.clone(),
                    kind: SecretKind::KeyPassphrase,
                    retry,
                };
                let Some(pass) = ui.ask_secret(prompt).await else { return Err(SshError::Cancelled) };
                match keys::decode_secret_key(text, Some(pass.as_str())) {
                    Ok(k) => return Ok(k),
                    Err(_) => retry = true,
                }
            }
        }
        Err(e) => Err(SshError::BadKey(e.to_string())),
    }
}

fn looks_encrypted(text: &str, err: &keys::Error) -> bool {
    matches!(err, keys::Error::KeyIsEncrypted | keys::Error::SshKey(keys::ssh_key::Error::Encrypted))
        || keys::ssh_key::PrivateKey::from_openssh(text).is_ok_and(|k| k.is_encrypted())
        || text.contains("Proc-Type: 4,ENCRYPTED")
        || text.lines().any(|l| l.starts_with("Encryption:") && !l.contains("none"))
}

async fn keyboard_interactive(
    h: &mut Handle<ClientHandler>,
    hop: &HopSpec,
    password: Option<&Zeroizing<String>>,
    ui: Option<&dyn Interaction>,
) -> Result<bool, SshError> {
    let mut password_used = false;
    let mut resp = h.authenticate_keyboard_interactive_start(&hop.username, None).await?;
    loop {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => {
                let answers = if prompts.is_empty() {
                    Vec::new()
                } else if let (Some(pw), false, 1) = (password, password_used, prompts.len()) {
                    if !prompts[0].echo && prompts[0].prompt.to_lowercase().contains("password") {
                        password_used = true;
                        vec![pw.to_string()]
                    } else if let Some(ui) = ui {
                        ask_kbd(ui, hop, name, instructions, &prompts).await?
                    } else {
                        return Ok(false);
                    }
                } else if let Some(ui) = ui {
                    ask_kbd(ui, hop, name, instructions, &prompts).await?
                } else {
                    return Ok(false);
                };
                resp = h.authenticate_keyboard_interactive_respond(answers).await?;
            }
        }
    }
}

async fn ask_kbd(
    ui: &dyn Interaction,
    hop: &HopSpec,
    name: String,
    instructions: String,
    prompts: &[russh::client::Prompt],
) -> Result<Vec<String>, SshError> {
    let prompt = KbdPrompt {
        host: hop.label.clone(),
        name,
        instructions,
        prompts: prompts.iter().map(|p| KbdPromptField { prompt: p.prompt.clone(), echo: p.echo }).collect(),
    };
    ui.keyboard_interactive(prompt).await.ok_or(SshError::Cancelled)
}
