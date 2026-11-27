use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use russh::client::{self, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{self, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{MethodKind, MethodSet};
use zeroize::Zeroizing;

use crate::agent::{self, AgentLocation};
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
    /// A secret typed into [`Interaction::ask_secret`] turned out to be right:
    /// the server accepted the password, or the key decrypted. `hop` is the
    /// index of the hop in the chain, as in [`SecretPrompt::hop`].
    async fn secret_accepted(&self, _hop: usize, _kind: SecretKind, _secret: &Zeroizing<String>) {}
    /// Asks for a user name and password (the hop has no user name).
    /// Returns `None` when cancelled.
    async fn ask_login(&self, _prompt: LoginPrompt) -> Option<(String, Zeroizing<String>)> {
        None
    }
    /// A login with a user name typed into [`Interaction::ask_login`]
    /// succeeded; `password` is the typed password that worked, if any.
    async fn login_accepted(&self, _hop: usize, _username: &str, _password: Option<&Zeroizing<String>>) {}
}

/// A request for a user name and password.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginPrompt {
    pub host: String,
    /// Index of the hop in the connection chain.
    pub hop: usize,
    /// User name to suggest.
    pub username: Option<String>,
    /// Set when previous credentials were rejected.
    pub retry: bool,
    /// What went wrong last time, when known.
    pub error: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretPrompt {
    pub host: String,
    pub username: String,
    pub kind: SecretKind,
    /// Set when a previous attempt failed.
    pub retry: bool,
    /// Index of the hop in the connection chain (0 = first jump host).
    pub hop: usize,
}

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq, Hash)]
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
    /// Every key the SSH agent(s) at this location offer.
    Agent(AgentLocation),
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
    /// Forward this agent to the server (`ssh -A`). Only used on the last
    /// hop, the target.
    pub forward_agent: Option<AgentLocation>,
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
    /// Set when agent forwarding was asked for; agent channels the server
    /// opens are refused otherwise.
    forward_agent: Option<AgentLocation>,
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

    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<client::Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Dropping `reply` refuses the channel.
        let Some(location) = self.forward_agent.clone() else {
            tracing::warn!("{} opened an agent channel without agent forwarding", self.label);
            return Ok(());
        };
        let Some(mut local) = agent::stream_for_forwarding(&location).await else {
            tracing::warn!("agent forwarding: no SSH agent is running");
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            let mut remote = channel.into_stream();
            if let Err(e) = tokio::io::copy_bidirectional(&mut remote, &mut local).await {
                tracing::debug!("agent forwarding channel ended: {e}");
            }
        });
        Ok(())
    }
}

