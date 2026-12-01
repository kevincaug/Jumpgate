//! Jumpgate's own export file: a folder (or everything) with the connections,
//! the credentials they use and, if asked, their secrets sealed with the
//! vault's key, so the master password opens them again on import.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::import::{ImportError, Imported};
use crate::vault::{SealedSecrets, Vault};
use crate::{Connection, Credential, Document, Folder, Snippet, Tunnel};

pub const FORMAT: &str = "jumpgate-export";
pub const VERSION: u32 = 1;
/// File name extension for export files.
pub const EXTENSION: &str = "jumpgate";

/// What to export.
#[derive(Clone, Copy, Debug)]
pub enum Scope {
    All,
    /// A folder with everything below it; the folder itself becomes the top.
    Folder(Uuid),
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExportFile {
    pub format: String,
    pub version: u32,
    /// The exported folder's name ("Jumpgate" for everything); the import
    /// folder is named after it.
    pub name: String,
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub connections: Vec<Connection>,
    #[serde(default)]
    pub credentials: Vec<Credential>,
    #[serde(default)]
    pub snippets: Vec<Snippet>,
    /// Passwords and keys, encrypted with the vault's key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secrets: Option<SealedSecrets>,
    /// Jump hosts from outside the exported folder, by name.
    #[serde(skip)]
    from_elsewhere: Vec<String>,
}

impl ExportFile {
    /// Jump hosts that live outside the exported folder but came along
    /// because exported connections go through them.
    pub fn jump_hosts_from_elsewhere(&self) -> &[String] {
        &self.from_elsewhere
    }
}

/// The export of `scope`; with `vault`, the exported credentials' secrets
/// are sealed with its key.
pub fn build(doc: &Document, scope: Scope, vault: Option<&Vault>) -> Result<ExportFile> {
    let (name, folders, connections, credentials, snippets, from_elsewhere) = match scope {
        Scope::All => (
            "Jumpgate".to_string(),
            doc.folders.clone(),
            doc.connections.clone(),
            doc.credentials.clone(),
            doc.snippets.clone(),
            Vec::new(),
        ),
        Scope::Folder(root) => {
            let top = doc.folders.iter().find(|f| f.id == root).ok_or_else(|| anyhow!("that folder no longer exists"))?;
            // The folder and everything below it.
            let mut inside: HashSet<Uuid> = HashSet::from([root]);
            loop {
                let before = inside.len();
                for f in &doc.folders {
                    if f.parent_id.is_some_and(|p| inside.contains(&p)) {
                        inside.insert(f.id);
                    }
                }
                if inside.len() == before {
                    break;
                }
            }
            let to_top = |parent: Option<Uuid>| parent.filter(|p| *p != root);
            let folders: Vec<Folder> = doc
                .folders
                .iter()
                .filter(|f| f.id != root && inside.contains(&f.id))
                .map(|f| Folder { parent_id: to_top(f.parent_id), ..f.clone() })
                .collect();
            let mut connections: Vec<Connection> = doc
                .connections
                .iter()
                .filter(|c| c.parent_id.is_some_and(|p| inside.contains(&p)))
                .map(|c| Connection { parent_id: to_top(c.parent_id), ..c.clone() })
                .collect();
            // Jump hosts the exported connections go through, wherever they are.
            let mut have: HashSet<Uuid> = connections.iter().map(|c| c.id).collect();
            let mut from_elsewhere = Vec::new();
            let mut i = 0;
            while i < connections.len() {
                if let Some(hop) = connections[i].gateway_id.and_then(|g| doc.connection(g)) {
                    if have.insert(hop.id) {
                        from_elsewhere.push(hop.name.clone());
                        connections.push(Connection { parent_id: None, ..hop.clone() });
                    }
                }
                i += 1;
            }
            let used: HashSet<Uuid> = connections.iter().filter_map(|c| c.credential_id).collect();
            let credentials = doc.credentials.iter().filter(|c| used.contains(&c.id)).cloned().collect();
            (top.name.clone(), folders, connections, credentials, Vec::new(), from_elsewhere)
        }
    };
    let secrets = match vault {
        Some(v) => v.seal(&credentials.iter().map(|c: &Credential| c.id).collect::<Vec<_>>())?,
        None => None,
    };
    Ok(ExportFile {
        format: FORMAT.into(),
        version: VERSION,
        name,
        folders,
        connections,
        credentials,
        snippets,
        secrets,
        from_elsewhere,
    })
}

/// Reads an export file into `out` with new ids, so it can sit next to what
/// it was exported from. With `password` (the master password at the time of
/// the export) the passwords come too; without it they are left out and
/// counted in `out.locked_passwords`. A wrong password is
/// [`ImportError::PasswordRequired`].
pub fn import(path: &Path, password: Option<&str>, out: &mut Imported) -> Result<()> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    #[derive(Deserialize)]
    struct Header {
        #[serde(default)]
        format: String,
        #[serde(default)]
        version: u32,
    }
    let header: Header = serde_json::from_slice(&bytes).ok().unwrap_or(Header { format: String::new(), version: 0 });
    if header.format != FORMAT {
        bail!("this is not a Jumpgate export file");
    }
    if header.version > VERSION {
        bail!("this export was made by a newer version of Jumpgate");
    }
    let file: ExportFile = serde_json::from_slice(&bytes).context("this Jumpgate export file is damaged")?;

