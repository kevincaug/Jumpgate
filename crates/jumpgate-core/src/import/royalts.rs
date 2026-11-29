//! Royal TS / Royal TSX documents (`.rtsz` = zipped XML, or the XML itself).
//!
//! The format is not publicly documented, so this reader is deliberately
//! tolerant. A document is a flat list of objects linked by `ID`/`ParentID`:
//! `RoyalDocument`, the built-in folders (`Connections`, `Credentials`,
//! `Tasks`), `RoyalTrash`, `RoyalFolder`, `Royal…Connection` and
//! `RoyalCredential`. Connections point at credentials by ID or name, or
//! inherit them from their folder. (Despite the extension, `.rtsz` files can
//! also be plain XML.) Passwords are encrypted by Royal TS and not imported.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use anyhow::{bail, Context, Result};
use uuid::Uuid;

use super::{port_unless_default, split_host_port, Imported};
use crate::model::*;

fn read_document(path: &Path) -> Result<String> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    if bytes.starts_with(b"PK") {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).context("not a valid .rtsz archive")?;
        let mut best = None;
        for i in 0..zip.len() {
            let name = zip.by_index(i)?.name().to_lowercase();
            if name.ends_with(".rtsx") || name.ends_with(".xml") || best.is_none() {
                best = Some(i);
            }
        }
        let Some(i) = best else { bail!("the archive is empty") };
        let mut s = String::new();
        zip.by_index(i)?.read_to_string(&mut s).context("reading the document inside the archive")?;
        Ok(s)
    } else {
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

pub fn import(path: &Path, out: &mut Imported) -> Result<()> {
    import_text(&read_document(path)?, out)
}

fn child<'a>(n: roxmltree::Node<'a, 'a>, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|name| {
        n.children()
            .find(|c| c.is_element() && c.tag_name().name().eq_ignore_ascii_case(name))
            .and_then(|c| c.text())
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .or_else(|| n.attribute(*name).map(str::trim).filter(|t| !t.is_empty()))
    })
}

fn protocol_for(tag: &str) -> Option<Protocol> {
    let t = tag.to_lowercase();
    if t.contains("rds") || t.contains("rdp") || t.contains("remotedesktop") {
        Some(Protocol::Rdp)
    } else if t.contains("ssh") || t.contains("terminal") {
        Some(Protocol::Ssh)
    } else {
        None
    }
}

const NIL_ID: &str = "00000000-0000-0000-0000-000000000000";

/// How a connection or folder gets its login ([`CredentialMode`] in Royal TS).
struct CredentialRef {
    from_parent: bool,
    mode: Option<u32>,
    id: Option<String>,
    name: Option<String>,
    username: Option<String>,
}

fn credential_ref(n: roxmltree::Node) -> CredentialRef {
    CredentialRef {
        from_parent: child(n, &["CredentialFromParent"]).is_some_and(|v| v.eq_ignore_ascii_case("true")),
        mode: child(n, &["CredentialMode"]).and_then(|v| v.parse().ok()),
        id: child(n, &["CredentialId", "CredentialID"]).filter(|v| *v != NIL_ID).map(str::to_string),
        name: child(n, &["CredentialName"]).map(str::to_string),
        username: child(n, &["CredentialUsername", "CredentialUserName", "Username", "UserName"]).map(str::to_string),
    }
}

struct RoyalFolder {
    name: String,
    parent: Option<String>,
    credential: CredentialRef,
}

struct RoyalCredential {
    name: String,
    username: String,
    has_password: bool,
}