/// An authenticated SSH connection, possibly reached through jump hosts.
/// Every hop's connection is kept open for as long as this value lives.
pub struct SshConnection {
    hops: Vec<Handle<ClientHandler>>,
    forwards: crate::forward::RemoteForwards,
    label: String,
    forward_agent: bool,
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
        let last = hops.len().saturating_sub(1);
        let mut forward_agent = false;
        for (index, hop) in hops.into_iter().enumerate() {
            let agent_for_hop = if index == last { hop.forward_agent.clone() } else { None };
            forward_agent = agent_for_hop.is_some();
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
                forward_agent: agent_for_hop,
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
            authenticate(&mut handle, &hop, index, ui.as_ref()).await?;
            label = hop.label.clone();
            handles.push(handle);
        }
        Ok(Self { hops: handles, forwards, label, forward_agent })
    }

    /// The handle of the target server (the last hop).
    pub fn handle(&self) -> &Handle<ClientHandler> {
        self.hops.last().expect("a connection always has at least one hop")
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    /// Whether sessions on the target should ask for agent forwarding.
    pub fn forwards_agent(&self) -> bool {
        self.forward_agent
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

async fn authenticate(
    h: &mut Handle<ClientHandler>,
    hop: &HopSpec,
    index: usize,
    ui: &dyn Interaction,
) -> Result<(), SshError> {
    // No user name configured: ask for it (with the password) before the
    // first request, since servers do not allow changing it afterwards.
    let (user, typed) = if hop.username.trim().is_empty() {
        if !hop.allow_prompt {
            return Err(SshError::AuthFailed { user: String::new(), host: hop.label.clone() });
        }
        let prompt = LoginPrompt { host: hop.label.clone(), hop: index, username: None, retry: false, error: None };
        let (user, password) = ui.ask_login(prompt).await.ok_or(SshError::Cancelled)?;
        (user.trim().to_string(), Some(password))
    } else {
        (hop.username.clone(), None)
    };
    let asked_for_user = typed.is_some();
    let worked = authenticate_as(h, hop, index, &user, typed, ui).await?;
    if asked_for_user {
        ui.login_accepted(index, &user, worked.as_ref()).await;
    } else if let Some(pw) = &worked {
        ui.secret_accepted(index, SecretKind::Password, pw).await;
    }
    Ok(())
}

/// Logs in as `user`. `typed` is a password the user already entered (with
/// the user name). Returns the typed password that worked, if one did.
async fn authenticate_as(
    h: &mut Handle<ClientHandler>,
    hop: &HopSpec,
    index: usize,
    user: &str,
    typed: Option<Zeroizing<String>>,
    ui: &dyn Interaction,
) -> Result<Option<Zeroizing<String>>, SshError> {
    let failed = || SshError::AuthFailed { user: user.to_string(), host: hop.label.clone() };

    // Ask which methods the server accepts (like OpenSSH does).
    let mut methods: Option<MethodSet> = match h.authenticate_none(user).await? {
        russh::client::AuthResult::Success => return Ok(None),
        russh::client::AuthResult::Failure { remaining_methods, .. } => Some(remaining_methods),
    };
    if methods.as_ref().is_some_and(|m| m.is_empty()) {
        methods = None;
    }

    let agent = hop.auth.iter().find_map(|a| match a {
        Auth::Agent(location) => Some(location),
        _ => None,
    });
    let mut stored_password: Option<Zeroizing<String>> = None;
    for auth in &hop.auth {
        let result = match auth {
            Auth::Password(pw) => {
                stored_password = Some(pw.clone());
                if !allows(&methods, MethodKind::Password) {
                    continue;
                }
                h.authenticate_password(user, pw.as_str()).await?
            }
            Auth::PrivateKey { text, passphrase } => {
                if !allows(&methods, MethodKind::PublicKey) {
                    continue;
                }
                if let Some(result) = try_agent_copy(h, user, agent, text, passphrase.is_some()).await? {
                    result
                } else {
                    let key = decode_key(text, passphrase.as_deref().map(|s| s.as_str()), hop, index, ui).await?;
                    try_key(h, user, key).await?
                }
            }
            Auth::KeyFile { path, passphrase } => {
                if !allows(&methods, MethodKind::PublicKey) {
                    continue;
                }
                let text = Zeroizing::new(
                    std::fs::read_to_string(path).map_err(|e| SshError::BadKey(format!("{}: {e}", path.display())))?,
                );
                if let Some(result) = try_agent_copy(h, user, agent, &text, passphrase.is_some()).await? {
                    result
                } else {
                    let key = decode_key(&text, passphrase.as_deref().map(|s| s.as_str()), hop, index, ui).await?;
                    try_key(h, user, key).await?
                }
            }
            Auth::Agent(location) => {
                if !allows(&methods, MethodKind::PublicKey) {
                    continue;
                }
                match try_agent(h, user, location, None).await? {
                    Some(result) => result,
                    None => continue,
                }
            }
        };
        match result {
            russh::client::AuthResult::Success => return Ok(None),
            russh::client::AuthResult::Failure { remaining_methods, .. } => {
                if !remaining_methods.is_empty() {
                    methods = Some(remaining_methods);
                }
            }
        }
    }

    // The password typed together with the user name.
    let mut typed_failed = false;
    if let Some(pw) = &typed {
        if allows(&methods, MethodKind::Password) {
            if h.authenticate_password(user, pw.as_str()).await?.success() {
                return Ok(typed);
            }
            typed_failed = true;
        }
    }

    // Many servers only offer keyboard-interactive for passwords. Its first
    // "Password:" question gets the stored (or not yet tried typed) password.
    let first = match (&stored_password, &typed) {
        (Some(pw), _) => Some((pw, false)),
        (None, Some(pw)) if !typed_failed => Some((pw, true)),
        _ => None,
    };
    let mut prompted = false;
    if allows(&methods, MethodKind::KeyboardInteractive) && (first.is_some() || hop.allow_prompt) {
        let prompt_ui = hop.allow_prompt.then_some(ui);
        if let KbdOutcome::Succeeded { with } =
            keyboard_interactive(h, hop, index, user, first, prompt_ui, &mut prompted).await?
        {
            return Ok(with);
        }
    }

    // Don't ask a second round of passwords if keyboard-interactive already did.
    if hop.allow_prompt && !prompted && allows(&methods, MethodKind::Password) {
        for attempt in 0..MAX_PASSWORD_ATTEMPTS {
            let prompt = SecretPrompt {
                host: hop.label.clone(),
                username: user.to_string(),
                kind: SecretKind::Password,
                retry: attempt > 0 || stored_password.is_some() || typed.is_some(),
                hop: index,
            };
            let Some(pw) = ui.ask_secret(prompt).await else { return Err(SshError::Cancelled) };
            if h.authenticate_password(user, pw.as_str()).await?.success() {
                return Ok(Some(pw));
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

/// Like OpenSSH: an encrypted key whose passphrase isn't stored is used
/// through the agent when the agent holds it (unlocked), instead of asking
/// for the passphrase. `None` when that doesn't apply.
async fn try_agent_copy(
    h: &mut Handle<ClientHandler>,
    user: &str,
    agent: Option<&AgentLocation>,
    key_text: &str,
    have_passphrase: bool,
) -> Result<Option<russh::client::AuthResult>, SshError> {
    let Some(location) = agent.filter(|_| !have_passphrase) else { return Ok(None) };
    let Some(public) = keys::ssh_key::PrivateKey::from_openssh(key_text)
        .ok()
        .filter(|k| k.is_encrypted())
        .map(|k| k.public_key().clone())
    else {
        return Ok(None);
    };
    try_agent(h, user, location, Some(&public)).await
}

/// Offers each key of the agent(s) in turn, or only `only` when given.
/// `None` when no agent offered a (matching) key.
async fn try_agent(
    h: &mut Handle<ClientHandler>,
    user: &str,
    location: &AgentLocation,
    only: Option<&keys::PublicKey>,
) -> Result<Option<russh::client::AuthResult>, SshError> {
    use russh::keys::agent::AgentIdentity;
    use russh::AgentAuthError;

    let (mut agents, errors) = agent::connect(location).await;
    for e in errors {
        tracing::warn!("SSH agent: {e}");
    }
    let mut rsa_hash = None;
    let mut last = None;
    for a in &mut agents {
        for identity in a.identities.clone() {
            if only.is_some_and(|k| k.key_data() != identity.public_key().key_data()) {
                continue;
            }
            let is_rsa = identity.public_key().algorithm().is_rsa();
            if is_rsa && rsa_hash.is_none() {
                rsa_hash = Some(h.best_supported_rsa_hash().await?.flatten());
            }
            let hash = if is_rsa { rsa_hash.flatten() } else { None };
            let result = match identity {
                AgentIdentity::PublicKey { key, .. } => h.authenticate_publickey_with(user, key, hash, &mut a.client).await,
                AgentIdentity::Certificate { certificate, .. } => {
                    h.authenticate_certificate_with(user, certificate, hash, &mut a.client).await
                }
            };
            match result {
                Ok(r @ russh::client::AuthResult::Success) => return Ok(Some(r)),
                Ok(r) => last = Some(r),
                Err(AgentAuthError::Send(_)) => return Err(SshError::Russh(russh::Error::SendError)),
                // The agent refused to sign (locked, or the user said no in a
                // confirmation dialog): try the next key.
                Err(AgentAuthError::Key(e)) => tracing::warn!("the SSH agent ({}) did not sign: {e}", a.name),
            }
        }
    }
    Ok(last)
}

async fn decode_key(
    text: &str,
    passphrase: Option<&str>,
    hop: &HopSpec,
    index: usize,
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
                    hop: index,
                };
                let Some(pass) = ui.ask_secret(prompt).await else { return Err(SshError::Cancelled) };
                match keys::decode_secret_key(text, Some(pass.as_str())) {
                    Ok(k) => {
                        ui.secret_accepted(index, SecretKind::KeyPassphrase, &pass).await;
                        return Ok(k);
                    }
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

enum KbdOutcome {
    Failed,
    /// `with`: the typed password that worked (from the login prompt or asked here).
    Succeeded { with: Option<Zeroizing<String>> },
}

/// Keyboard-interactive login. A lone hidden "Password:" question is
/// answered with `first` (a stored password, or one typed with the user name
/// when the flag is true), or asked as an ordinary password prompt (so it can
/// be saved); anything else (one-time codes, several questions) is shown as
/// is. Sets `prompted` when the user was asked for a password here.
async fn keyboard_interactive(
    h: &mut Handle<ClientHandler>,
    hop: &HopSpec,
    index: usize,
    user: &str,
    first: Option<(&Zeroizing<String>, bool)>,
    ui: Option<&dyn Interaction>,
    prompted: &mut bool,
) -> Result<KbdOutcome, SshError> {
    let mut first_tried = false;
    let mut attempts = 0;
    loop {
        let mut typed: Option<Zeroizing<String>> = None;
        let mut used_first = false;
        let mut resp = h.authenticate_keyboard_interactive_start(user, None).await?;
        let accepted = loop {
            match resp {
                KeyboardInteractiveAuthResponse::Success => break true,
                KeyboardInteractiveAuthResponse::Failure { .. } => break false,
                KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => {
                    let password_question =
                        prompts.len() == 1 && !prompts[0].echo && prompts[0].prompt.to_lowercase().contains("password");
                    let answers = match (password_question, first, ui) {
                        _ if prompts.is_empty() => Vec::new(),
                        (true, Some((pw, _)), _) if !first_tried => {
                            first_tried = true;
                            used_first = true;
                            vec![pw.to_string()]
                        }
                        (true, _, Some(ui)) if typed.is_none() => {
                            attempts += 1;
                            *prompted = true;
                            let prompt = SecretPrompt {
                                host: hop.label.clone(),
                                username: user.to_string(),
                                kind: SecretKind::Password,
                                retry: attempts > 1 || first_tried,
                                hop: index,
                            };
                            let pw = ui.ask_secret(prompt).await.ok_or(SshError::Cancelled)?;
                            let answer = vec![pw.to_string()];
                            typed = Some(pw);
                            answer
                        }
                        (_, _, Some(ui)) => ask_kbd(ui, hop, name, instructions, &prompts).await?,
                        (_, _, None) => return Ok(KbdOutcome::Failed),
                    };
                    resp = h.authenticate_keyboard_interactive_respond(answers).await?;
                }
            }
        };
        if accepted {
            let with = match (typed, first) {
                (Some(t), _) => Some(t),
                (None, Some((pw, true))) if used_first => Some(pw.clone()),
                _ => None,
            };
            return Ok(KbdOutcome::Succeeded { with });
        }
        // A wrong stored or typed password: ask (again), a few times.
        if !((typed.is_some() || used_first) && ui.is_some() && attempts < MAX_PASSWORD_ATTEMPTS) {
            return Ok(KbdOutcome::Failed);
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
