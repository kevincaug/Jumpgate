use std::path::PathBuf;

use jumpgate_core::import::{self, ImportError, ImportKind, Imported};
use jumpgate_core::{Document, Protocol};
use serde::Serialize;
use tauri::State;

use crate::error::{bail_cmd, CmdResult};
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRow {
    name: String,
    host: String,
    protocol: Protocol,
    folder: String,
    has_password: bool,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ImportPreview {
    NeedsPassword,
    #[serde(rename_all = "camelCase")]
    Ok {
        ssh: usize,
        rdp: usize,
        folders: usize,
        credentials: usize,
        passwords: usize,
        /// Passwords that need the master password used for the export.
        locked_passwords: usize,
        warnings: Vec<String>,
        rows: Vec<PreviewRow>,
        suggested_name: Option<String>,
    },
}

fn run_import(kind: ImportKind, paths: &[PathBuf], password: Option<&str>) -> anyhow::Result<Option<Imported>> {
    match import::import(kind, paths, password) {
        Ok(i) => Ok(Some(i)),
        Err(e) if e.downcast_ref::<ImportError>().is_some() => Ok(None),
        Err(e) => Err(e),
    }
}

fn folder_name(imp: &Imported, id: Option<uuid::Uuid>) -> String {
    let mut parts = Vec::new();
    let mut cur = id;
    while let Some(f) = cur.and_then(|id| imp.folders.iter().find(|f| f.id == id)) {
        parts.push(f.name.clone());
        cur = f.parent_id;
        if parts.len() > 32 {
            break;
        }
    }
    parts.reverse();
    parts.join(" / ")
}

#[tauri::command]
pub async fn import_preview(kind: ImportKind, paths: Vec<PathBuf>, password: Option<String>) -> CmdResult<ImportPreview> {
    let imp = tokio::task::spawn_blocking(move || run_import(kind, &paths, password.as_deref())).await??;
    let Some(imp) = imp else { return Ok(ImportPreview::NeedsPassword) };
    if imp.connections.is_empty() {
        let hint = imp.warnings.first().map(|w| format!(" ({w})")).unwrap_or_default();
        bail_cmd!("no connections were found{hint}");
    }
    let rows = imp
        .connections
        .iter()
        .take(500)
        .map(|c| PreviewRow {
            name: c.name.clone(),
            host: match c.port {
                Some(p) => format!("{}:{p}", c.host),
                None => c.host.clone(),
            },
            protocol: c.protocol,
            folder: folder_name(&imp, c.parent_id),
            has_password: c.credential_id.is_some_and(|id| imp.secrets.contains_key(&id)),
        })
        .collect();
    Ok(ImportPreview::Ok {
        ssh: imp.connections.iter().filter(|c| c.protocol == Protocol::Ssh).count(),
        rdp: imp.connections.iter().filter(|c| c.protocol == Protocol::Rdp).count(),
        folders: imp.folders.len(),
        credentials: imp.credentials.len(),
        passwords: imp.secrets.len(),
        locked_passwords: imp.locked_passwords,
        warnings: imp.warnings.clone(),
        rows,
        suggested_name: imp.suggested_name.clone(),
    })
}

/// Imports into a new top-level folder and returns the updated document.
#[tauri::command]
pub async fn import_apply(
    state: State<'_, AppState>,
    kind: ImportKind,
    paths: Vec<PathBuf>,
    password: Option<String>,
    folder_name: String,
    import_passwords: bool,
) -> CmdResult<Document> {
    let imp = tokio::task::spawn_blocking(move || run_import(kind, &paths, password.as_deref())).await??;
    let Some(imp) = imp else { bail_cmd!("the master password for this file is needed") };
    if import_passwords && !imp.secrets.is_empty() && state.vault.lock().unwrap().is_none() {
        bail_cmd!("unlock or create the vault to import passwords");
    }
    let name = if folder_name.trim().is_empty() { format!("Imported from {}", kind.label()) } else { folder_name };
    let mut doc = state.doc.lock().unwrap().clone();
    let secrets = imp.merge_into(&mut doc, name.trim());
    state.store.save(&doc)?;
    if import_passwords {
        if let Some(vault) = state.vault.lock().unwrap().as_mut() {
            for (id, secret) in secrets {
                vault.set(id, secret)?;
            }
        }
    }
    *state.doc.lock().unwrap() = doc.clone();
    Ok(doc)
}

/// The user's OpenSSH config, if there is one.
#[tauri::command]
pub fn default_ssh_config() -> Option<String> {
    let p = std::env::home_dir()?.join(".ssh").join("config");
    p.exists().then(|| p.display().to_string())
}
