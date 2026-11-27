//! Checking for, downloading and installing new versions.
//!
//! The UI drives the updater through these commands only (the webview gets
//! no updater permissions). `Update::download` verifies the file against the
//! public key in `plugins.updater.pubkey`, so nothing unsigned is installed.

use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};

use crate::error::CmdResult;

/// A connection that can't be made, or goes quiet this long, fails instead
/// of leaving a check or download hanging (no limit on total download time).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(30);

const SIGNATURE_MISMATCH: &str = "The update's signature doesn't match the publisher's key, so it was not installed.";
/// `requireSignedVersion`: the signature must name the version on offer, so a
/// tampered update list can't pass off an older release as a newer one.
const VERSION_MISMATCH: &str =
    "The update was signed for a different version than the one on offer, so it was not installed.";

/// A newer version on offer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    /// RFC 3339, as published.
    pub date: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub done: u64,
    pub total: Option<u64>,
}

/// The update found by the last check, and its file once downloaded.
#[derive(Default)]
pub struct UpdateState(tokio::sync::Mutex<Option<Pending>>);

struct Pending {
    update: Update,
    bytes: Option<Vec<u8>>,
}

/// Why updates can't be used, if they can't: a build without a public key
/// (local and test builds) and no test override.
pub(crate) fn update_config_error(pubkey_configured: bool, overridden: bool) -> Option<&'static str> {
    (!pubkey_configured && !overridden).then_some("Updates aren't set up in this build.")
}

/// Test overrides for the endpoint and public key; debug builds only.
fn test_overrides() -> (Option<String>, Option<String>) {
    if !cfg!(debug_assertions) {
        return (None, None);
    }
    let var = |name| std::env::var(name).ok().filter(|v: &String| !v.trim().is_empty());
    (var("CONNECTAGGREGATOR_UPDATE_ENDPOINT"), var("CONNECTAGGREGATOR_UPDATE_PUBKEY"))
}

fn updater(app: &AppHandle) -> anyhow::Result<Updater> {
    let (endpoint, pubkey) = test_overrides();
    let configured = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.trim().is_empty());
    if let Some(problem) = update_config_error(configured, pubkey.is_some()) {
        anyhow::bail!(problem);
    }
    let mut builder = app
        .updater_builder()
        .configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT).read_timeout(READ_TIMEOUT));
    if let Some(endpoint) = endpoint {
        builder = builder.endpoints(vec![endpoint.parse()?])?;
    }
    if let Some(pubkey) = pubkey {
        builder = builder.pubkey(pubkey);
    }
    Ok(builder.build()?)
}

fn describe(e: tauri_plugin_updater::Error) -> anyhow::Error {
    match e {
        tauri_plugin_updater::Error::Minisign(_) | tauri_plugin_updater::Error::SignatureUtf8(_) => {
            anyhow::anyhow!(SIGNATURE_MISMATCH)
        }
        tauri_plugin_updater::Error::MissingSignedVersion | tauri_plugin_updater::Error::SignedVersionMismatch { .. } => {
            anyhow::anyhow!(VERSION_MISMATCH)
        }
        other => other.into(),
    }
}

/// Asks the update server for a newer version. `None`: this is the latest.
#[tauri::command]
pub async fn update_check(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<Option<UpdateInfo>> {
    let update = updater(&app)?.check().await.map_err(describe)?;
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone().filter(|n| !n.trim().is_empty()),
        date: u.raw_json.get("pub_date").and_then(|d| d.as_str()).map(str::to_string),
    });
    *state.0.lock().await = update.map(|update| Pending { update, bytes: None });
    Ok(info)
}

/// Downloads the update found by the last check and verifies its signature.
#[tauri::command]
pub async fn update_download(state: State<'_, UpdateState>, on_progress: Channel<UpdateProgress>) -> CmdResult<()> {
    let update = state.0.lock().await.as_ref().map(|p| p.update.clone());
    let Some(update) = update else { crate::error::bail_cmd!("Check for updates first.") };
    let mut done = 0u64;
    let mut total = None;
    let mut last = Instant::now() - Duration::from_secs(1);
    let bytes = update
        .download(
            |chunk, length| {
                done += chunk as u64;
                total = length;
                if last.elapsed() >= Duration::from_millis(100) {
                    last = Instant::now();
                    let _ = on_progress.send(UpdateProgress { done, total });
                }
            },
            || {},
        )
        .await
        .map_err(describe)?;
    let _ = on_progress.send(UpdateProgress { done: bytes.len() as u64, total: Some(bytes.len() as u64) });
    if let Some(pending) = state.0.lock().await.as_mut().filter(|p| p.update.version == update.version) {
        pending.bytes = Some(bytes);
    }
    Ok(())
}

/// Installs the downloaded update and restarts the app. On Windows the
/// installer takes over and the app exits while installing.
#[tauri::command]
pub async fn update_install(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<()> {
    let pending = state.0.lock().await.as_ref().and_then(|p| p.bytes.clone().map(|b| (p.update.clone(), b)));
    let Some((update, bytes)) = pending else { crate::error::bail_cmd!("Download the update first.") };
    tokio::task::spawn_blocking(move || update.install(bytes)).await?.map_err(describe)?;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_config_error_only_without_key_or_override() {
        assert_eq!(update_config_error(false, false), Some("Updates aren't set up in this build."));
        assert_eq!(update_config_error(true, false), None);
        assert_eq!(update_config_error(false, true), None);
    }
}
