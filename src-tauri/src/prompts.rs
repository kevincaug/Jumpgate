//! Bridges SSH/RDP callbacks that need a human decision (host keys,
//! passwords, one-time codes) to the UI. A prompt is emitted as a `prompt`
//! event; the UI answers with the `prompt_respond` command.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use jumpgate_ssh::client::{LoginPrompt, SecretKind, SecretPrompt};
use jumpgate_ssh::{HostKeyPrompt, Interaction, KbdPrompt};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use crate::hops::{HopInfo, SaveTarget};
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
    /// The servers of the chain, in hop order.
    pub hops: Vec<HopInfo>,
    /// Secrets the user asked to save, waiting for the server to accept them.
    wanted: Mutex<HashSet<(usize, SecretKind)>>,
    /// Hops whose typed user name / password should be saved once accepted.
    save_login: Mutex<HashSet<usize>>,
}

impl SessionUi {
    pub fn new(
        broker: Arc<PromptBroker>,
        session_id: String,
        banner: Box<dyn Fn(&str) + Send + Sync>,
        hops: Vec<HopInfo>,
    ) -> Self {
        Self {
            broker,
            session_id,
            banner,
            hops,
            wanted: Mutex::new(HashSet::new()),
            save_login: Mutex::new(HashSet::new()),
        }
    }

    fn target(&self, hop: usize) -> Option<&SaveTarget> {
        self.hops.get(hop).and_then(|h| h.credential.as_ref())
    }

