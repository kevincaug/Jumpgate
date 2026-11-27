use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const DOCUMENT_VERSION: u32 = 1;

fn current_version() -> u32 {
    DOCUMENT_VERSION
}

/// Everything the user has configured: the connection tree and the credential
/// list. Secrets never live here; they are kept in the [`crate::vault::Vault`]
/// keyed by credential id, so this file is safe to back up or put in Git.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    #[serde(default = "current_version")]
    pub version: u32,
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub connections: Vec<Connection>,
    #[serde(default)]
    pub credentials: Vec<Credential>,
    /// Saved commands that can be sent to terminals.
    #[serde(default)]
    pub snippets: Vec<Snippet>,
}

impl Default for Document {
    fn default() -> Self {
        Self {
            version: DOCUMENT_VERSION,
            folders: Vec::new(),
            connections: Vec::new(),
            credentials: Vec::new(),
            snippets: Vec::new(),
        }
    }
}

/// A saved command for terminals.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    pub id: Uuid,
    pub name: String,
    /// Text sent to the terminal; may span several lines.
    pub text: String,
    /// Press Enter after sending.
    #[serde(default = "default_true")]
    pub run: bool,
}

impl Document {
    pub fn connection(&self, id: Uuid) -> Option<&Connection> {
        self.connections.iter().find(|c| c.id == id)
    }

    pub fn credential(&self, id: Uuid) -> Option<&Credential> {
        self.credentials.iter().find(|c| c.id == id)
    }

    /// Follows `gateway_id` links from `id` and returns the chain of SSH
    /// gateways to traverse, outermost first. Errors on cycles or on links to
    /// missing or non-SSH connections.
    pub fn gateway_chain(&self, id: Uuid) -> Result<Vec<&Connection>, ModelError> {
        let mut chain = Vec::new();
        let mut current = self.connection(id).ok_or(ModelError::NotFound(id))?;
        while let Some(gw_id) = current.gateway_id {
            if gw_id == id || chain.iter().any(|c: &&Connection| c.id == gw_id) {
                return Err(ModelError::GatewayCycle);
            }
            let gw = self.connection(gw_id).ok_or(ModelError::NotFound(gw_id))?;
            if gw.protocol != Protocol::Ssh {
                return Err(ModelError::GatewayNotSsh(gw.name.clone()));
            }
            chain.push(gw);
            current = gw;
        }
        chain.reverse();
        Ok(chain)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("item {0} not found")]
    NotFound(Uuid),
    #[error("the gateway chain loops back on itself")]
    GatewayCycle,
    #[error("gateway \"{0}\" is not an SSH connection")]
    GatewayNotSsh(String),
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<Uuid>,
    #[serde(default)]
    pub sort: i64,
    /// Colour tag (`#rrggbb`), inherited by everything inside.
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Ssh,
    Rdp,
}

