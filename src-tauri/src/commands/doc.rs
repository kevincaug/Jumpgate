use std::collections::HashSet;

use jumpgate_core::Document;
use serde::Serialize;
use tauri::State;

use crate::error::CmdResult;
use crate::settings::Settings;
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    version: &'static str,
    data_dir: String,
    platform: &'static str,
}

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        data_dir: state.data_dir.display().to_string(),
        platform: std::env::consts::OS,
    }
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn settings_set(state: State<'_, AppState>, settings: Settings) -> CmdResult<()> {
    state.settings_store.save(&settings)?;
    *state.settings.lock().unwrap() = settings;
    Ok(())
}

/// Monospace font families installed on this computer (for the font picker).
#[tauri::command]
pub async fn system_monospace_fonts() -> CmdResult<Vec<String>> {
    Ok(tokio::task::spawn_blocking(crate::settings::monospace_fonts).await?)
}

#[tauri::command]
pub fn doc_load(state: State<'_, AppState>) -> Document {
    state.doc.lock().unwrap().clone()
}

/// Replaces the whole document. Secrets of credentials that were deleted are
/// removed from the vault (when it is unlocked).
#[tauri::command]
pub fn doc_save(state: State<'_, AppState>, doc: Document) -> CmdResult<()> {
    state.store.save(&doc)?;
    let ids: HashSet<_> = doc.credentials.iter().map(|c| c.id).collect();
    if let Some(vault) = state.vault.lock().unwrap().as_mut() {
        vault.retain(|id| ids.contains(id))?;
    }
    *state.doc.lock().unwrap() = doc;
    Ok(())
}
