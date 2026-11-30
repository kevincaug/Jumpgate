//! Importers for other connection managers' files. Each produces an
//! [`Imported`] set that is merged into the document under a new folder.

use std::collections::HashMap;
use std::path::Path;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::model::*;
use crate::vault::Secret;

pub mod csv;
pub mod mremoteng;
pub mod rdp_file;
pub mod royalts;
pub mod ssh_config;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ImportKind {
    RoyalTs,
    MRemoteNg,
    RdpFiles,
    SshConfig,
    Csv,
    /// A Jumpgate export file.
    Jumpgate,
}

impl ImportKind {
    pub fn label(self) -> &'static str {
        match self {
            ImportKind::RoyalTs => "Royal TS",
            ImportKind::MRemoteNg => "mRemoteNG",
            ImportKind::RdpFiles => ".rdp files",
            ImportKind::SshConfig => "SSH config",
            ImportKind::Csv => "CSV",
            ImportKind::Jumpgate => "Jumpgate export",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ImportError {
    /// The file is protected by a master password that was not given or is wrong.
    #[error("this file is protected by a master password")]
    PasswordRequired,
}

/// Parses `paths` with the importer for `kind`.
pub fn import(kind: ImportKind, paths: &[impl AsRef<Path>], password: Option<&str>) -> Result<Imported> {
    let mut out = Imported::default();
    for p in paths {
        let p = p.as_ref();
        match kind {
            ImportKind::RoyalTs => royalts::import(p, &mut out)?,
            ImportKind::MRemoteNg => mremoteng::import(p, password, &mut out)?,
            ImportKind::RdpFiles => rdp_file::import(p, &mut out)?,
            ImportKind::SshConfig => ssh_config::import(p, &mut out)?,
            ImportKind::Csv => csv::import(p, &mut out)?,
            ImportKind::Jumpgate => crate::export::import(p, password, &mut out)?,
        }
    }
    Ok(out)
}

/// Connections, folders and credentials found by an importer. Ids are new.
#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub folders: Vec<Folder>,
    pub connections: Vec<Connection>,
    pub credentials: Vec<Credential>,
    /// Passwords and keys found in the source, by credential id.
    #[serde(skip)]
    pub secrets: HashMap<Uuid, Secret>,
    /// Passwords in the source that need its master password to open.
    pub locked_passwords: usize,
    /// Saved terminal commands (from a Jumpgate export of everything).
    pub snippets: Vec<Snippet>,
    /// Things that could not be imported, for the user to review.
    pub warnings: Vec<String>,
    /// A name for the import folder taken from the source (e.g. the Royal TS document name).
    pub suggested_name: Option<String>,
    #[serde(skip)]
    folder_paths: HashMap<(Option<Uuid>, String), Uuid>,
    #[serde(skip)]
    login_keys: HashMap<(String, String, String), Uuid>,
}

impl Imported {
    pub fn add_folder(&mut self, name: &str, parent: Option<Uuid>) -> Uuid {
        let name = name.trim();
        let key = (parent, name.to_lowercase());
        if let Some(id) = self.folder_paths.get(&key) {
            return *id;
        }
        let id = Uuid::new_v4();
        self.folders.push(Folder { id, name: name.to_string(), parent_id: parent, sort: 0, color: None });
        self.folder_paths.insert(key, id);
        id
    }

    /// Creates (or reuses) nested folders for a path like `Prod/Web` or `Prod\Web`.
    pub fn folder_path(&mut self, path: &str, parent: Option<Uuid>) -> Option<Uuid> {
        let mut cur = parent;
        for part in path.split(['/', '\\']).map(str::trim).filter(|p| !p.is_empty()) {
            cur = Some(self.add_folder(part, cur));
        }
        cur
    }

    /// Returns a credential for this login, sharing one per distinct
    /// (user, domain, password) so changing it later updates all users.
    pub fn password_credential(&mut self, username: &str, domain: Option<&str>, password: &str) -> Uuid {
        let domain = domain.unwrap_or("").trim().to_string();
        let key = (username.to_lowercase(), domain.to_lowercase(), password.to_string());
        if let Some(id) = self.login_keys.get(&key) {
            return *id;
        }
        let id = Uuid::new_v4();
        let full_user = if domain.is_empty() { username.to_string() } else { format!("{domain}\\{username}") };
        let n = self.credentials.iter().filter(|c| c.username == full_user).count();
        self.credentials.push(Credential {
            id,
            name: if n == 0 { full_user.clone() } else { format!("{full_user} ({})", n + 1) },
            username: full_user,
            kind: CredentialKind::Password,
            key_path: None,
            notes: "Imported".into(),
        });
        self.secrets.insert(id, Secret::with_password(password));
        self.login_keys.insert(key, id);
        id
    }