pub fn import_text(text: &str, out: &mut Imported) -> Result<()> {
    let doc = roxmltree::Document::parse(text.trim_start_matches('\u{feff}')).context("not a valid Royal TS document")?;
    let elements: Vec<_> = doc.descendants().filter(|n| n.is_element()).collect();

    let document = elements.iter().find(|n| n.tag_name().name() == "RoyalDocument");
    let document_id = document.and_then(|n| child(*n, &["ID"])).map(str::to_string);
    out.suggested_name = document.and_then(|n| child(*n, &["Name"])).map(str::to_string);
    let trash_ids: Vec<String> = elements
        .iter()
        .filter(|n| n.tag_name().name() == "RoyalTrash")
        .filter_map(|n| child(*n, &["ID"]).map(str::to_string))
        .collect();

    let mut folders: HashMap<String, RoyalFolder> = HashMap::new();
    for n in elements.iter().filter(|n| n.tag_name().name() == "RoyalFolder") {
        if let Some(id) = child(*n, &["ID"]) {
            folders.insert(
                id.to_string(),
                RoyalFolder {
                    name: child(*n, &["Name"]).unwrap_or("Folder").to_string(),
                    parent: child(*n, &["ParentID"]).map(str::to_string),
                    credential: credential_ref(*n),
                },
            );
        }
    }
    let mut credentials: HashMap<String, RoyalCredential> = HashMap::new();
    for n in elements.iter().filter(|n| n.tag_name().name() == "RoyalCredential") {
        if let Some(id) = child(*n, &["ID"]) {
            credentials.insert(
                id.to_string(),
                RoyalCredential {
                    name: child(*n, &["Name"]).unwrap_or("").to_string(),
                    username: child(*n, &["UserName", "Username", "CredentialUsername"]).unwrap_or("").to_string(),
                    has_password: child(*n, &["Password"]).is_some(),
                },
            );
        }
    }

    // Ancestor IDs of an item, nearest first (cycle-safe).
    let ancestors = |mut parent: Option<String>| {
        let mut chain = Vec::new();
        while let Some(p) = parent {
            if chain.contains(&p) || chain.len() > 64 {
                break;
            }
            parent = folders.get(&p).and_then(|f| f.parent.clone());
            chain.push(p);
        }
        chain
    };

    // Royal's built-in top-level "Connections" folder maps to the import folder itself.
    let is_builtin_root = |id: &str| {
        folders.get(id).is_some_and(|f| f.name == "Connections" && f.parent.is_some() && f.parent == document_id)
    };

    let mut made: HashMap<String, Uuid> = HashMap::new();
    fn folder_for(
        id: &str,
        folders: &HashMap<String, RoyalFolder>,
        is_root: &dyn Fn(&str) -> bool,
        made: &mut HashMap<String, Uuid>,
        out: &mut Imported,
        depth: usize,
    ) -> Option<Uuid> {
        if is_root(id) {
            return None;
        }
        if let Some(u) = made.get(id) {
            return Some(*u);
        }
        let f = folders.get(id)?;
        let parent_uuid = match &f.parent {
            Some(p) if depth < 64 => folder_for(p, folders, is_root, made, out, depth + 1),
            _ => None,
        };
        let u = out.add_folder(&f.name, parent_uuid);
        made.insert(id.to_string(), u);
        Some(u)
    }

    let mut skipped: HashMap<String, usize> = HashMap::new();
    let mut in_trash = 0;
    let mut without_password: std::collections::HashSet<Uuid> = Default::default();
    let mut found = 0;
    for n in &elements {
        let tag = n.tag_name().name();
        if !(tag.starts_with("Royal") && tag.ends_with("Connection")) {
            continue;
        }
        let parent = child(*n, &["ParentID"]).map(str::to_string);
        let chain = ancestors(parent.clone());
        if chain.iter().any(|a| trash_ids.contains(a)) {
            in_trash += 1;
            continue;
        }
        let telnet_or_serial = ["IsTelnetConnection", "IsSerialPortConnection"]
            .iter()
            .any(|k| child(*n, &[k]).is_some_and(|v| v.eq_ignore_ascii_case("true")));
        let protocol = match protocol_for(tag) {
            Some(Protocol::Ssh) if telnet_or_serial => None,
            p => p,
        };
        let Some(protocol) = protocol else {
            let kind = if telnet_or_serial {
                "Telnet/serial".to_string()
            } else {
                tag.trim_start_matches("Royal").trim_end_matches("Connection").to_string()
            };
            *skipped.entry(kind).or_default() += 1;
            continue;
        };
        let Some(uri) = child(*n, &["URI", "ComputerName", "Hostname", "Host"]) else { continue };
        let uri = uri.trim_start_matches("rdp://").trim_start_matches("ssh://");
        let (host, uri_port) = split_host_port(uri);
        let name = child(*n, &["Name"]).unwrap_or(&host).to_string();
        let mut c = Connection::new(protocol, name, host);
        let port = child(*n, &["Port", "RDPPort", "SSHPort"]).and_then(|p| p.parse().ok()).or(uri_port);
        c.port = port_unless_default(protocol, port);
        c.notes = child(*n, &["Description"]).unwrap_or("").to_string();
        if protocol == Protocol::Rdp {
            c.rdp.domain = child(*n, &["CredentialDomain"]).map(str::to_string);
        }

        // The login: the connection's own, or inherited from the nearest folder that has one.
        let mut cred = credential_ref(*n);
        for folder_id in &chain {
            if !cred.from_parent {
                break;
            }
            match folders.get(folder_id) {
                Some(f) => cred = clone_ref(&f.credential),
                None => break,
            }
        }
        let by_id = cred.id.as_ref().and_then(|id| credentials.get(id));
        let by_name = || {
            cred.name.as_ref().and_then(|name| credentials.values().find(|c| c.name.eq_ignore_ascii_case(name)))
        };
        let linked = match cred.mode {
            Some(4) => by_name().or(by_id),
            _ => by_id.or_else(by_name),
        };
        match linked {
            Some(rc) => {
                let id = out.user_credential(&rc.name, &rc.username);
                if rc.has_password {
                    without_password.insert(id);
                }
                c.credential_id = Some(id);
            }
            None => c.username = cred.username.clone(),
        }

        c.parent_id = parent.as_deref().and_then(|p| folder_for(p, &folders, &is_builtin_root, &mut made, out, 0));
        out.connections.push(c);
        found += 1;
    }
    let mut skipped: Vec<_> = skipped.into_iter().collect();
    skipped.sort();
    for (kind, count) in skipped {
        out.warnings.push(format!("{count} {kind} connection(s) were skipped (only SSH and Remote Desktop are supported)"));
    }
    if in_trash > 0 {
        out.warnings.push(format!("{in_trash} connection(s) in the Royal TS trash were left out"));
    }
    if found == 0 {
        bail!("no SSH or Remote Desktop connections were found in this Royal TS file");
    }
    if !without_password.is_empty() {
        out.warnings.push(format!(
            "{} credential(s) were imported with their user names but without passwords, which Royal TS keeps \
             encrypted. You'll be asked for the password when connecting, or you can add it under Credentials.",
            without_password.len()
        ));
    }
    Ok(())
}

