//! SSH client layer for ConnectAggregator, built on `russh`.
//!
//! * [`client`]: connecting (directly or through a chain of jump hosts),
//!   host-key verification and authentication.
//! * [`known_hosts`]: the app's own known_hosts file, falling back to the
//!   user's `~/.ssh/known_hosts` for keys that OpenSSH already trusts.
//! * [`shell`]: interactive PTY shells for terminal tabs.

pub mod agent;
pub mod client;
pub mod forward;
pub mod known_hosts;
pub mod sftp;
pub mod shell;
pub mod transfer;

pub use client::{Auth, HopSpec, Interaction, SshConnection};
pub use russh;

/// Information shown to the user when a server's host key needs approval.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPrompt {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    /// `SHA256:...` fingerprint, as printed by OpenSSH.
    pub fingerprint: String,
    /// True when a different key was previously recorded for this host.
    pub changed: bool,
}

/// A keyboard-interactive challenge (e.g. one-time codes).
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbdPrompt {
    pub host: String,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<KbdPromptField>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbdPromptField {
    pub prompt: String,
    pub echo: bool,
}