    fn state(&self) -> tauri::State<'_, AppState> {
        self.broker.app.state::<AppState>()
    }

    /// The secret already stored for this hop's credential, if any (e.g. it
    /// was just typed and saved for an earlier hop using the same credential).
    fn stored(&self, hop: usize, kind: SecretKind) -> Option<Zeroizing<String>> {
        let target = self.target(hop)?;
        let state = self.state();
        let vault = state.vault.lock().unwrap();
        let secret = vault.as_ref()?.get(target.credential_id)?;
        let value = match kind {
            SecretKind::Password => secret.password.clone(),
            SecretKind::KeyPassphrase => secret.passphrase.clone(),
        };
        value.filter(|v| !v.is_empty()).map(Zeroizing::new)
    }

    fn vault_state(&self) -> &'static str {
        let state = self.state();
        if state.vault.lock().unwrap().is_some() {
            "unlocked"
        } else if jumpgate_core::vault::Vault::exists(&state.vault_path) {
            "locked"
        } else {
            "missing"
        }
    }

    fn notify(&self, text: String, error: bool) {
        let _ = self.broker.app.emit("notify", serde_json::json!({ "text": text, "error": error }));
    }

    /// Changes the document from the backend, saves it and tells the UI.
    fn update_doc(&self, change: impl FnOnce(&mut jumpgate_core::Document)) -> anyhow::Result<()> {
        let state = self.state();
        let mut doc = state.doc.lock().unwrap();
        let mut next = doc.clone();
        change(&mut next);
        state.store.save(&next)?;
        *doc = next.clone();
        drop(doc);
        let _ = self.broker.app.emit("doc-changed", next);
        Ok(())
    }

    fn save_login(&self, hop: usize, username: &str, password: Option<&Zeroizing<String>>) -> anyhow::Result<String> {
        let info = self.hops.get(hop).ok_or_else(|| anyhow::anyhow!("unknown hop"))?;
        let state = self.state();
        match &info.credential {
            // Update the connection's credential.
            Some(target) => {
                let saved_password = match password {
                    Some(pw) => {
                        let mut vault = state.vault.lock().unwrap();
                        match vault.as_mut() {
                            Some(v) => {
                                let mut s = v.get(target.credential_id).cloned().unwrap_or_default();
                                s.password = Some(pw.to_string());
                                v.set(target.credential_id, s)?;
                                true
                            }
                            None => false,
                        }
                    }
                    None => false,
                };
                let id = target.credential_id;
                let user = username.to_string();
                self.update_doc(|d| {
                    if let Some(c) = d.credentials.iter_mut().find(|c| c.id == id) {
                        c.username = user;
                    }
                })?;
                Ok(if saved_password {
                    format!("User name and password saved to credential \"{}\".", target.name)
                } else {
                    format!("User name saved to credential \"{}\".", target.name)
                })
            }
            // No credential yet: create one when the vault can hold the password.
            None => {
                let conn_id = info.connection_id;
                let new_credential = match password {
                    Some(pw) => {
                        let mut vault = state.vault.lock().unwrap();
                        match vault.as_mut() {
                            Some(v) => {
                                let id = uuid::Uuid::new_v4();
                                v.set(id, jumpgate_core::vault::Secret::with_password(pw.as_str()))?;
                                Some(id)
                            }
                            None => None,
                        }
                    }
                    None => None,
                };
                match new_credential {
                    Some(id) => {
                        let name = format!("{username} ({})", info.connection_name);
                        let (user, cred_name) = (username.to_string(), name.clone());
                        self.update_doc(|d| {
                            d.credentials.push(jumpgate_core::Credential {
                                id,
                                name: cred_name,
                                username: user,
                                kind: jumpgate_core::CredentialKind::Password,
                                key_path: None,
                                notes: String::new(),
                            });
                            if let Some(c) = d.connections.iter_mut().find(|c| c.id == conn_id) {
                                c.credential_id = Some(id);
                                c.username = None;
                            }
                        })?;
                        Ok(format!("Saved as the new credential \"{name}\"."))
                    }
                    None => {
                        let user = username.to_string();
                        self.update_doc(|d| {
                            if let Some(c) = d.connections.iter_mut().find(|c| c.id == conn_id) {
                                c.username = Some(user);
                            }
                        })?;
                        Ok(format!("User name saved for \"{}\".", info.connection_name))
                    }
                }
            }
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

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LoginPromptData {
    #[serde(flatten)]
    prompt: LoginPrompt,
    /// The credential the login would be saved to; `None` means a new one.
    credential: Option<String>,
    vault: &'static str,
    /// False for quick-connect sessions, which are not saved.
    can_save: bool,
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
        // A typed user name is saved together with its password instead.
        if self.save_login.lock().unwrap().contains(&hop) {
            return;
        }
        if !self.wanted.lock().unwrap().remove(&(hop, kind)) {
            return;
        }
        let Some(target) = self.target(hop) else { return };
        let result = {
            let state = self.state();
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
        match result {
            Ok(()) => self.notify(format!("{what} saved to credential \"{}\".", target.name), false),
            Err(e) => self.notify(format!("Could not save the {}: {e:#}", what.to_lowercase()), true),
        }
    }

    async fn ask_login(&self, prompt: LoginPrompt) -> Option<(String, Zeroizing<String>)> {
        let hop = prompt.hop;
        let data = LoginPromptData {
            credential: self.target(hop).map(|t| t.name.clone()),
            vault: self.vault_state(),
            can_save: self.hops.get(hop).is_some_and(|h| h.saved),
            prompt,
        };
        let v = self.broker.ask(&self.session_id, "login", data).await?;
        let username = v.get("username").and_then(Value::as_str).unwrap_or_default().trim().to_string();
        let password = v.get("password").and_then(Value::as_str).unwrap_or_default().to_string();
        if username.is_empty() {
            return None;
        }
        let mut save = self.save_login.lock().unwrap();
        if v.get("save").and_then(Value::as_bool).unwrap_or(false) {
            save.insert(hop);
        } else {
            save.remove(&hop);
        }
        Some((username, Zeroizing::new(password)))
    }

    async fn login_accepted(&self, hop: usize, username: &str, password: Option<&Zeroizing<String>>) {
        if !self.save_login.lock().unwrap().remove(&hop) {
            return;
        }
        match self.save_login(hop, username, password) {
            Ok(msg) => self.notify(msg, false),
            Err(e) => self.notify(format!("Could not save the login: {e:#}"), true),
        }
    }

    async fn banner(&self, _host: &str, text: &str) {
        (self.banner)(text);
    }
}