    /// A credential known by name in the source whose password could not be
    /// imported; the user is asked for it when connecting.
    pub fn user_credential(&mut self, name: &str, username: &str) -> Uuid {
        let key = (name.to_lowercase(), username.to_lowercase(), "named".to_string());
        if let Some(id) = self.login_keys.get(&key) {
            return *id;
        }
        let id = Uuid::new_v4();
        self.credentials.push(Credential {
            id,
            name: if name.trim().is_empty() { username.to_string() } else { name.trim().to_string() },
            username: username.to_string(),
            kind: CredentialKind::Password,
            key_path: None,
            notes: "Imported without its password".into(),
        });
        self.login_keys.insert(key, id);
        id
    }

    /// Returns a key-file credential, one per (user, key path).
    pub fn key_credential(&mut self, username: &str, key_path: &str) -> Uuid {
        let key = (username.to_lowercase(), String::new(), format!("key:{key_path}"));
        if let Some(id) = self.login_keys.get(&key) {
            return *id;
        }
        let id = Uuid::new_v4();
        let file = key_path.rsplit(['/', '\\']).next().unwrap_or(key_path);
        self.credentials.push(Credential {
            id,
            name: if username.is_empty() { file.to_string() } else { format!("{username} ({file})") },
            username: username.to_string(),
            kind: CredentialKind::PrivateKey,
            key_path: Some(key_path.to_string()),
            notes: "Imported".into(),
        });
        self.login_keys.insert(key, id);
        id
    }

    /// Adds everything under a new top-level folder named `root_name` and
    /// returns the secrets to store in the vault.
    pub fn merge_into(self, doc: &mut Document, root_name: &str) -> HashMap<Uuid, Secret> {
        let root = Uuid::new_v4();
        doc.folders.push(Folder { id: root, name: root_name.to_string(), parent_id: None, sort: 0, color: None });
        for mut f in self.folders {
            f.parent_id = Some(f.parent_id.unwrap_or(root));
            doc.folders.push(f);
        }
        for mut c in self.connections {
            c.parent_id = Some(c.parent_id.unwrap_or(root));
            doc.connections.push(c);
        }
        doc.credentials.extend(self.credentials);
        doc.snippets.extend(self.snippets);
        self.secrets
    }
}

/// Splits `host:port` (also `[v6]:port`); a bare host keeps `None`.
pub(crate) fn split_host_port(s: &str) -> (String, Option<u16>) {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((h, tail)) = rest.split_once(']') {
            return (h.to_string(), tail.strip_prefix(':').and_then(|p| p.parse().ok()));
        }
    }
    match s.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => match p.parse() {
            Ok(port) => (h.to_string(), Some(port)),
            Err(_) => (s.to_string(), None),
        },
        _ => (s.to_string(), None),
    }
}

/// A port equal to the protocol default is stored as "default".
pub(crate) fn port_unless_default(protocol: Protocol, port: Option<u16>) -> Option<u16> {
    port.filter(|p| *p != 0 && *p != protocol.default_port())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_port_forms() {
        assert_eq!(split_host_port("srv:2222"), ("srv".into(), Some(2222)));
        assert_eq!(split_host_port("srv"), ("srv".into(), None));
        assert_eq!(split_host_port("[fe80::1]:3390"), ("fe80::1".into(), Some(3390)));
        assert_eq!(split_host_port("fe80::1"), ("fe80::1".into(), None));
    }

    #[test]
    fn shared_credentials_and_merge() {
        let mut imp = Imported::default();
        let a = imp.password_credential("admin", Some("CORP"), "pw1");
        let b = imp.password_credential("ADMIN", Some("corp"), "pw1");
        let c = imp.password_credential("admin", Some("CORP"), "pw2");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(imp.credentials[1].name, "CORP\\admin (2)");
        let f = imp.folder_path("Prod/Web", None).unwrap();
        assert_eq!(imp.folder_path("prod\\web", None), Some(f));
        imp.connections.push(Connection::new(Protocol::Ssh, "x", "h"));

        let mut doc = Document::default();
        let secrets = imp.merge_into(&mut doc, "Imported");
        assert_eq!(secrets.len(), 2);
        let root = doc.folders.iter().find(|f| f.name == "Imported").unwrap().id;
        assert_eq!(doc.connections[0].parent_id, Some(root));
        assert_eq!(doc.folders.iter().find(|f| f.name == "Prod").unwrap().parent_id, Some(root));
    }
}
