//! Bridges SSH/RDP callbacks that need a human decision (host keys,
//! passwords, one-time codes) to the UI. A prompt is emitted as a `prompt`
//! event; the UI answers with the `prompt_respond` command.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ca_ssh::client::{SecretKind, SecretPrompt};
use ca_ssh::{HostKeyPrompt, Interaction, KbdPrompt};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use crate::hops::SaveTarget;
use crate::state::AppState;

struct Pending {
    session_id: String,
    tx: oneshot::Sender<Value>,
}

pub struct PromptBroker {
    app: AppHandle,
    pending: Mutex<HashMap<String, Pending>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PromptEvent<'a, T: Serialize> {
    id: &'a str,
    session_id: &'a str,
    kind: &'a str,
    data: T,
}

impl PromptBroker {
    pub fn new(app: AppHandle) -> Self {
        Self { app, pending: Mutex::new(HashMap::new()) }
    }

    /// Shows a prompt and waits for the answer. `None` means cancelled
    /// (including the session being closed while the prompt was open).
    pub async fn ask(&self, session_id: &str, kind: &str, data: impl Serialize + Clone) -> Option<Value> {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), Pending { session_id: session_id.into(), tx });
        // If the connection attempt is abandoned while waiting (timeout, tab
        // closed), withdraw the prompt from the UI.
        let _guard = Withdraw { broker: self, id: &id };
        let event = PromptEvent { id: &id, session_id, kind, data };
        if self.app.emit("prompt", event).is_err() {
            return None;
        }
        rx.await.ok().filter(|v| !v.is_null())
    }

    pub fn respond(&self, id: &str, value: Value) {
        if let Some(p) = self.pending.lock().unwrap().remove(id) {
            let _ = p.tx.send(value);
        }
    }

    /// Cancels every open prompt that belongs to `session_id`.
    pub fn cancel_session(&self, session_id: &str) {
        let mut pending = self.pending.lock().unwrap();
        let ids: Vec<String> =
            pending.iter().filter(|(_, p)| p.session_id == session_id).map(|(id, _)| id.clone()).collect();
        for id in ids {
            pending.remove(&id);
            let _ = self.app.emit("prompt-cancelled", &id);
        }
    }
}

struct Withdraw<'a> {
    broker: &'a PromptBroker,
    id: &'a str,
}

impl Drop for Withdraw<'_> {
    fn drop(&mut self) {
        // Still pending means nobody answered it.
        if self.broker.pending.lock().unwrap().remove(self.id).is_some() {
            let _ = self.broker.app.emit("prompt-cancelled", self.id);
        }
    }
}

/// [`Interaction`] for one tab: prompts are tagged with its session id.
pub struct SessionUi {
    pub broker: Arc<PromptBroker>,
    pub session_id: String,
    pub banner: Box<dyn Fn(&str) + Send + Sync>,
    /// Per hop, the credential a typed password can be saved to.
    pub save_targets: Vec<Option<SaveTarget>>,
    /// Secrets the user asked to save, waiting for the server to accept them.
    pub wanted: Mutex<HashSet<(usize, SecretKind)>>,
}

impl SessionUi {
    pub fn new(
        broker: Arc<PromptBroker>,
        session_id: String,
        banner: Box<dyn Fn(&str) + Send + Sync>,
        save_targets: Vec<Option<SaveTarget>>,
    ) -> Self {
        Self { broker, session_id, banner, save_targets, wanted: Mutex::new(HashSet::new()) }
    }

    fn target(&self, hop: usize) -> Option<&SaveTarget> {
        self.save_targets.get(hop).and_then(|t| t.as_ref())
    }

