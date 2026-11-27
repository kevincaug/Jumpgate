//! Turns connections from the document into SSH hop specifications, pulling
//! credentials from the vault.

use std::path::PathBuf;

use anyhow::{anyhow, Result};
use jumpgate_core::vault::Vault;
use jumpgate_core::{Connection, CredentialKind, Document, Protocol};
use jumpgate_ssh::agent::AgentLocation;
use jumpgate_ssh::{Auth, HopSpec};
use uuid::Uuid;
use zeroize::Zeroizing;

/// The SSH hops needed to reach `target_id`: its gateways, plus the target
/// itself when it is an SSH connection. `agent` is where to find the SSH
/// agent, for connections that use it.
pub fn hops_for(doc: &Document, vault: Option<&Vault>, target_id: Uuid, agent: &AgentLocation) -> Result<Vec<HopSpec>> {
    let target = doc.connection(target_id).ok_or_else(|| anyhow!("connection not found"))?;
    let mut chain = doc.gateway_chain(target_id)?;
    if target.protocol == Protocol::Ssh {
        chain.push(target);
    }
    Ok(chain.into_iter().map(|c| hop_for(doc, vault, c, agent)).collect())
}

/// The credential a typed secret can be saved to.
#[derive(Clone)]
pub struct SaveTarget {
    pub credential_id: Uuid,
    pub name: String,
}

/// One server of a connection chain, for prompts and for saving what the
/// user types there.
#[derive(Clone)]
pub struct HopInfo {
    /// False for quick-connect connections, which exist only for the session.
    pub saved: bool,
    pub connection_id: Uuid,
    pub connection_name: String,
    pub credential: Option<SaveTarget>,
}

/// For each hop of the chain to `target_id` (gateways first, then the target
/// itself, also for RDP), the connection and its credential.
pub fn hop_infos(doc: &Document, target_id: Uuid) -> Vec<HopInfo> {
    let Some(target) = doc.connection(target_id) else { return Vec::new() };
    let mut chain = doc.gateway_chain(target_id).unwrap_or_default();
    chain.push(target);
    chain
        .into_iter()
        .map(|c| HopInfo {
            saved: true,
            connection_id: c.id,
            connection_name: if c.name.trim().is_empty() { c.host.clone() } else { c.name.clone() },
            credential: c.credential_id.and_then(|id| doc.credential(id)).map(|cr| SaveTarget {
                credential_id: cr.id,
                name: if cr.name.is_empty() { cr.username.clone() } else { cr.name.clone() },
            }),
        })
        .collect()
}

/// The user name set on the connection, or else on its credential. `None`
/// means the user has to be asked.
pub fn effective_username(doc: &Document, conn: &Connection) -> Option<String> {
    conn.username
        .clone()
        .filter(|u| !u.trim().is_empty())
        .or_else(|| conn.credential_id.and_then(|id| doc.credential(id)).map(|c| c.username.clone()))
        .filter(|u| !u.trim().is_empty())
}

fn hop_for(doc: &Document, vault: Option<&Vault>, conn: &Connection, agent: &AgentLocation) -> HopSpec {
    let mut auth = Vec::new();
    if let Some(cred) = conn.credential_id.and_then(|id| doc.credential(id)) {
        let secret = vault.and_then(|v| v.get(cred.id));
        let passphrase = secret.and_then(|s| s.passphrase.clone()).filter(|p| !p.is_empty()).map(Zeroizing::new);
        if let Some(key) = secret.and_then(|s| s.private_key.clone()).filter(|k| !k.trim().is_empty()) {
            auth.push(Auth::PrivateKey { text: Zeroizing::new(key), passphrase: passphrase.clone() });
        }
        if cred.kind == CredentialKind::PrivateKey {
            if let Some(path) = cred.key_path.as_deref().filter(|p| !p.trim().is_empty()) {
                auth.push(Auth::KeyFile { path: expand_home(path), passphrase });
            }
        }
        if let Some(pw) = secret.and_then(|s| s.password.clone()).filter(|p| !p.is_empty()) {
            auth.push(Auth::Password(Zeroizing::new(pw)));
        }
    }
    // After the stored password: an agent full of keys can use up the
    // server's limit on attempts (MaxAuthTries) before the password is tried.
    if conn.ssh.use_agent {
        auth.push(Auth::Agent(agent.clone()));
    }
    HopSpec {
        label: if conn.name.trim().is_empty() { conn.host.clone() } else { conn.name.clone() },
        host: conn.host.trim().to_string(),
        port: conn.effective_port(),
        // Empty: the SSH layer asks for a user name and password.
        username: effective_username(doc, conn).unwrap_or_default(),
        auth,
        allow_prompt: true,
        keepalive_secs: conn.ssh.keepalive_secs,
        forward_agent: conn.ssh.forward_agent.then(|| agent.clone()),
    }
}

pub fn expand_home(path: &str) -> PathBuf {
    match path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        Some(rest) => std::env::home_dir().map(|h| h.join(rest)).unwrap_or_else(|| PathBuf::from(path)),
        None => PathBuf::from(path),
    }
}