    let secrets = match (&file.secrets, password) {
        (Some(sealed), Some(pw)) => sealed.open(pw).map_err(|_| ImportError::PasswordRequired)?,
        (Some(sealed), None) => {
            out.locked_passwords += sealed.count();
            HashMap::new()
        }
        (None, _) => HashMap::new(),
    };

    let fresh = |ids: Vec<Uuid>| -> HashMap<Uuid, Uuid> { ids.into_iter().map(|id| (id, Uuid::new_v4())).collect() };
    let folder_ids = fresh(file.folders.iter().map(|f| f.id).collect());
    let conn_ids = fresh(file.connections.iter().map(|c| c.id).collect());
    let cred_ids = fresh(file.credentials.iter().map(|c| c.id).collect());

    for f in file.folders {
        let parent_id = f.parent_id.and_then(|p| folder_ids.get(&p).copied());
        out.folders.push(Folder { id: folder_ids[&f.id], parent_id, ..f });
    }
    for mut c in file.connections {
        c.id = conn_ids[&c.id];
        c.parent_id = c.parent_id.and_then(|p| folder_ids.get(&p).copied());
        if let Some(old) = c.credential_id {
            c.credential_id = cred_ids.get(&old).copied();
            if c.credential_id.is_none() {
                out.warnings.push(format!("{}: its credential is not in the file, so it has no login", c.name));
            }
        }
        if let Some(old) = c.gateway_id {
            c.gateway_id = conn_ids.get(&old).copied();
            if c.gateway_id.is_none() {
                out.warnings.push(format!("{}: its jump host is not in the file, so it connects directly", c.name));
            }
        }
        for t in &mut c.ssh.tunnels {
            *t = Tunnel { id: Uuid::new_v4(), ..t.clone() };
        }
        out.connections.push(c);
    }
    for c in file.credentials {
        out.credentials.push(Credential { id: cred_ids[&c.id], ..c });
    }
    for s in file.snippets {
        out.snippets.push(Snippet { id: Uuid::new_v4(), ..s });
    }
    for (old, secret) in secrets {
        if let Some(new) = cred_ids.get(&old) {
            out.secrets.insert(*new, secret);
        }
    }
    out.suggested_name = Some(file.name);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{Secret, Vault};
    use crate::{Connection, Credential, CredentialKind, Document, Folder, Protocol, Snippet};
    use uuid::Uuid;

    fn folder(name: &str, parent: Option<Uuid>) -> Folder {
        Folder { id: Uuid::new_v4(), name: name.into(), parent_id: parent, sort: 0, color: None }
    }

    fn credential(name: &str) -> Credential {
        Credential {
            id: Uuid::new_v4(),
            name: name.into(),
            username: name.to_lowercase(),
            kind: CredentialKind::Password,
            key_path: None,
            notes: String::new(),
        }
    }

    fn connection(name: &str, parent: Option<Uuid>, cred: Option<Uuid>, gateway: Option<Uuid>) -> Connection {
        let mut c = Connection::new(Protocol::Ssh, name, format!("{name}.example.test"));
        c.parent_id = parent;
        c.credential_id = cred;
        c.gateway_id = gateway;
        c
    }

    /// Lab/ (web: Web) with Lab/DB/ (db: Db, via bastion); Other/ (bastion: Bastion, via edge); edge at the top.
    struct Sample {
        doc: Document,
        lab: Uuid,
        web: Credential,
        db: Credential,
        bastion: Credential,
    }

    fn sample() -> Sample {
        let lab = folder("Lab", None);
        let db_folder = folder("DB", Some(lab.id));
        let other = folder("Other", None);
        let (web, db, bastion) = (credential("Web"), credential("Db"), credential("Bastion"));
        let unused = credential("Unused");
        let edge = connection("edge", None, None, None);
        let bastion_conn = connection("bastion", Some(other.id), Some(bastion.id), Some(edge.id));
        let doc = Document {
            folders: vec![lab.clone(), db_folder.clone(), other.clone()],
            connections: vec![
                connection("web", Some(lab.id), Some(web.id), None),
                connection("db", Some(db_folder.id), Some(db.id), Some(bastion_conn.id)),
                bastion_conn,
                edge,
                connection("elsewhere", Some(other.id), None, None),
            ],
            credentials: vec![web.clone(), db.clone(), bastion.clone(), unused],
            snippets: vec![Snippet { id: Uuid::new_v4(), name: "uptime".into(), text: "uptime".into(), run: true }],
            ..Default::default()
        };
        Sample { doc, lab: lab.id, web, db, bastion }
    }

