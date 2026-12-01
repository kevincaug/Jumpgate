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

const FORMAT: &str = "jumpgate-vault";
const KEYRING_SERVICE: &str = "Jumpgate";
/// What the app saved before it was renamed Jumpgate; still read, never written.
const OLD_FORMAT: &str = "connectaggregator-vault";
const OLD_KEYRING_SERVICE: &str = "ConnectAggregator";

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
                let _ = keychain_entry(KEYRING_SERVICE, id)?.delete_credential();
                Ok(None)
            }
        }
    }

    fn open_with_key(path: PathBuf, file: VaultFile, key: Zeroizing<[u8; 32]>) -> Result<Self> {
        let secrets = decrypt_secrets(&key, &file.nonce, &file.data)?;
        Ok(Self { path, id: file.id, kdf: file.kdf, key, secrets })
    }

    pub fn save(&self) -> Result<()> {
        let (nonce, data) = encrypt_secrets(&self.key, &self.secrets)?;
        let file = VaultFile { format: FORMAT.into(), version: 1, id: self.id, kdf: self.kdf.clone(), nonce, data };
        write_atomic(&self.path, &serde_json::to_vec_pretty(&file)?, true)
    }

    /// The secrets of `ids` (those that have any) encrypted with this vault's
    /// key, for an export file: the master password opens them again, the one
    /// the vault has now, even after it is changed. `None` when none of them
    /// has a secret.
    pub fn seal(&self, ids: &[Uuid]) -> Result<Option<SealedSecrets>> {
        let chosen: HashMap<Uuid, Secret> =
            ids.iter().filter_map(|id| self.secrets.get(id).map(|s| (*id, s.clone()))).collect();
        if chosen.is_empty() {
            return Ok(None);
        }
        let (nonce, data) = encrypt_secrets(&self.key, &chosen)?;
        Ok(Some(SealedSecrets { kdf: self.kdf.clone(), count: chosen.len(), nonce, data }))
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
        keychain_entry(KEYRING_SERVICE, self.id)?
            .set_secret(self.key.as_ref())
            .map_err(|e| anyhow!("could not save to the system keychain: {e}"))
    }

    pub fn forget_keychain(&self) -> Result<()> {
        forget_key(&keychain_entry(KEYRING_SERVICE, self.id)?, &keychain_entry(OLD_KEYRING_SERVICE, self.id)?)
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

/// Secrets sealed with a vault's key ([`Vault::seal`]); they open with the
/// master password the vault had when they were sealed.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SealedSecrets {
    kdf: KdfParams,
    /// How many credentials have secrets in here (shown before opening).
    count: usize,
    nonce: String,
    data: String,
}

impl SealedSecrets {
    pub fn count(&self) -> usize {
        self.count
    }

    /// The secrets by credential id; fails on a wrong password.
    pub fn open(&self, password: &str) -> Result<HashMap<Uuid, Secret>> {
        let key = self.kdf.derive(password)?;
        decrypt_secrets(&key, &self.nonce, &self.data).map_err(|_| anyhow!("wrong master password"))
    }
}

fn encrypt_secrets(key: &[u8; 32], secrets: &HashMap<Uuid, Secret>) -> Result<(String, String)> {
    let plain = Zeroizing::new(serde_json::to_vec(secrets)?);
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let data = cipher.encrypt(&nonce, plain.as_ref()).map_err(|_| anyhow!("encryption failed"))?;
    Ok((B64.encode(nonce), B64.encode(data)))
}

fn decrypt_secrets(key: &[u8; 32], nonce: &str, data: &str) -> Result<HashMap<Uuid, Secret>> {
    let nonce_bytes = B64.decode(nonce).context("corrupt vault nonce")?;
    if nonce_bytes.len() != 24 {
        bail!("corrupt vault nonce");
    }
    let data = B64.decode(data).context("corrupt vault data")?;
    let cipher = XChaCha20Poly1305::new(key.into());
    let plain = Zeroizing::new(
        cipher.decrypt(XNonce::from_slice(&nonce_bytes), data.as_ref()).map_err(|_| anyhow!("decryption failed"))?,
    );
    serde_json::from_slice(&plain).context("corrupt vault contents")
}