impl Protocol {
    pub fn default_port(self) -> u16 {
        match self {
            Protocol::Ssh => 22,
            Protocol::Rdp => 3389,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<Uuid>,
    #[serde(default)]
    pub sort: i64,
    pub protocol: Protocol,
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    /// Overrides the username of the linked credential when set.
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub credential_id: Option<Uuid>,
    /// An SSH connection to tunnel through (jump host / bastion).
    #[serde(default)]
    pub gateway_id: Option<Uuid>,
    #[serde(default)]
    pub notes: String,
    /// Colour tag (`#rrggbb`); when unset, the nearest folder's colour applies.
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub ssh: SshSettings,
    #[serde(default)]
    pub rdp: RdpSettings,
}

impl Connection {
    /// A connection with default settings.
    pub fn new(protocol: Protocol, name: impl Into<String>, host: impl Into<String>) -> Self {
        Self {
            id: Uuid::new_v4(),
            name: name.into(),
            parent_id: None,
            sort: 0,
            protocol,
            host: host.into(),
            port: None,
            username: None,
            credential_id: None,
            gateway_id: None,
            notes: String::new(),
            color: None,
            favorite: false,
            ssh: Default::default(),
            rdp: Default::default(),
        }
    }

    pub fn effective_port(&self) -> u16 {
        self.port.unwrap_or_else(|| self.protocol.default_port())
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SshSettings {
    pub term: String,
    pub keepalive_secs: u32,
    pub startup_command: Option<String>,
    pub font_size: Option<u16>,
    pub tunnels: Vec<Tunnel>,
    /// Terminal colour scheme for this connection, overriding the app setting.
    pub scheme: Option<String>,
    /// Try the keys of the SSH agent / Pageant (after a stored key or password).
    pub use_agent: bool,
    /// Let the server use the local agent (`ssh -A`), e.g. for git or a
    /// further hop. Off by default: whoever controls the server can then use
    /// your keys while you are connected.
    pub forward_agent: bool,
}

impl Default for SshSettings {
    fn default() -> Self {
        Self {
            term: "xterm-256color".into(),
            keepalive_secs: 30,
            startup_command: None,
            font_size: None,
            tunnels: Vec::new(),
            scheme: None,
            use_agent: true,
            forward_agent: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TunnelKind {
    /// Listen locally, forward to `dest` from the server (ssh -L).
    Local,
    /// Listen on the server, forward to `dest` from here (ssh -R).
    Remote,
    /// Local SOCKS5 proxy through the server (ssh -D).
    Dynamic,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tunnel {
    pub id: Uuid,
    pub kind: TunnelKind,
    #[serde(default = "default_bind_host")]
    pub bind_host: String,
    pub bind_port: u16,
    #[serde(default)]
    pub dest_host: String,
    #[serde(default)]
    pub dest_port: u16,
    #[serde(default = "default_true")]
    pub auto_start: bool,
}

fn default_bind_host() -> String {
    "127.0.0.1".into()
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum RdpResizeMode {
    /// Ask the server to change resolution when the tab is resized.
    #[default]
    Resize,
    /// Keep the session resolution and scale the picture to fit the tab.
    Fit,
    /// Fixed resolution, scroll if it is larger than the tab.
    Fixed,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RdpSettings {
    pub domain: Option<String>,
    pub width: Option<u16>,
    pub height: Option<u16>,
    pub resize_mode: RdpResizeMode,
    pub clipboard: bool,
    /// Skip the certificate prompt for this connection.
    pub ignore_certificate: bool,
}

impl Default for RdpSettings {
    fn default() -> Self {
        Self {
            domain: None,
            width: None,
            height: None,
            resize_mode: RdpResizeMode::default(),
            clipboard: true,
            ignore_certificate: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    Password,
    PrivateKey,
}

/// A reusable login. The secret parts (password, key material, passphrase) are
/// stored in the vault under the credential's id.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub username: String,
    pub kind: CredentialKind,
    /// Path to a private key file on disk, used when no key is stored in the vault.
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub notes: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(name: &str, gateway: Option<Uuid>) -> Connection {
        Connection {
            id: Uuid::new_v4(),
            name: name.into(),
            parent_id: None,
            sort: 0,
            protocol: Protocol::Ssh,
            host: format!("{name}.example"),
            port: None,
            username: None,
            credential_id: None,
            gateway_id: gateway,
            notes: String::new(),
            color: None,
            favorite: false,
            ssh: Default::default(),
            rdp: Default::default(),
        }
    }

    #[test]
    fn gateway_chain_is_outermost_first() {
        let bastion = conn("bastion", None);
        let inner = conn("inner", Some(bastion.id));
        let target = conn("target", Some(inner.id));
        let doc = Document {
            connections: vec![bastion.clone(), inner.clone(), target.clone()],
            ..Default::default()
        };
        let chain: Vec<_> = doc.gateway_chain(target.id).unwrap().iter().map(|c| c.name.clone()).collect();
        assert_eq!(chain, ["bastion", "inner"]);
    }

    #[test]
    fn gateway_cycle_is_rejected() {
        let mut a = conn("a", None);
        let b = conn("b", Some(a.id));
        a.gateway_id = Some(b.id);
        let doc = Document { connections: vec![a.clone(), b], ..Default::default() };
        assert!(matches!(doc.gateway_chain(a.id), Err(ModelError::GatewayCycle)));
    }

    #[test]
    fn minimal_json_fills_defaults() {
        let json = r#"{"connections":[{"id":"6f1c1b0e-0b8e-4d5e-9a57-2d1c7d0f5e11","name":"x","protocol":"ssh","host":"h"}]}"#;
        let doc: Document = serde_json::from_str(json).unwrap();
        assert_eq!(doc.version, DOCUMENT_VERSION);
        assert_eq!(doc.connections[0].effective_port(), 22);
        assert_eq!(doc.connections[0].ssh.term, "xterm-256color");
        assert!(doc.connections[0].rdp.clipboard, "clipboard sharing is on unless turned off");
    }
}
