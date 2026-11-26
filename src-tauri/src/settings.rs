//! App preferences (appearance and the like), kept in `settings.json` in the
//! data folder next to the connections, so they travel with a portable setup.

use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    /// Follow the operating system's light/dark setting.
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: ThemeMode,
}

pub struct SettingsStore {
    path: PathBuf,
}

impl SettingsStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// Missing or unreadable settings fall back to the defaults.
    pub fn load(&self) -> Settings {
        load_from(&self.path)
    }

    pub fn save(&self, settings: &Settings) -> Result<()> {
        ca_core::store::write_atomic(&self.path, &serde_json::to_vec_pretty(settings)?, false)
    }
}

fn load_from(path: &Path) -> Settings {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            tracing::warn!("ignoring unreadable {}: {e}", path.display());
            Settings::default()
        }),
        Err(_) => Settings::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_roundtrip() {
        let dir = std::env::temp_dir().join(format!("ca-settings-{}", std::process::id()));
        let store = SettingsStore::new(dir.join("settings.json"));
        assert_eq!(store.load().theme, ThemeMode::System);
        store.save(&Settings { theme: ThemeMode::Dark }).unwrap();
        assert_eq!(store.load().theme, ThemeMode::Dark);
        // Unknown future fields and a broken file do not break loading.
        std::fs::write(dir.join("settings.json"), r#"{"theme":"light","fontSize":13}"#).unwrap();
        assert_eq!(store.load().theme, ThemeMode::Light);
        std::fs::write(dir.join("settings.json"), "not json").unwrap();
        assert_eq!(store.load(), Settings::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}
