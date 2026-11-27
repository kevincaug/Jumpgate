//! SSH agents: the OpenSSH `ssh-agent` (and compatible ones such as
//! 1Password or Secretive) on macOS and Linux, and on Windows the OpenSSH
//! agent service and PuTTY's Pageant.

use std::path::PathBuf;

use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::agent::AgentIdentity;

use crate::known_hosts::fingerprint;

/// A connection to an agent, whatever kind of stream it runs over.
pub type AgentConn = AgentClient<Box<dyn AgentStream + Send + Unpin>>;

/// Where to look for agents.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum AgentLocation {
    /// `SSH_AUTH_SOCK` on macOS and Linux; on Windows the OpenSSH agent
    /// (`\\.\pipe\openssh-ssh-agent`) and Pageant, whichever are running.
    #[default]
    System,
    /// A Unix socket (macOS, Linux) or a named pipe (Windows, `\\.\pipe\…`).
    /// On Windows, `pageant` means Pageant only.
    Path(PathBuf),
}

#[cfg(windows)]
const OPENSSH_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

/// A key offered by an agent.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentKey {
    pub algorithm: String,
    /// `SHA256:…`, as `ssh-add -l` prints it.
    pub fingerprint: String,
    pub comment: String,
    /// Which agent holds the key ("ssh-agent", "Pageant", …).
    pub agent: String,
    /// An OpenSSH certificate rather than a plain key.
    pub certificate: bool,
}

/// One agent and the identities it offered.
pub struct AgentSession {
    pub name: String,
    pub client: AgentConn,
    pub identities: Vec<AgentIdentity>,
}

/// Connects to the agents at `location`. Returns the agents that answered
/// and, for each one that did not, why.
pub async fn connect(location: &AgentLocation) -> (Vec<AgentSession>, Vec<String>) {
    let mut sessions = Vec::new();
    let mut errors = Vec::new();
    for (name, result) in open(location).await {
        match result {
            Ok(mut client) => match client.request_identities().await {
                Ok(identities) => sessions.push(AgentSession { name, client, identities }),
                Err(e) => errors.push(format!("{name}: {e}")),
            },
            Err(e) => errors.push(format!("{name}: {e}")),
        }
    }
    (sessions, errors)
}

/// The keys every agent at `location` offers. Fails only when no agent
/// could be reached.
pub async fn list_keys(location: &AgentLocation) -> Result<Vec<AgentKey>, String> {
    let (sessions, errors) = connect(location).await;
    if sessions.is_empty() {
        return Err(if errors.is_empty() { no_agent_message(location) } else { errors.join("; ") });
    }
    Ok(sessions
        .iter()
        .flat_map(|s| {
            s.identities.iter().map(|id| {
                let key = id.public_key();
                AgentKey {
                    algorithm: key.algorithm().to_string(),
                    fingerprint: fingerprint(&key),
                    comment: id.comment().to_string(),
                    agent: s.name.clone(),
                    certificate: matches!(id, AgentIdentity::Certificate { .. }),
                }
            })
        })
        .collect())
}

/// A raw stream to the agent that should serve a forwarded agent channel:
/// the first one that holds any keys, or else the first that answers.
pub async fn stream_for_forwarding(location: &AgentLocation) -> Option<Box<dyn AgentStream + Send + Unpin>> {
    let (sessions, _) = connect(location).await;
    let pick = sessions.iter().position(|s| !s.identities.is_empty()).unwrap_or(0);
    sessions.into_iter().nth(pick).map(|s| s.client.into_inner())
}

fn no_agent_message(location: &AgentLocation) -> String {
    match location {
        AgentLocation::Path(p) => format!("no agent at {}", p.display()),
        AgentLocation::System if cfg!(windows) => {
            "no agent is running (start Pageant, or the OpenSSH Authentication Agent service)".into()
        }
        AgentLocation::System => "no agent is running (SSH_AUTH_SOCK is not set)".into(),
    }
}

type OpenResult = Result<AgentConn, russh::keys::Error>;

#[cfg(unix)]
async fn open(location: &AgentLocation) -> Vec<(String, OpenResult)> {
    let path = match location {
        AgentLocation::Path(p) => p.clone(),
        AgentLocation::System => match std::env::var_os("SSH_AUTH_SOCK").filter(|v| !v.is_empty()) {
            Some(v) => PathBuf::from(v),
            None => return Vec::new(),
        },
    };
    let name = match location {
        AgentLocation::System => "ssh-agent".to_string(),
        AgentLocation::Path(p) => p.display().to_string(),
    };
    let result = AgentClient::connect_uds(&path).await.map(AgentClient::dynamic);
    vec![(name, result)]
}

#[cfg(windows)]
async fn open(location: &AgentLocation) -> Vec<(String, OpenResult)> {
    async fn pipe(path: &std::ffi::OsStr) -> OpenResult {
        // Don't wait on a pipe that doesn't exist; connect_named_pipe only
        // retries while it is busy.
        match tokio::time::timeout(std::time::Duration::from_secs(5), AgentClient::connect_named_pipe(path)).await {
            Ok(r) => r.map(AgentClient::dynamic),
            Err(_) => Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "the agent is busy").into()),
        }
    }
    async fn pageant() -> OpenResult {
        AgentClient::connect_pageant().await.map(AgentClient::dynamic)
    }
    match location {
        AgentLocation::Path(p) if p.as_os_str().eq_ignore_ascii_case("pageant") => {
            vec![("Pageant".into(), pageant().await)]
        }
        AgentLocation::Path(p) => vec![(p.display().to_string(), pipe(p.as_os_str()).await)],
        AgentLocation::System => {
            let mut out = Vec::new();
            match pipe(std::ffi::OsStr::new(OPENSSH_PIPE)).await {
                // Not running is normal; only report real failures.
                Err(russh::keys::Error::IO(e)) if e.kind() == std::io::ErrorKind::NotFound => {}
                r => out.push(("OpenSSH agent".into(), r)),
            }
            // Pageant reports "not running" as a combination of errors from
            // its two transports; any failure here means it isn't usable.
            if let Ok(c) = pageant().await {
                out.push(("Pageant".into(), Ok(c)));
            }
            out
        }
    }
}