fn clone_ref(r: &CredentialRef) -> CredentialRef {
    CredentialRef {
        from_parent: r.from_parent,
        mode: r.mode,
        id: r.id.clone(),
        name: r.name.clone(),
        username: r.username.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shaped like a real Royal TS 7 document (anonymised).
    const DOC: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<RTSZDocument>
  <RoyalDocument><ID>doc</ID><Name>Hosting</Name><CredentialMode>0</CredentialMode></RoyalDocument>
  <RoyalTrash><ID>trash</ID><Name>Trashcan</Name><ParentID>doc</ParentID></RoyalTrash>
  <RoyalFolder><ID>conns</ID><Name>Connections</Name><ParentID>doc</ParentID></RoyalFolder>
  <RoyalFolder><ID>vps</ID><Name>VPS</Name><ParentID>conns</ParentID></RoyalFolder>
  <RoyalFolder>
    <ID>win</ID><Name>Windows</Name><ParentID>conns</ParentID>
    <CredentialFromParent>False</CredentialFromParent><CredentialMode>3</CredentialMode><CredentialId>cred-admin</CredentialId>
  </RoyalFolder>
  <RoyalSSHConnection>
    <ID>c1</ID><Name>web (prod)</Name><ParentID>vps</ParentID><URI>192.0.2.10</URI><Port>22</Port>
    <ConnectionType>ssh;SSH Connection</ConnectionType><IsTelnetConnection>False</IsTelnetConnection>
    <CredentialFromParent>False</CredentialFromParent><CredentialMode>3</CredentialMode><CredentialId>cred-root</CredentialId>
  </RoyalSSHConnection>
  <RoyalSSHConnection>
    <ID>c2</ID><Name>db</Name><ParentID>vps</ParentID><URI>192.0.2.11</URI><Port>2222</Port>
    <CredentialMode>4</CredentialMode><CredentialName>Deploy</CredentialName>
    <CredentialId>00000000-0000-0000-0000-000000000000</CredentialId>
  </RoyalSSHConnection>
  <RoyalSSHConnection>
    <ID>c3</ID><Name>no login</Name><ParentID>conns</ParentID><URI>198.51.100.4</URI><Port>22</Port>
    <CredentialPassword /><Description />
  </RoyalSSHConnection>
  <RoyalSSHConnection>
    <ID>c4</ID><Name>switch</Name><ParentID>conns</ParentID><URI>198.51.100.5</URI><IsTelnetConnection>True</IsTelnetConnection>
  </RoyalSSHConnection>
  <RoyalRDSConnection>
    <ID>c5</ID><Name>dc01</Name><ParentID>win</ParentID><URI>dc01.example.test:3390</URI>
    <CredentialFromParent>True</CredentialFromParent><Description>domain controller</Description>
  </RoyalRDSConnection>
  <RoyalRDSConnection>
    <ID>c6</ID><Name>typed user</Name><ParentID>win</ParentID><URI>198.51.100.6</URI>
    <CredentialMode>2</CredentialMode><CredentialUsername>EXAMPLE\alice</CredentialUsername>
  </RoyalRDSConnection>
  <RoyalSSHConnection><ID>c7</ID><Name>deleted</Name><ParentID>trash</ParentID><URI>192.0.2.99</URI></RoyalSSHConnection>
  <RoyalVNCConnection><ID>c8</ID><Name>vnc</Name><ParentID>conns</ParentID><URI>192.0.2.50</URI><Port>5900</Port></RoyalVNCConnection>
  <RoyalFolder><ID>creds</ID><Name>Credentials</Name><ParentID>doc</ParentID></RoyalFolder>
  <RoyalCredential><ID>cred-root</ID><Name>Hosting root</Name><ParentID>creds</ParentID><Password>ZW5jcnlwdGVk</Password><UserName>root</UserName></RoyalCredential>
  <RoyalCredential><ID>cred-deploy</ID><Name>Deploy</Name><ParentID>creds</ParentID><Password>ZW5jcnlwdGVk</Password><UserName>deploy</UserName></RoyalCredential>
  <RoyalCredential><ID>cred-admin</ID><Name>Domain admin</Name><ParentID>creds</ParentID><Password>ZW5jcnlwdGVk</Password><UserName>EXAMPLE\admin</UserName></RoyalCredential>
  <RoyalCredential><ID>cred-unused</ID><Name>Unused</Name><ParentID>creds</ParentID><UserName>nobody</UserName></RoyalCredential>
  <RoyalFolder><ID>tasks</ID><Name>Tasks</Name><ParentID>doc</ParentID></RoyalFolder>
</RTSZDocument>"#;

    #[test]
    fn royal_document_structure() {
        let mut out = Imported::default();
        import_text(DOC, &mut out).unwrap();
        assert_eq!(out.suggested_name.as_deref(), Some("Hosting"));
        let get = |n: &str| out.connections.iter().find(|c| c.name == n).unwrap_or_else(|| panic!("{n} missing"));
        let cred = |c: &Connection| out.credentials.iter().find(|x| Some(x.id) == c.credential_id).map(|x| (x.name.as_str(), x.username.as_str()));
        let folder = |c: &Connection| c.parent_id.and_then(|id| out.folders.iter().find(|f| f.id == id)).map(|f| f.name.as_str());

        // Built-in "Connections" folder is not recreated; its children land in the import folder.
        assert_eq!(out.folders.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["VPS", "Windows"]);
        assert!(out.folders.iter().all(|f| f.parent_id.is_none()));

        let web = get("web (prod)");
        assert_eq!((web.host.as_str(), web.port, folder(web)), ("192.0.2.10", None, Some("VPS")));
        assert_eq!(cred(web), Some(("Hosting root", "root")));
        // Referenced by name.
        let db = get("db");
        assert_eq!((db.port, cred(db)), (Some(2222), Some(("Deploy", "deploy"))));
        // No credential: asks when connecting.
        let none = get("no login");
        assert_eq!((none.credential_id, none.username.as_deref(), folder(none)), (None, None, None));
        // Inherited from the folder.
        let dc = get("dc01");
        assert_eq!((dc.protocol, dc.port, dc.notes.as_str()), (Protocol::Rdp, Some(3390), "domain controller"));
        assert_eq!(cred(dc), Some(("Domain admin", "EXAMPLE\\admin")));
        // Typed-in user name.
        assert_eq!(get("typed user").username.as_deref(), Some("EXAMPLE\\alice"));

        assert_eq!(out.connections.len(), 5, "telnet, VNC and trashed items are left out");
        assert_eq!(out.credentials.len(), 3, "only credentials in use are imported");
        assert!(out.secrets.is_empty());
        let w = out.warnings.join("\n");
        assert!(w.contains("1 Telnet/serial") && w.contains("1 VNC") && w.contains("1 connection(s) in the Royal TS trash"), "{w}");
        assert!(w.contains("3 credential(s) were imported with their user names but without passwords"), "{w}");
    }
}
