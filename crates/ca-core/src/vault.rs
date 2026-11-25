//! Encrypted storage for secrets (passwords, private keys, passphrases).
//!
//! The vault is a small JSON file whose payload is encrypted with
//! XChaCha20-Poly1305. The 256-bit key is derived from the master password
//! with Argon2id. Optionally the derived key is also kept in the operating
//! system's keychain (macOS Keychain, Windows Credential Manager, Secret
//! Service on Linux) so the vault opens without asking for the password.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::store::write_atomic;

const FORMAT: &str = "connectaggregator-vault";
const KEYRING_SERVICE: &str = "ConnectAggregator";

/// The secret half of a [`crate::Credential`].
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct Secret {
    #[serde(default)]
    pub password: Option<String>,
    /// PEM/OpenSSH/PuTTY private key text.
    #[serde(default)]
    pub private_key: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
}

impl Secret {
    pub fn with_password(password: impl Into<String>) -> Self {
        Self { password: Some(password.into()), private_key: None, passphrase: None }
    }

    pub fn is_empty(&self) -> bool {
        self.password.as_deref().is_none_or(str::is_empty)
            && self.private_key.as_deref().is_none_or(str::is_empty)
            && self.passphrase.as_deref().is_none_or(str::is_empty)
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Secret")
            .field("password", &self.password.as_ref().map(|_| "***"))
            .field("private_key", &self.private_key.as_ref().map(|_| "***"))
            .field("passphrase", &self.passphrase.as_ref().map(|_| "***"))
            .finish()
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct KdfParams {
    algorithm: String,
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
    salt: String,
}

impl KdfParams {
    fn new_random() -> Self {
        let mut salt = [0u8; 16];
        use chacha20poly1305::aead::rand_core::RngCore;
        OsRng.fill_bytes(&mut salt);
        Self {
            algorithm: "argon2id".into(),
            memory_kib: 64 * 1024,
            iterations: 3,
            parallelism: 1,
            salt: B64.encode(salt),
        }
    }

    fn derive(&self, password: &str) -> Result<Zeroizing<[u8; 32]>> {
        if self.algorithm != "argon2id" {
            bail!("unsupported key derivation {}", self.algorithm);
        }
        let salt = B64.decode(&self.salt).context("corrupt vault salt")?;
        let params = Params::new(self.memory_kib, self.iterations, self.parallelism, Some(32))
            .map_err(|e| anyhow!("bad vault parameters: {e}"))?;
        let mut key = Zeroizing::new([0u8; 32]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into(password.as_bytes(), &salt, key.as_mut())
            .map_err(|e| anyhow!("key derivation failed: {e}"))?;
        Ok(key)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct VaultFile {
    format: String,
    version: u32,
    id: Uuid,
    kdf: KdfParams,
    nonce: String,
    data: String,
}

/// An unlocked vault. Dropping it wipes the key and secrets from memory.
pub struct Vault {
    path: PathBuf,
    id: Uuid,
    kdf: KdfParams,
    key: Zeroizing<[u8; 32]>,
    secrets: HashMap<Uuid, Secret>,
}

impl Vault {
    pub fn exists(path: &Path) -> bool {
        path.exists()
    }

    /// Creates a new empty vault protected by `password` and writes it to disk.
    pub fn create(path: impl Into<PathBuf>, password: &str) -> Result<Self> {
        if password.is_empty() {
            bail!("the master password must not be empty");
        }
        let kdf = KdfParams::new_random();
        let key = kdf.derive(password)?;
        let vault = Self { path: path.into(), id: Uuid::new_v4(), kdf, key, secrets: HashMap::new() };
        vault.save()?;
        Ok(vault)
    }

    pub fn unlock(path: impl Into<PathBuf>, password: &str) -> Result<Self> {
        let path = path.into();
        let file = read_file(&path)?;
        let key = file.kdf.derive(password)?;
        Self::open_with_key(path, file, key).map_err(|_| anyhow!("wrong master password"))
    }

    /// Opens the vault with the key remembered in the OS keychain, if any.
    pub fn unlock_from_keychain(path: impl Into<PathBuf>) -> Result<Option<Self>> {
        let path = path.into();
        let file = read_file(&path)?;
        let id = file.id;
        let Some(key) = keychain_get(id)? else { return Ok(None) };
        match Self::open_with_key(path, file, key) {
            Ok(v) => Ok(Some(v)),
            // A stale key (e.g. the password was changed on another machine): forget it.
            Err(_) => {
                let _ = keychain_entry(id)?.delete_credential();
                Ok(None)
            }
        }
    }

    fn open_with_key(path: PathBuf, file: VaultFile, key: Zeroizing<[u8; 32]>) -> Result<Self> {
        let nonce_bytes = B64.decode(&file.nonce).context("corrupt vault nonce")?;
        if nonce_bytes.len() != 24 {
            bail!("corrupt vault nonce");
        }
        let data = B64.decode(&file.data).context("corrupt vault data")?;
        let cipher = XChaCha20Poly1305::new(key.as_ref().into());
        let plain = Zeroizing::new(
            cipher
                .decrypt(XNonce::from_slice(&nonce_bytes), data.as_ref())
                .map_err(|_| anyhow!("decryption failed"))?,
        );
        let secrets: HashMap<Uuid, Secret> = serde_json::from_slice(&plain).context("corrupt vault contents")?;
        Ok(Self { path, id: file.id, kdf: file.kdf, key, secrets })
    }

    pub fn save(&self) -> Result<()> {
        let plain = Zeroizing::new(serde_json::to_vec(&self.secrets)?);
        let cipher = XChaCha20Poly1305::new(self.key.as_ref().into());
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let data = cipher.encrypt(&nonce, plain.as_ref()).map_err(|_| anyhow!("encryption failed"))?;
        let file = VaultFile {
            format: FORMAT.into(),
            version: 1,
            id: self.id,
            kdf: self.kdf.clone(),
            nonce: B64.encode(nonce),
            data: B64.encode(data),
        };
        write_atomic(&self.path, &serde_json::to_vec_pretty(&file)?, true)
    }

    /// Re-encrypts the vault under a new master password.
    pub fn change_password(&mut self, new_password: &str) -> Result<()> {
        if new_password.is_empty() {
            bail!("the master password must not be empty");
        }
        let had_keychain = keychain_get(self.id).ok().flatten().is_some();
        self.kdf = KdfParams::new_random();
        self.key = self.kdf.derive(new_password)?;
        self.save()?;
        if had_keychain {
            self.remember_in_keychain()?;
        }
        Ok(())
    }

    pub fn remember_in_keychain(&self) -> Result<()> {
        keychain_entry(self.id)?
            .set_secret(self.key.as_ref())
            .map_err(|e| anyhow!("could not save to the system keychain: {e}"))
    }

    pub fn forget_keychain(&self) -> Result<()> {
        match keychain_entry(self.id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(anyhow!("could not remove from the system keychain: {e}")),
        }
    }

    pub fn is_remembered(&self) -> bool {
        keychain_get(self.id).ok().flatten().is_some()
    }

    pub fn get(&self, id: Uuid) -> Option<&Secret> {
        self.secrets.get(&id)
    }

    pub fn contains(&self, id: Uuid) -> bool {
        self.secrets.contains_key(&id)
    }

    /// Stores (or with an all-empty secret, removes) a secret and saves.
    pub fn set(&mut self, id: Uuid, secret: Secret) -> Result<()> {
        if secret.is_empty() {
            self.secrets.remove(&id);
        } else {
            self.secrets.insert(id, secret);
        }
        self.save()
    }

    pub fn remove(&mut self, id: Uuid) -> Result<()> {
        if self.secrets.remove(&id).is_some() {
            self.save()?;
        }
        Ok(())
    }

    /// Drops secrets for credentials that no longer exist.
    pub fn retain(&mut self, keep: impl Fn(&Uuid) -> bool) -> Result<()> {
        let before = self.secrets.len();
        self.secrets.retain(|k, _| keep(k));
        if self.secrets.len() != before {
            self.save()?;
        }
        Ok(())
    }
}

fn read_file(path: &Path) -> Result<VaultFile> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    let file: VaultFile = serde_json::from_slice(&bytes).context("not a vault file")?;
    if file.format != FORMAT {
        bail!("not a ConnectAggregator vault");
    }
    if file.version != 1 {
        bail!("vault version {} is newer than this app supports", file.version);
    }
    Ok(file)
}

fn keychain_entry(id: Uuid) -> Result<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("vault-key-{id}"))
        .map_err(|e| anyhow!("system keychain unavailable: {e}"))
}

fn keychain_get(id: Uuid) -> Result<Option<Zeroizing<[u8; 32]>>> {
    match keychain_entry(id)?.get_secret() {
        Ok(bytes) => {
            let bytes = Zeroizing::new(bytes);
            if bytes.len() != 32 {
                return Ok(None);
            }
            let mut key = Zeroizing::new([0u8; 32]);
            key.copy_from_slice(&bytes);
            Ok(Some(key))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(anyhow!("system keychain unavailable: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_unlock_and_change_password() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.json");
        let id = Uuid::new_v4();
        {
            let mut v = Vault::create(&path, "hunter2").unwrap();
            v.set(id, Secret::with_password("s3cret")).unwrap();
        }
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("s3cret"), "secret must not be stored in clear text");

        assert!(Vault::unlock(&path, "wrong").is_err());
        let mut v = Vault::unlock(&path, "hunter2").unwrap();
        assert_eq!(v.get(id).unwrap().password.as_deref(), Some("s3cret"));

        v.change_password("correct horse").unwrap();
        drop(v);
        assert!(Vault::unlock(&path, "hunter2").is_err());
        let v = Vault::unlock(&path, "correct horse").unwrap();
        assert!(v.contains(id));
    }

    #[test]
    fn empty_secret_removes_entry() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = Vault::create(dir.path().join("v.json"), "pw").unwrap();
        let id = Uuid::new_v4();
        v.set(id, Secret::with_password("x")).unwrap();
        v.set(id, Secret::default()).unwrap();
        assert!(!v.contains(id));
    }
}