fn read_file(path: &Path) -> Result<VaultFile> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    let file: VaultFile = serde_json::from_slice(&bytes).context("not a vault file")?;
    if file.format != FORMAT && file.format != OLD_FORMAT {
        bail!("not a Jumpgate vault");
    }
    if file.version != 1 {
        bail!("vault version {} is newer than this app supports", file.version);
    }
    Ok(file)
}

fn keychain_entry(service: &str, id: Uuid) -> Result<keyring::Entry> {
    keyring::Entry::new(service, &format!("vault-key-{id}")).map_err(|e| anyhow!("system keychain unavailable: {e}"))
}

fn keychain_get(id: Uuid) -> Result<Option<Zeroizing<[u8; 32]>>> {
    read_key(&keychain_entry(KEYRING_SERVICE, id)?, &keychain_entry(OLD_KEYRING_SERVICE, id)?)
}

/// One entry in the system keychain.
trait KeySlot {
    fn get(&self) -> keyring::Result<Vec<u8>>;
    fn set(&self, secret: &[u8]) -> keyring::Result<()>;
    fn delete(&self) -> keyring::Result<()>;
}

impl KeySlot for keyring::Entry {
    fn get(&self) -> keyring::Result<Vec<u8>> {
        self.get_secret()
    }
    fn set(&self, secret: &[u8]) -> keyring::Result<()> {
        self.set_secret(secret)
    }
    fn delete(&self) -> keyring::Result<()> {
        self.delete_credential()
    }
}

/// The remembered key from `current`, or else from `old` (the entry saved
/// before the app was renamed), which then moves to `current`.
fn read_key<S: KeySlot>(current: &S, old: &S) -> Result<Option<Zeroizing<[u8; 32]>>> {
    if let Some(key) = key_in(current)? {
        return Ok(Some(key));
    }
    let Some(key) = key_in(old)? else { return Ok(None) };
    current.set(key.as_ref()).map_err(|e| anyhow!("could not save to the system keychain: {e}"))?;
    let _ = old.delete();
    Ok(Some(key))
}

