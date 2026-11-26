//! Spreadsheet exports (CSV), e.g. Royal TS "Export → CSV" or a hand-made
//! list. Columns are matched by header name; `,` and `;` are both accepted.

use std::path::Path;

use anyhow::{bail, Context, Result};

use super::{port_unless_default, split_host_port, Imported};
use crate::model::*;

#[derive(Default)]
struct Columns {
    name: Option<usize>,
    host: Option<usize>,
    port: Option<usize>,
    protocol: Option<usize>,
    username: Option<usize>,
    password: Option<usize>,
    domain: Option<usize>,
    folder: Option<usize>,
    notes: Option<usize>,
}

fn columns(headers: &csv::StringRecord) -> Columns {
    let mut c = Columns::default();
    for (i, h) in headers.iter().enumerate() {
        let h = h.trim().to_lowercase().replace([' ', '_', '-'], "");
        let slot = match h.as_str() {
            "name" | "displayname" | "title" => &mut c.name,
            "host" | "hostname" | "uri" | "computername" | "address" | "server" | "ip" | "ipaddress" | "fqdn" => &mut c.host,
            "port" => &mut c.port,
            "protocol" | "type" | "connectiontype" | "objecttype" => &mut c.protocol,
            "username" | "user" | "login" | "credentialusername" => &mut c.username,
            "password" | "credentialpassword" => &mut c.password,
            "domain" | "credentialdomain" => &mut c.domain,
            "folder" | "path" | "group" | "parent" => &mut c.folder,
            "notes" | "description" | "comment" => &mut c.notes,
            _ => continue,
        };
        slot.get_or_insert(i);
    }
    c
}

pub fn import(path: &Path, out: &mut Imported) -> Result<()> {
    let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    import_text(&text, out)
}

pub fn import_text(text: &str, out: &mut Imported) -> Result<()> {
    let text = text.trim_start_matches('\u{feff}');
    let first = text.lines().next().unwrap_or("");
    let delimiter = if first.matches(';').count() > first.matches(',').count() { b';' } else { b',' };
    let mut rdr = csv::ReaderBuilder::new().delimiter(delimiter).flexible(true).from_reader(text.as_bytes());
    let cols = columns(rdr.headers()?);
    if cols.host.is_none() {
        bail!("no host column found (expected a header such as Host, Hostname, URI or Computer Name)");
    }
    for (line, rec) in rdr.records().enumerate() {
        let rec = rec?;
        let get = |i: Option<usize>| i.and_then(|i| rec.get(i)).map(str::trim).filter(|v| !v.is_empty());
        let Some(raw_host) = get(cols.host) else { continue };
        let (host, uri_port) = split_host_port(raw_host.trim_start_matches("rdp://").trim_start_matches("ssh://"));
        let port: Option<u16> = get(cols.port).and_then(|p| p.parse().ok()).or(uri_port);
        let kind = get(cols.protocol).unwrap_or("").to_lowercase();
        let protocol = if kind.contains("rdp") || kind.contains("rds") || kind.contains("remote desktop") {
            Protocol::Rdp
        } else if kind.contains("ssh") || kind.contains("terminal") {
            Protocol::Ssh
        } else if kind.is_empty() {
            if port == Some(3389) { Protocol::Rdp } else { Protocol::Ssh }
        } else {
            out.warnings.push(format!("row {}: {} ({kind}) skipped", line + 2, raw_host));
            continue;
        };
        let mut c = Connection::new(protocol, get(cols.name).unwrap_or(&host), host.clone());
        c.port = port_unless_default(protocol, port);
        c.notes = get(cols.notes).unwrap_or("").to_string();
        c.parent_id = get(cols.folder).and_then(|f| out.folder_path(f, None));
        let user = get(cols.username);
        let domain = get(cols.domain);
        match (user, get(cols.password)) {
            (Some(u), Some(p)) => c.credential_id = Some(out.password_credential(u, domain, p)),
            (Some(u), None) => {
                c.username = Some(u.to_string());
                if protocol == Protocol::Rdp {
                    c.rdp.domain = domain.map(str::to_string);
                }
            }
            _ => {}
        }
        out.connections.push(c);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semicolon_csv_with_folders_and_passwords() {
        let text = "Name;Path;URI;Protocol;Username;Password\nDC;Prod/Windows;dc01:3390;RDP;admin;pw\nweb;Prod;10.0.0.2;SSH;root;\nauto;;host3:3389;;;\nftp;;h;FTP;;\n";
        let mut out = Imported::default();
        import_text(text, &mut out).unwrap();
        assert_eq!(out.connections.len(), 3);
        assert_eq!(out.connections[0].protocol, Protocol::Rdp);
        assert_eq!(out.connections[0].port, Some(3390));
        assert!(out.connections[0].credential_id.is_some());
        assert_eq!(out.connections[1].username.as_deref(), Some("root"));
        assert_eq!(out.connections[2].protocol, Protocol::Rdp);
        assert_eq!(out.folders.len(), 2);
        assert_eq!(out.warnings.len(), 1);
    }
}
