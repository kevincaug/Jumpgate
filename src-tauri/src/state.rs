use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use jumpgate_core::store::DocumentStore;
use jumpgate_core::vault::Vault;
use jumpgate_core::Document;
use jumpgate_ssh::forward::Forward;
use jumpgate_ssh::known_hosts::KnownHosts;
use jumpgate_ssh::sftp::SftpClient;
use jumpgate_ssh::shell::ShellWriter;
use jumpgate_ssh::SshConnection;
use tauri::AppHandle;
use tokio::task::AbortHandle;
use uuid::Uuid;

use crate::prompts::PromptBroker;

pub struct AppState {
    pub data_dir: PathBuf,
    pub store: DocumentStore,
    pub doc: Mutex<Document>,
    pub vault_path: PathBuf,
    pub vault: Mutex<Option<Vault>>,
    pub known_hosts: Arc<KnownHosts>,
    pub rdp_certs: Arc<jumpgate_rdp::cert::CertStore>,
    pub prompts: Arc<PromptBroker>,
    pub sessions: tokio::sync::Mutex<HashMap<String, SessionSlot>>,
    pub settings_store: crate::settings::SettingsStore,
    pub settings: Mutex<crate::settings::Settings>,
    /// Running SFTP transfers by the id the UI gave them, to cancel them.
    pub transfers: Mutex<HashMap<String, jumpgate_ssh::transfer::CancelFlag>>,
}

impl AppState {
    pub fn load(app: AppHandle, data_dir: PathBuf) -> Result<Self> {
        let store = DocumentStore::new(data_dir.join("connections.json"));
        let doc = store.load()?;
        let vault_path = data_dir.join("vault.json");
        let vault = if Vault::exists(&vault_path) {
            Vault::unlock_from_keychain(&vault_path).unwrap_or_else(|e| {
                tracing::warn!("keychain unlock skipped: {e:#}");
                None
            })
        } else {
            None
        };
        let settings_store = crate::settings::SettingsStore::new(data_dir.join("settings.json"));
        let settings = Mutex::new(settings_store.load());
        Ok(Self {
            settings_store,
            settings,
            known_hosts: Arc::new(KnownHosts::new(data_dir.join("known_hosts"))),
            rdp_certs: Arc::new(jumpgate_rdp::cert::CertStore::new(data_dir.join("rdp_certificates.json"))),
            prompts: Arc::new(PromptBroker::new(app)),
            data_dir,
            store,
            doc: Mutex::new(doc),
            vault_path,
            vault: Mutex::new(vault),
            sessions: tokio::sync::Mutex::new(HashMap::new()),
            transfers: Mutex::new(HashMap::new()),
        })
    }
}

pub enum SessionSlot {
    /// Still connecting (or waiting on a prompt); abort to cancel.
    Connecting(AbortHandle),
    Ssh(Arc<SshSession>),
    Rdp(RdpSession),
}

/// An RDP session runs on its own thread; this is how the app talks to it.
pub struct RdpSession {
    /// Dropping the sender ends the session thread.
    pub input: tokio::sync::mpsc::UnboundedSender<jumpgate_rdp::Input>,
    /// SSH connection used as gateway, kept open for the session's lifetime.
    pub gateway: Option<Arc<SshConnection>>,
}

pub struct SshSession {
    pub connection_id: Uuid,
    pub conn: Arc<SshConnection>,
    pub shell: ShellWriter,
    pub reader: AbortHandle,
    pub tunnels: tokio::sync::Mutex<HashMap<Uuid, TunnelState>>,
    pub sftp: tokio::sync::Mutex<Option<Arc<SftpClient>>>,
    /// Where terminal output is being recorded, if anywhere.
    pub log: Arc<std::sync::Mutex<Option<crate::logging::SessionLog>>>,
}

#[derive(Default)]
pub struct TunnelState {
    pub forward: Option<Forward>,
    pub error: Option<String>,
}

impl SshSession {
    pub async fn shutdown(&self) {
        self.reader.abort();
        for (_, t) in self.tunnels.lock().await.drain() {
            if let Some(f) = t.forward {
                f.stop().await;
            }
        }
        if let Some(sftp) = self.sftp.lock().await.take() {
            sftp.close().await;
        }
        self.shell.close().await;
        self.conn.disconnect().await;
    }
}