fn key_in(slot: &impl KeySlot) -> Result<Option<Zeroizing<[u8; 32]>>> {
    match slot.get() {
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

fn forget_key<S: KeySlot>(current: &S, old: &S) -> Result<()> {
    for slot in [current, old] {
        match slot.delete() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => return Err(anyhow!("could not remove from the system keychain: {e}")),
        }
    }
    Ok(())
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
    fn opens_a_vault_saved_by_connectaggregator_and_saves_it_as_jumpgate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.json");
        let id = Uuid::new_v4();
        Vault::create(&path, "pw").unwrap().set(id, Secret::with_password("x")).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, raw.replace("\"jumpgate-vault\"", "\"connectaggregator-vault\"")).unwrap();

        let mut v = Vault::unlock(&path, "pw").unwrap();
        assert!(v.contains(id));
        v.set(id, Secret::with_password("y")).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("\"jumpgate-vault\""));
    }

    #[test]
    fn refuses_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.json");
        Vault::create(&path, "pw").unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, raw.replace("\"jumpgate-vault\"", "\"other-vault\"")).unwrap();
        let err = Vault::unlock(&path, "pw").err().expect("another format is refused");
        assert!(err.to_string().contains("not a Jumpgate vault"), "{err}");
    }

    #[test]
    fn sealed_secrets_open_with_the_master_password_and_hold_only_what_was_asked() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = Vault::create(dir.path().join("v.json"), "pw").unwrap();
        let (a, b, none) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        v.set(a, Secret::with_password("first-secret-password")).unwrap();
        v.set(b, Secret::with_password("second-secret-password")).unwrap();

        let sealed = v.seal(&[a, none]).unwrap().expect("a has a secret");
        assert_eq!(sealed.count(), 1);
        let json = serde_json::to_string(&sealed).unwrap();
        assert!(!json.contains("secret-password"), "sealed secrets are encrypted: {json}");

        let opened = serde_json::from_str::<SealedSecrets>(&json).unwrap().open("pw").unwrap();
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[&a].password.as_deref(), Some("first-secret-password"));
        assert!(sealed.open("wrong").is_err());
    }

    #[test]
    fn sealing_credentials_without_secrets_gives_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path().join("v.json"), "pw").unwrap();
        assert!(v.seal(&[Uuid::new_v4()]).unwrap().is_none());
    }

    #[test]
    fn sealed_secrets_keep_the_master_password_they_were_sealed_with() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = Vault::create(dir.path().join("v.json"), "old").unwrap();
        let a = Uuid::new_v4();
        v.set(a, Secret::with_password("pa")).unwrap();
        let sealed = v.seal(&[a]).unwrap().unwrap();
        v.change_password("new").unwrap();
        assert!(sealed.open("new").is_err());
        assert_eq!(sealed.open("old").unwrap()[&a].password.as_deref(), Some("pa"));
    }

    /// A keychain entry in memory.
    #[derive(Default)]
    struct FakeSlot(std::cell::RefCell<Option<Vec<u8>>>);

    impl FakeSlot {
        fn holding(key: [u8; 32]) -> Self {
            Self(std::cell::RefCell::new(Some(key.to_vec())))
        }
        fn key(&self) -> Option<Vec<u8>> {
            self.0.borrow().clone()
        }
    }

    impl KeySlot for FakeSlot {
        fn get(&self) -> keyring::Result<Vec<u8>> {
            self.0.borrow().clone().ok_or(keyring::Error::NoEntry)
        }
        fn set(&self, secret: &[u8]) -> keyring::Result<()> {
            *self.0.borrow_mut() = Some(secret.to_vec());
            Ok(())
        }
        fn delete(&self) -> keyring::Result<()> {
            self.0.borrow_mut().take().map(drop).ok_or(keyring::Error::NoEntry)
        }
    }

    #[test]
    fn a_key_remembered_by_connectaggregator_moves_to_the_jumpgate_entry() {
        let (current, old) = (FakeSlot::default(), FakeSlot::holding([7; 32]));
        assert_eq!(*read_key(&current, &old).unwrap().unwrap(), [7; 32]);
        assert_eq!(current.key(), Some(vec![7; 32]));
        assert_eq!(old.key(), None);
    }

    #[test]
    fn the_jumpgate_entry_comes_first() {
        let (current, old) = (FakeSlot::holding([1; 32]), FakeSlot::holding([2; 32]));
        assert_eq!(*read_key(&current, &old).unwrap().unwrap(), [1; 32]);
        assert_eq!(old.key(), Some(vec![2; 32]));
    }

    #[test]
    fn no_key_under_either_name() {
        assert!(read_key(&FakeSlot::default(), &FakeSlot::default()).unwrap().is_none());
        // Not a key (wrong length): ignored, and left where it is.
        let old = FakeSlot(std::cell::RefCell::new(Some(vec![1; 5])));
        let current = FakeSlot::default();
        assert!(read_key(&current, &old).unwrap().is_none());
        assert_eq!(current.key(), None);
    }

    #[test]
    fn forgetting_removes_the_key_under_both_names() {
        let (current, old) = (FakeSlot::holding([1; 32]), FakeSlot::holding([2; 32]));
        forget_key(&current, &old).unwrap();
        assert_eq!((current.key(), old.key()), (None, None));
        forget_key(&current, &old).unwrap();
    }

    #[test]
    fn opens_a_vault_made_by_an_earlier_version() {
        // Saved by Jumpgate with argon2 0.5: the master password must keep
        // deriving the same key whatever the library version.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.json");
        std::fs::write(&path, include_str!("testdata/vault-argon2-0.5.json")).unwrap();
        let v = Vault::unlock(&path, "fixture master password").unwrap();
        let id = Uuid::parse_str("6f1c2a3b-0000-4000-8000-000000000001").unwrap();
        assert_eq!(v.get(id).unwrap().password.as_deref(), Some("fixture secret"));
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
