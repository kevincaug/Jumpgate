//! Exporting a folder, or everything, to a Jumpgate export file.

use std::path::PathBuf;

use jumpgate_core::export::{self, ExportFile, Scope};
use jumpgate_core::store::write_atomic;
use serde::Serialize;
use tauri::State;
use uuid::Uuid;

use crate::error::{bail_cmd, CmdResult};
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    name: String,
    folders: usize,
    connections: usize,
    credentials: usize,
    snippets: usize,
    /// Credentials with a saved password or key that can be included (0 while the vault is locked).
    passwords: usize,
    vault_unlocked: bool,
    /// Jump hosts from other folders that come along.
    jump_hosts_from_elsewhere: Vec<String>,
}

fn scope(folder_id: Option<Uuid>) -> Scope {
    folder_id.map_or(Scope::All, Scope::Folder)
}

fn summary(file: &ExportFile, vault_unlocked: bool) -> ExportSummary {
    ExportSummary {
        name: file.name.clone(),
        folders: file.folders.len(),
        connections: file.connections.len(),
        credentials: file.credentials.len(),
        snippets: file.snippets.len(),
        passwords: file.secrets.as_ref().map_or(0, |s| s.count()),
        vault_unlocked,
        jump_hosts_from_elsewhere: file.jump_hosts_from_elsewhere().to_vec(),
    }
}

/// What exporting `folder_id` (everything when absent) would include.
#[tauri::command]
pub fn export_summary(state: State<'_, AppState>, folder_id: Option<Uuid>) -> CmdResult<ExportSummary> {
    let doc = state.doc.lock().unwrap().clone();
    let vault = state.vault.lock().unwrap();
    let file = export::build(&doc, scope(folder_id), vault.as_ref())?;
    Ok(summary(&file, vault.is_some()))
}

/// Writes the export to `path`, with the saved passwords and keys (sealed with
/// the vault's key) when `include_passwords`.
#[tauri::command]
pub fn export_write(
    state: State<'_, AppState>,
    folder_id: Option<Uuid>,
    path: PathBuf,
    include_passwords: bool,
) -> CmdResult<ExportSummary> {
    let doc = state.doc.lock().unwrap().clone();
    let vault = state.vault.lock().unwrap();
    if include_passwords && vault.is_none() {
        bail_cmd!("unlock the vault to include passwords");
    }
    let file = export::build(&doc, scope(folder_id), if include_passwords { vault.as_ref() } else { None })?;
    write_atomic(&path, &serde_json::to_vec_pretty(&file)?, false)?;
    tracing::info!("exported {} connections to {}", file.connections.len(), path.display());
    Ok(summary(&file, vault.is_some()))
}
