use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use russh::keys::{self, HashAlg, PublicKey};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyStatus {
    Trusted,
    Unknown,
    Changed,
}

/// Host-key store. The app writes only to its own file; the user's OpenSSH
/// `known_hosts` is consulted read-only so hosts already trusted there do
/// not prompt again.
pub struct KnownHosts {
    app_file: PathBuf,
    user_file: Option<PathBuf>,
}

impl KnownHosts {
    pub fn new(app_file: impl Into<PathBuf>) -> Self {
        let user_file = std::env::home_dir().map(|h| h.join(".ssh").join("known_hosts"));
        Self { app_file: app_file.into(), user_file }
    }

    #[cfg(test)]
    fn with_user_file(app_file: PathBuf, user_file: Option<PathBuf>) -> Self {
        Self { app_file, user_file }
    }

    pub fn check(&self, host: &str, port: u16, key: &PublicKey) -> HostKeyStatus {
        match check_file(&self.app_file, host, port, key) {
            HostKeyStatus::Unknown => {}
            other => return other,
        }
        match &self.user_file {
            Some(f) => check_file(f, host, port, key),
            None => HostKeyStatus::Unknown,
        }
    }

    /// Records `key` as the trusted key for `host:port`, replacing any
    /// previous key of the same algorithm in the app's file.
    pub fn trust(&self, host: &str, port: u16, key: &PublicKey) -> Result<()> {
        self.forget_algorithm(host, port, key)?;
        if let Some(dir) = self.app_file.parent() {
            fs::create_dir_all(dir)?;
        }
        keys::known_hosts::learn_known_hosts_path(host, port, key, &self.app_file)
            .with_context(|| format!("writing {}", self.app_file.display()))?;
        Ok(())
    }

    fn forget_algorithm(&self, host: &str, port: u16, key: &PublicKey) -> Result<()> {
        let Ok(entries) = keys::known_hosts::known_host_keys_path(host, port, &self.app_file) else {
            return Ok(());
        };
        let stale: Vec<usize> = entries
            .into_iter()
            .filter(|(_, k)| k.algorithm() == key.algorithm())
            .map(|(line, _)| line)
            .collect();
        if stale.is_empty() {
            return Ok(());
        }
        let text = fs::read_to_string(&self.app_file)?;
        let kept: String = text
            .lines()
            .enumerate()
            .filter(|(i, _)| !stale.contains(&(i + 1)))
            .map(|(_, l)| format!("{l}\n"))
            .collect();
        let mut f = fs::File::create(&self.app_file)?;
        f.write_all(kept.as_bytes())?;
        Ok(())
    }
}

fn check_file(path: &Path, host: &str, port: u16, key: &PublicKey) -> HostKeyStatus {
    if !path.exists() {
        return HostKeyStatus::Unknown;
    }
    match keys::known_hosts::check_known_hosts_path(host, port, key, path) {
        Ok(true) => HostKeyStatus::Trusted,
        Ok(false) => HostKeyStatus::Unknown,
        Err(keys::Error::KeyChanged { .. }) => HostKeyStatus::Changed,
        Err(e) => {
            tracing::warn!("could not read {}: {e}", path.display());
            HostKeyStatus::Unknown
        }
    }
}

pub fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY_A: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const KEY_B: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIA6rWI3G1sz07DnfFlrouTcysQlj2P+jpNSOEWD9OJ3X";

    #[test]
    fn trust_then_detect_change() {
        let dir = tempfile::tempdir().unwrap();
        let kh = KnownHosts::with_user_file(dir.path().join("known_hosts"), None);
        let a = keys::parse_public_key_base64(KEY_A).unwrap();
        let b = keys::parse_public_key_base64(KEY_B).unwrap();

        assert_eq!(kh.check("srv", 22, &a), HostKeyStatus::Unknown);
        kh.trust("srv", 22, &a).unwrap();
        assert_eq!(kh.check("srv", 22, &a), HostKeyStatus::Trusted);
        assert_eq!(kh.check("srv", 2222, &a), HostKeyStatus::Unknown);
        assert_eq!(kh.check("srv", 22, &b), HostKeyStatus::Changed);

        kh.trust("srv", 22, &b).unwrap();
        assert_eq!(kh.check("srv", 22, &b), HostKeyStatus::Trusted);
        assert_eq!(kh.check("srv", 22, &a), HostKeyStatus::Changed);
    }

    #[test]
    fn user_file_is_consulted_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let user = dir.path().join("user_known_hosts");
        fs::write(&user, format!("srv ssh-ed25519 {KEY_A}\n")).unwrap();
        let kh = KnownHosts::with_user_file(dir.path().join("app_known_hosts"), Some(user));
        let a = keys::parse_public_key_base64(KEY_A).unwrap();
        assert_eq!(kh.check("srv", 22, &a), HostKeyStatus::Trusted);
        assert!(!dir.path().join("app_known_hosts").exists());
    }
}