    fn names<T>(items: &[T], name: impl Fn(&T) -> &str) -> Vec<String> {
        let mut v: Vec<String> = items.iter().map(|i| name(i).to_string()).collect();
        v.sort();
        v
    }

    #[test]
    fn a_folder_comes_with_its_subfolders_connections_and_their_credentials() {
        let s = sample();
        let file = build(&s.doc, Scope::Folder(s.lab), None).unwrap();
        assert_eq!(file.name, "Lab");
        assert_eq!(names(&file.folders, |f| &f.name), ["DB"]);
        // The folder itself becomes the top of the export.
        assert_eq!(file.folders[0].parent_id, None);
        let web = file.connections.iter().find(|c| c.name == "web").unwrap();
        assert_eq!(web.parent_id, None);
        assert!(file.snippets.is_empty(), "snippets go with everything, not with a folder");
        assert!(file.secrets.is_none());
        assert!(!file.connections.iter().any(|c| c.name == "elsewhere"));
    }

    #[test]
    fn jump_hosts_from_other_folders_come_along_so_connections_keep_working() {
        let s = sample();
        let file = build(&s.doc, Scope::Folder(s.lab), None).unwrap();
        assert_eq!(names(&file.connections, |c| &c.name), ["bastion", "db", "edge", "web"]);
        for hop in ["bastion", "edge"] {
            assert_eq!(file.connections.iter().find(|c| c.name == hop).unwrap().parent_id, None, "{hop} at the top");
        }
        assert_eq!(file.jump_hosts_from_elsewhere(), ["bastion", "edge"]);
        assert_eq!(names(&file.credentials, |c| &c.name), ["Bastion", "Db", "Web"]);
    }

    #[test]
    fn everything_includes_every_folder_connection_credential_and_snippet() {
        let s = sample();
        let file = build(&s.doc, Scope::All, None).unwrap();
        assert_eq!(file.folders.len(), 3);
        assert_eq!(file.connections.len(), 5);
        assert_eq!(file.credentials.len(), 4);
        assert_eq!(file.snippets.len(), 1);
        assert!(file.jump_hosts_from_elsewhere().is_empty());
    }

    #[test]
    fn passwords_are_sealed_only_when_asked_and_only_for_exported_credentials() {
        let s = sample();
        let dir = tempfile::tempdir().unwrap();
        let mut vault = Vault::create(dir.path().join("v.json"), "master").unwrap();
        vault.set(s.web.id, Secret::with_password("web-pass")).unwrap();
        vault.set(s.db.id, Secret::with_password("db-pass")).unwrap();
        vault.set(Uuid::new_v4(), Secret::with_password("not-exported")).unwrap();

        let file = build(&s.doc, Scope::Folder(s.lab), Some(&vault)).unwrap();
        let opened = file.secrets.as_ref().unwrap().open("master").unwrap();
        assert_eq!(opened.len(), 2);
        assert_eq!(opened[&s.web.id].password.as_deref(), Some("web-pass"));
        assert!(!opened.contains_key(&s.bastion.id), "no secret saved for it");
    }

    #[test]
    fn an_unknown_folder_is_an_error() {
        assert!(build(&sample().doc, Scope::Folder(Uuid::new_v4()), None).is_err());
    }

    // ---------------------------------------------------------------- import

    use crate::import::{ImportError, Imported};
    use crate::{Tunnel, TunnelKind};

    /// The Lab export of the sample, with the web and db passwords, written to a file.
    fn exported(s: &Sample, dir: &std::path::Path) -> std::path::PathBuf {
        let mut vault = Vault::create(dir.join("v.json"), "master").unwrap();
        vault.set(s.web.id, Secret::with_password("web-pass")).unwrap();
        vault.set(s.db.id, Secret::with_password("db-pass")).unwrap();
        let file = build(&s.doc, Scope::Folder(s.lab), Some(&vault)).unwrap();
        let path = dir.join("lab.jumpgate");
        std::fs::write(&path, serde_json::to_vec_pretty(&file).unwrap()).unwrap();
        path
    }

    fn read(path: &std::path::Path, password: Option<&str>) -> Result<Imported> {
        let mut out = Imported::default();
        import(path, password, &mut out)?;
        Ok(out)
    }