    /// The secret already stored for this hop's credential, if any (e.g. it
    /// was just typed and saved for an earlier hop using the same credential).
    fn stored(&self, hop: usize, kind: SecretKind) -> Option<Zeroizing<String>> {
        let target = self.target(hop)?;
        let state = self.broker.app.state::<AppState>();
        let vault = state.vault.lock().unwrap();
        let secret = vault.as_ref()?.get(target.credential_id)?;
        let value = match kind {
            SecretKind::Password => secret.password.clone(),
            SecretKind::KeyPassphrase => secret.passphrase.clone(),
        };
        value.filter(|v| !v.is_empty()).map(Zeroizing::new)
    }

    fn vault_state(&self) -> &'static str {
        let state = self.broker.app.state::<AppState>();
        if state.vault.lock().unwrap().is_some() {
            "unlocked"
        } else if ca_core::vault::Vault::exists(&state.vault_path) {
            "locked"
        } else {
            "missing"
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SecretPromptData {
    #[serde(flatten)]
    prompt: SecretPrompt,
    save_to: Option<SaveOffer>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SaveOffer {
    credential: String,
    /// "unlocked", "locked" or "missing".
    vault: &'static str,
}

#[async_trait]
impl Interaction for SessionUi {
    async fn verify_host_key(&self, prompt: HostKeyPrompt) -> bool {
        self.broker.ask(&self.session_id, "hostKey", prompt).await.and_then(|v| v.as_bool()).unwrap_or(false)
    }

    async fn keyboard_interactive(&self, prompt: KbdPrompt) -> Option<Vec<String>> {
        let v = self.broker.ask(&self.session_id, "keyboardInteractive", prompt).await?;
        serde_json::from_value(v).ok()
    }

    async fn ask_secret(&self, prompt: SecretPrompt) -> Option<Zeroizing<String>> {
        let (hop, kind) = (prompt.hop, prompt.kind);
        // A first attempt can use what is in the vault by now.
        if !prompt.retry {
            if let Some(stored) = self.stored(hop, kind) {
                return Some(stored);
            }
        }
        let save_to = self.target(hop).map(|t| SaveOffer { credential: t.name.clone(), vault: self.vault_state() });
        let v = self.broker.ask(&self.session_id, "secret", SecretPromptData { prompt, save_to }).await?;
        // The answer is the text, or {value, save} when saving was offered.
        let (value, save) = match &v {
            Value::String(s) => (s.clone(), false),
            Value::Object(o) => (
                o.get("value").and_then(Value::as_str).unwrap_or_default().to_string(),
                o.get("save").and_then(Value::as_bool).unwrap_or(false),
            ),
            _ => return None,
        };
        let mut wanted = self.wanted.lock().unwrap();
        if save && self.target(hop).is_some() {
            wanted.insert((hop, kind));
        } else {
            wanted.remove(&(hop, kind));
        }
        Some(Zeroizing::new(value))
    }

    async fn secret_accepted(&self, hop: usize, kind: SecretKind, secret: &Zeroizing<String>) {
        if !self.wanted.lock().unwrap().remove(&(hop, kind)) {
            return;
        }
        let Some(target) = self.target(hop) else { return };
        let state = self.broker.app.state::<AppState>();
        let result = {
            let mut vault = state.vault.lock().unwrap();
            match vault.as_mut() {
                None => Err(anyhow::anyhow!("the vault is locked")),
                Some(v) => {
                    let mut s = v.get(target.credential_id).cloned().unwrap_or_default();
                    match kind {
                        SecretKind::Password => s.password = Some(secret.to_string()),
                        SecretKind::KeyPassphrase => s.passphrase = Some(secret.to_string()),
                    }
                    v.set(target.credential_id, s)
                }
            }
        };
        let what = if kind == SecretKind::Password { "Password" } else { "Passphrase" };
        let note = match result {
            Ok(()) => serde_json::json!({ "text": format!("{what} saved to credential \"{}\".", target.name) }),
            Err(e) => serde_json::json!({ "text": format!("Could not save the {}: {e:#}", what.to_lowercase()), "error": true }),
        };
        let _ = self.broker.app.emit("notify", note);
    }

    async fn banner(&self, _host: &str, text: &str) {
        (self.banner)(text);
    }
}
