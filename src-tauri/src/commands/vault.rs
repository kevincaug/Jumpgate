use jumpgate_core::vault::{Secret, Vault};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

use crate::error::{bail_cmd, CmdResult};
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    exists: bool,
    unlocked: bool,
    remembered: bool,
    /// Set when the vault opened but the keychain could not be updated.
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

#[tauri::command]
pub fn vault_status(state: State<'_, AppState>) -> VaultStatus {
    let vault = state.vault.lock().unwrap();
    VaultStatus {
        exists: Vault::exists(&state.vault_path),
        unlocked: vault.is_some(),
        remembered: vault.as_ref().is_some_and(|v| v.is_remembered()),
        warning: None,
    }
}

/// Keychain problems must not stop the vault from opening; they are reported
/// as a warning instead.
fn apply_remember(vault: &Vault, remember: bool) -> Option<String> {
    let r = if remember { vault.remember_in_keychain() } else { vault.forget_keychain() };
    r.err().map(|e| {
        tracing::warn!("{e:#}");
        format!("{e:#}")
    })
}

#[tauri::command]
pub async fn vault_create(state: State<'_, AppState>, password: String, remember: bool) -> CmdResult<VaultStatus> {
    if Vault::exists(&state.vault_path) {
        bail_cmd!("a vault already exists");
    }
    let path = state.vault_path.clone();
    let vault = tokio::task::spawn_blocking(move || Vault::create(path, &password)).await??;
    let warning = apply_remember(&vault, remember);
    *state.vault.lock().unwrap() = Some(vault);
    Ok(VaultStatus { warning, ..vault_status(state) })
}

#[tauri::command]
pub async fn vault_unlock(state: State<'_, AppState>, password: String, remember: bool) -> CmdResult<VaultStatus> {
    let path = state.vault_path.clone();
    let vault = tokio::task::spawn_blocking(move || Vault::unlock(path, &password)).await??;
    let warning = apply_remember(&vault, remember);
    *state.vault.lock().unwrap() = Some(vault);
    Ok(VaultStatus { warning, ..vault_status(state) })
}

#[tauri::command]
pub fn vault_lock(state: State<'_, AppState>, forget_device: bool) -> CmdResult<VaultStatus> {
    if let Some(v) = state.vault.lock().unwrap().take() {
        if forget_device {
            v.forget_keychain()?;
        }
    }
    Ok(vault_status(state))
}

#[tauri::command]
pub async fn vault_change_password(
    state: State<'_, AppState>,
    current: String,
    new_password: String,
) -> CmdResult<()> {
    let path = state.vault_path.clone();
    // Verify the current password independently of the unlocked copy.
    tokio::task::spawn_blocking(move || Vault::unlock(path, &current)).await??;
    let mut vault = state.vault.lock().unwrap().take().ok_or_else(|| anyhow::anyhow!("the vault is locked"))?;
    let result = tokio::task::spawn_blocking(move || {
        let r = vault.change_password(&new_password);
        (vault, r)
    })
    .await?;
    *state.vault.lock().unwrap() = Some(result.0);
    result.1?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretStatus {
    password: bool,
    private_key: bool,
    passphrase: bool,
}

/// Which secret fields are stored for a credential. Values never leave the backend.
#[tauri::command]
pub fn secret_status(state: State<'_, AppState>, credential_id: Uuid) -> CmdResult<SecretStatus> {
    let vault = state.vault.lock().unwrap();
    let Some(vault) = vault.as_ref() else { bail_cmd!("the vault is locked") };
    let s = vault.get(credential_id);
    let has = |f: fn(&Secret) -> &Option<String>| s.is_some_and(|s| f(s).as_deref().is_some_and(|v| !v.is_empty()));
    Ok(SecretStatus {
        password: has(|s| &s.password),
        private_key: has(|s| &s.private_key),
        passphrase: has(|s| &s.passphrase),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldUpdate {
    Keep,
    Clear,
    Set(String),
}

impl FieldUpdate {
    fn apply(self, field: &mut Option<String>) {
        match self {
            FieldUpdate::Keep => {}
            FieldUpdate::Clear => *field = None,
            FieldUpdate::Set(v) => *field = Some(v),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretUpdate {
    password: FieldUpdate,
    private_key: FieldUpdate,
    passphrase: FieldUpdate,
}

#[tauri::command]
pub fn secret_update(state: State<'_, AppState>, credential_id: Uuid, update: SecretUpdate) -> CmdResult<()> {
    let mut vault = state.vault.lock().unwrap();
    let Some(vault) = vault.as_mut() else { bail_cmd!("unlock the vault to save secrets") };
    let mut secret = vault.get(credential_id).cloned().unwrap_or_default();
    update.password.apply(&mut secret.password);
    update.private_key.apply(&mut secret.private_key);
    update.passphrase.apply(&mut secret.passphrase);
    vault.set(credential_id, secret)?;
    Ok(())
}

#[tauri::command]
pub fn prompt_respond(state: State<'_, AppState>, id: String, value: serde_json::Value) {
    state.prompts.respond(&id, value);
}