    #[test]
    fn an_export_imports_with_new_ids_and_its_links_intact() {
        let mut s = sample();
        let web = s.doc.connections.iter_mut().find(|c| c.name == "web").unwrap();
        web.ssh.tunnels.push(Tunnel {
            id: Uuid::new_v4(),
            kind: TunnelKind::Local,
            bind_host: "127.0.0.1".into(),
            bind_port: 8080,
            dest_host: "localhost".into(),
            dest_port: 80,
            auto_start: false,
        });
        let dir = tempfile::tempdir().unwrap();
        let out = read(&exported(&s, dir.path()), Some("master")).unwrap();

        assert_eq!(out.suggested_name.as_deref(), Some("Lab"));
        assert_eq!(names(&out.connections, |c| &c.name), ["bastion", "db", "edge", "web"]);
        let old: HashSet<Uuid> = s
            .doc
            .folders
            .iter()
            .map(|f| f.id)
            .chain(s.doc.connections.iter().map(|c| c.id))
            .chain(s.doc.credentials.iter().map(|c| c.id))
            .chain(s.doc.connections.iter().flat_map(|c| c.ssh.tunnels.iter().map(|t| t.id)))
            .collect();
        let new = out
            .folders
            .iter()
            .map(|f| f.id)
            .chain(out.connections.iter().map(|c| c.id))
            .chain(out.credentials.iter().map(|c| c.id))
            .chain(out.connections.iter().flat_map(|c| c.ssh.tunnels.iter().map(|t| t.id)));
        for id in new {
            assert!(!old.contains(&id), "importing next to the original must not reuse its ids");
        }

        let by_name = |n: &str| out.connections.iter().find(|c| c.name == n).unwrap();
        let cred_name = |c: &Connection| out.credentials.iter().find(|k| Some(k.id) == c.credential_id).unwrap().name.clone();
        assert_eq!(cred_name(by_name("db")), "Db");
        assert_eq!(by_name("db").gateway_id, Some(by_name("bastion").id));
        assert_eq!(by_name("bastion").gateway_id, Some(by_name("edge").id));
        assert_eq!(by_name("db").parent_id, Some(out.folders.iter().find(|f| f.name == "DB").unwrap().id));
        assert_eq!(by_name("web").parent_id, None);
        assert_eq!(by_name("web").ssh.tunnels.len(), 1);

        assert_eq!(out.secrets.len(), 2);
        let db_cred = by_name("db").credential_id.unwrap();
        assert_eq!(out.secrets[&db_cred].password.as_deref(), Some("db-pass"));
        assert_eq!(out.locked_passwords, 0);
    }

    #[test]
    fn without_the_master_password_the_connections_come_without_their_passwords() {
        let s = sample();
        let dir = tempfile::tempdir().unwrap();
        let out = read(&exported(&s, dir.path()), None).unwrap();
        assert_eq!(out.connections.len(), 4);
        assert!(out.secrets.is_empty());
        assert_eq!(out.locked_passwords, 2);
    }

    #[test]
    fn a_wrong_master_password_is_asked_for_again() {
        let s = sample();
        let dir = tempfile::tempdir().unwrap();
        let err = read(&exported(&s, dir.path()), Some("nope")).expect_err("refused");
        assert!(matches!(err.downcast_ref::<ImportError>(), Some(ImportError::PasswordRequired)), "{err}");
    }

    #[test]
    fn snippets_come_along_with_everything() {
        let s = sample();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("all.jumpgate");
        std::fs::write(&path, serde_json::to_vec(&build(&s.doc, Scope::All, None).unwrap()).unwrap()).unwrap();
        let out = read(&path, None).unwrap();
        assert_eq!(out.snippets.len(), 1);
        assert_ne!(out.snippets[0].id, s.doc.snippets[0].id);
        assert_eq!(out.suggested_name.as_deref(), Some("Jumpgate"));
    }

    #[test]
    fn links_to_things_missing_from_the_file_are_dropped_with_a_warning() {
        let s = sample();
        let mut file = build(&s.doc, Scope::Folder(s.lab), None).unwrap();
        file.credentials.retain(|c| c.name != "Db");
        file.connections.retain(|c| c.name != "bastion");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.jumpgate");
        std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();

        let out = read(&path, None).unwrap();
        let db = out.connections.iter().find(|c| c.name == "db").unwrap();
        assert_eq!((db.credential_id, db.gateway_id), (None, None));
        assert!(out.warnings.iter().any(|w| w.contains("db")), "{:?}", out.warnings);
    }

    #[test]
    fn other_files_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.jumpgate");
        std::fs::write(&path, br#"{"format":"something-else","version":1,"name":"x"}"#).unwrap();
        assert!(read(&path, None).unwrap_err().to_string().contains("Jumpgate export"));
        std::fs::write(&path, br#"{"format":"jumpgate-export","version":2,"name":"x"}"#).unwrap();
        assert!(read(&path, None).unwrap_err().to_string().contains("newer"));
    }
}
