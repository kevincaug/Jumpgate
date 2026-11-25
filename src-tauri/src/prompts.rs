//! Bridges SSH/RDP callbacks that need a human decision (host keys,
//! passwords, one-time codes) to the UI. A prompt is emitted as a `prompt`
//! event; the UI answers with the `prompt_respond` command.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use ca_ssh::client::SecretPrompt;
use ca_ssh::{HostKeyPrompt, Interaction, KbdPrompt};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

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
        let v = self.broker.ask(&self.session_id, "secret", prompt).await?;
        v.as_str().map(|s| Zeroizing::new(s.to_string()))
    }

    async fn banner(&self, _host: &str, text: &str) {
        (self.banner)(text);
    }
}
