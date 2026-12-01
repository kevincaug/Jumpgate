//! Trust-on-first-use store for RDP server certificates. Most RDP servers use
//! self-signed certificates, so (like mstsc) the user confirms a certificate
//! once and is warned if it changes.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::Result;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertPrompt {
    pub host: String,
    pub port: u16,
    /// SHA-256 of the DER certificate, as colon-separated hex.
    pub fingerprint: String,
    pub subject: String,
    pub issuer: String,
    pub not_after: String,
    /// A different certificate was trusted before for this server.
    pub changed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CertStatus {
    Trusted,
    Unknown,
    Changed,
}

pub struct CertStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl CertStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into(), lock: Mutex::new(()) }
    }

    fn load(&self) -> BTreeMap<String, String> {
        std::fs::read(&self.path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn check(&self, host: &str, port: u16, fingerprint: &str) -> CertStatus {
        let _g = self.lock.lock().unwrap();
        match self.load().get(&key(host, port)) {
            Some(f) if f == fingerprint => CertStatus::Trusted,
            Some(_) => CertStatus::Changed,
            None => CertStatus::Unknown,
        }
    }

    pub fn trust(&self, host: &str, port: u16, fingerprint: &str) -> Result<()> {
        let _g = self.lock.lock().unwrap();
        let mut all = self.load();
        all.insert(key(host, port), fingerprint.to_string());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(&self.path, serde_json::to_vec_pretty(&all)?)?;
        Ok(())
    }
}

fn key(host: &str, port: u16) -> String {
    format!("{}:{port}", host.to_lowercase())
}

pub fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der).iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprints_stay_the_same_so_saved_certificates_still_match() {
        // SHA-256 of "abc", as saved in rdp_certificates.json.
        assert_eq!(
            fingerprint(b"abc"),
            "BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD"
        );
    }

    #[test]
    fn trust_on_first_use() {
        let dir = std::env::temp_dir().join(format!("jumpgate-rdp-cert-{}", std::process::id()));
        let store = CertStore::new(dir.join("certs.json"));
        let a = fingerprint(b"cert a");
        let b = fingerprint(b"cert b");
        assert_eq!(store.check("Win", 3389, &a), CertStatus::Unknown);
        store.trust("Win", 3389, &a).unwrap();
        assert_eq!(store.check("win", 3389, &a), CertStatus::Trusted);
        assert_eq!(store.check("win", 3389, &b), CertStatus::Changed);
        assert_eq!(store.check("win", 3390, &a), CertStatus::Unknown);
        let _ = std::fs::remove_dir_all(dir);
    }
}
