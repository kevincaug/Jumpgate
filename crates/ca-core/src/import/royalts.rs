//! Royal TS / Royal TSX documents (`.rtsz` = zipped XML, or the XML itself).
//!
//! The format is not publicly documented, so this reader is deliberately
//! tolerant: it looks for `Royal…Connection` and `RoyalFolder` elements and
//! reads the common child elements (Name, URI, Port, ID, ParentID, …).
//! Passwords are encrypted per document and are not imported.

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

pub fn import_text(text: &str, out: &mut Imported) -> Result<()> {
    let doc = roxmltree::Document::parse(text.trim_start_matches('\u{feff}')).context("not a valid Royal TS document")?;
    let elements: Vec<_> = doc.descendants().filter(|n| n.is_element()).collect();

    // Folders first, keyed by their Royal ID.
    let mut folders: HashMap<String, (String, Option<String>)> = HashMap::new();
    for n in elements.iter().filter(|n| n.tag_name().name() == "RoyalFolder") {
        if let Some(id) = child(*n, &["ID"]) {
            let name = child(*n, &["Name"]).unwrap_or("Folder").to_string();
            folders.insert(id.to_string(), (name, child(*n, &["ParentID"]).map(str::to_string)));
        }
    }
    let mut made: HashMap<String, Uuid> = HashMap::new();
    fn folder_for(
        id: &str,
        folders: &HashMap<String, (String, Option<String>)>,
        made: &mut HashMap<String, Uuid>,
        out: &mut Imported,
        depth: usize,
    ) -> Option<Uuid> {
        if let Some(u) = made.get(id) {
            return Some(*u);
        }
        let (name, parent) = folders.get(id)?;
        let parent_uuid = match parent {
            Some(p) if depth < 64 => folder_for(p, folders, made, out, depth + 1),
            _ => None,
        };
        let u = out.add_folder(name, parent_uuid);
        made.insert(id.to_string(), u);
        Some(u)
    }

    let mut skipped: HashMap<String, usize> = HashMap::new();
    let mut found = 0;
    for n in &elements {
        let tag = n.tag_name().name();
        if !(tag.starts_with("Royal") && tag.ends_with("Connection")) {
            continue;
        }
        let Some(protocol) = protocol_for(tag) else {
            *skipped.entry(tag.trim_start_matches("Royal").trim_end_matches("Connection").to_string()).or_default() += 1;
            continue;
        };
        let Some(uri) = child(*n, &["URI", "ComputerName", "Hostname", "Host"]) else { continue };
        let uri = uri.trim_start_matches("rdp://").trim_start_matches("ssh://");
        let (host, uri_port) = split_host_port(uri);
        let name = child(*n, &["Name"]).unwrap_or(&host).to_string();
        let mut c = Connection::new(protocol, name, host);
        let port = child(*n, &["Port", "RDPPort", "SSHPort"]).and_then(|p| p.parse().ok()).or(uri_port);
        c.port = port_unless_default(protocol, port);
        c.username = child(*n, &["CredentialUsername", "Username", "UserName"]).map(str::to_string);
        c.notes = child(*n, &["Description", "Notes"]).unwrap_or("").to_string();
        if protocol == Protocol::Rdp {
            c.rdp.domain = child(*n, &["CredentialDomain", "Domain"]).map(str::to_string);
        }
        c.parent_id = child(*n, &["ParentID"]).and_then(|p| folder_for(p, &folders, &mut made, out, 0));
        out.connections.push(c);
        found += 1;
    }
    for (kind, count) in skipped {
        out.warnings.push(format!("{count} {kind} connection(s) were skipped (only SSH and Remote Desktop are supported)"));
    }
    if found == 0 {
        bail!("no SSH or Remote Desktop connections were found in this Royal TS file");
    }
    out.warnings.push("passwords stored in Royal TS documents are not imported".into());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tolerant_royal_document() {
        let xml = r#"<?xml version="1.0"?>
<RTSZDocument>
  <RoyalDocument><ID>doc</ID><Name>My doc</Name></RoyalDocument>
  <RoyalFolder><ID>f1</ID><Name>Prod</Name><ParentID>doc</ParentID></RoyalFolder>
  <RoyalFolder><ID>f2</ID><Name>Windows</Name><ParentID>f1</ParentID></RoyalFolder>
  <RoyalRDSConnection><ID>c1</ID><Name>DC</Name><URI>dc01.corp:3390</URI><ParentID>f2</ParentID><CredentialUsername>admin</CredentialUsername></RoyalRDSConnection>
  <RoyalSSHConnection><ID>c2</ID><Name>web</Name><URI>10.0.0.1</URI><Port>2222</Port><ParentID>f1</ParentID></RoyalSSHConnection>
  <RoyalVNCConnection><ID>c3</ID><Name>vnc</Name><URI>x</URI></RoyalVNCConnection>
</RTSZDocument>"#;
        let mut out = Imported::default();
        import_text(xml, &mut out).unwrap();
        assert_eq!(out.connections.len(), 2);
        let dc = &out.connections[0];
        assert_eq!((dc.protocol, dc.host.as_str(), dc.port), (Protocol::Rdp, "dc01.corp", Some(3390)));
        assert_eq!(dc.username.as_deref(), Some("admin"));
        let windows = out.folders.iter().find(|f| f.name == "Windows").unwrap();
        let prod = out.folders.iter().find(|f| f.name == "Prod").unwrap();
        assert_eq!(dc.parent_id, Some(windows.id));
        assert_eq!(windows.parent_id, Some(prod.id));
        assert_eq!(out.connections[1].port, Some(2222));
        assert!(out.warnings.iter().any(|w| w.contains("VNC")));
    }
}
