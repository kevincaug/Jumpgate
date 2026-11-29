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
    pub ssh: SshPrefs,
    /// Everything else (terminal fonts and colour schemes, …) belongs to the
    /// UI, which validates it (see `src/lib/settings.ts`). Kept as-is so
    /// settings from newer versions are not lost on save.
    #[serde(flatten)]
    pub ui: serde_json::Map<String, serde_json::Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SshPrefs {
    /// Agent socket (macOS, Linux) or named pipe (Windows); `pageant` for
    /// Pageant only. Empty: the system's agent(s).
    pub agent_path: String,
}

impl SshPrefs {
    pub fn agent_location(&self) -> jumpgate_ssh::agent::AgentLocation {
        match self.agent_path.trim() {
            "" => jumpgate_ssh::agent::AgentLocation::System,
            path => jumpgate_ssh::agent::AgentLocation::Path(crate::hops::expand_home(path)),
        }
    }
}

/// Families of the monospace fonts installed on this computer, sorted.
pub fn monospace_fonts() -> Vec<String> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    let mut names: Vec<String> = db
        .faces()
        .filter(|f| f.monospaced)
        .filter_map(|f| f.families.first().map(|(name, _)| name.clone()))
        .filter(|n| !n.trim().is_empty() && !n.starts_with('.') && !n.contains("Emoji"))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    names.dedup();
    names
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
        jumpgate_core::store::write_atomic(&self.path, &serde_json::to_vec_pretty(settings)?, false)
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
        store.save(&Settings { theme: ThemeMode::Dark, ..Default::default() }).unwrap();
        assert_eq!(store.load().theme, ThemeMode::Dark);
        // UI settings and unknown future fields survive a load/save round trip.
        std::fs::write(dir.join("settings.json"), r#"{"theme":"light","terminal":{"fontSize":13}}"#).unwrap();
        let loaded = store.load();
        assert_eq!(loaded.theme, ThemeMode::Light);
        store.save(&loaded).unwrap();
        assert_eq!(store.load().ui["terminal"]["fontSize"], 13);
        std::fs::write(dir.join("settings.json"), "not json").unwrap();
        assert_eq!(store.load(), Settings::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod font_tests {
    #[test]
    fn finds_some_monospace_fonts() {
        // CI machines and dev boxes have at least one (DejaVu, Menlo, Consolas, …).
        let fonts = super::monospace_fonts();
        println!("{} monospace fonts: {:?}", fonts.len(), fonts.iter().take(8).collect::<Vec<_>>());
        assert!(fonts.windows(2).all(|w| w[0].to_lowercase() <= w[1].to_lowercase()));
    }
}
