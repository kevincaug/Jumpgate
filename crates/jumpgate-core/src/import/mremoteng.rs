//! mRemoteNG `confCons.xml`. Passwords are decrypted (AES-GCM, PBKDF2-SHA1
//! key from the master password; the default master password is "mR3m").

use std::path::Path;

use aes_gcm::aead::consts::U16;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::aes::Aes256;
use aes_gcm::AesGcm;
use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use uuid::Uuid;

use super::{port_unless_default, ImportError, Imported};
use crate::model::*;

const DEFAULT_PASSWORD: &str = "mR3m";
type Aes256Gcm16 = AesGcm<Aes256, U16>;

fn decrypt(data: &str, password: &str, iterations: u32) -> Option<String> {
    let raw = B64.decode(data.trim()).ok()?;
    if raw.len() < 16 + 16 + 16 {
        return None;
    }
    let (salt, rest) = raw.split_at(16);
    let (nonce, ct) = rest.split_at(16);
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(password.as_bytes(), salt, iterations, &mut key);
    let cipher = Aes256Gcm16::new(&key.into());
    let nonce = aes_gcm::Nonce::<U16>::try_from(nonce).ok()?;
    let plain = cipher.decrypt(&nonce, Payload { msg: ct, aad: salt }).ok()?;
    String::from_utf8(plain).ok()
}

pub fn import(path: &Path, password: Option<&str>, out: &mut Imported) -> Result<()> {
    let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    import_text(&text, password, out)
}

pub fn import_text(text: &str, password: Option<&str>, out: &mut Imported) -> Result<()> {
    let doc = roxmltree::Document::parse(text.trim_start_matches('\u{feff}')).context("not a valid mRemoteNG file")?;
    let root = doc.root_element();
    if root.tag_name().name() != "Connections" {
        bail!("not an mRemoteNG connections file");
    }
    let iterations: u32 = root.attribute("KdfIterations").and_then(|v| v.parse().ok()).unwrap_or(1000);
    let engine_ok = root.attribute("BlockCipherMode").is_none_or(|m| m.eq_ignore_ascii_case("GCM"))
        && root.attribute("EncryptionEngine").is_none_or(|e| e.eq_ignore_ascii_case("AES"));

    // Find the master password: the default unless "Protected" says otherwise.
    let master = match root.attribute("Protected") {
        Some(p) if engine_ok => {
            if decrypt(p, DEFAULT_PASSWORD, iterations).as_deref() == Some("ThisIsNotProtected") {
                Some(DEFAULT_PASSWORD.to_string())
            } else {
                match password {
                    Some(pw) if decrypt(p, pw, iterations).is_some() => Some(pw.to_string()),
                    _ => return Err(ImportError::PasswordRequired.into()),
                }
            }
        }
        _ => None,
    };
    if !engine_ok {
        out.warnings.push("this file uses an older mRemoteNG encryption; passwords were not imported".into());
    }

    let full_file = root.attribute("FullFileEncryption").is_some_and(|v| v.eq_ignore_ascii_case("true"));
    if full_file {
        let master = master.as_deref().ok_or_else(|| anyhow!("cannot decrypt this file"))?;
        let inner = decrypt(root.text().unwrap_or(""), master, iterations).ok_or(ImportError::PasswordRequired)?;
        let wrapped = format!("<Connections>{inner}</Connections>");
        let inner_doc = roxmltree::Document::parse(&wrapped).context("decrypted contents are not valid XML")?;
        walk(inner_doc.root_element(), None, master_ref(&Some(master.to_string())), iterations, out);
    } else {
        walk(root, None, master_ref(&master), iterations, out);
    }
    Ok(())
}

fn master_ref(m: &Option<String>) -> Option<&str> {
    m.as_deref()
}

fn walk(node: roxmltree::Node, parent: Option<Uuid>, master: Option<&str>, iterations: u32, out: &mut Imported) {
    let mut skipped = 0;
    for n in node.children().filter(|n| n.has_tag_name("Node")) {
        let name = n.attribute("Name").unwrap_or("").to_string();
        if n.attribute("Type").is_some_and(|t| t.eq_ignore_ascii_case("Container")) {
            let id = out.add_folder(&name, parent);
            walk(n, Some(id), master, iterations, out);
            continue;
        }
        let protocol = match n.attribute("Protocol").unwrap_or("").to_uppercase().as_str() {
            "SSH2" | "SSH1" => Protocol::Ssh,
            "RDP" => Protocol::Rdp,
            _ => {
                skipped += 1;
                continue;
            }
        };
        let host = n.attribute("Hostname").unwrap_or("").trim().to_string();
        if host.is_empty() {
            continue;
        }
        let mut c = Connection::new(protocol, if name.is_empty() { host.clone() } else { name }, host);
        c.parent_id = parent;
        c.port = port_unless_default(protocol, n.attribute("Port").and_then(|p| p.parse().ok()));
        c.notes = n.attribute("Descr").unwrap_or("").to_string();
        let user = n.attribute("Username").unwrap_or("").trim().to_string();
        let domain = n.attribute("Domain").map(str::trim).filter(|d| !d.is_empty()).map(str::to_string);
        let password = n
            .attribute("Password")
            .filter(|p| !p.is_empty())
            .and_then(|p| master.and_then(|m| decrypt(p, m, iterations)))
            .filter(|p| !p.is_empty());
        match (&password, user.is_empty()) {
            (Some(pw), false) => {
                c.credential_id = Some(out.password_credential(&user, domain.as_deref(), pw));
            }
            _ => {
                if !user.is_empty() {
                    c.username = Some(user);
                }
                if protocol == Protocol::Rdp {
                    c.rdp.domain = domain;
                }
            }
        }
        if protocol == Protocol::Rdp {
            if let Some(res) = n.attribute("Resolution") {
                if let Some((w, h)) = res.strip_prefix("Res").and_then(|r| r.split_once('x')) {
                    c.rdp.width = w.parse().ok();
                    c.rdp.height = h.parse().ok();
                    c.rdp.resize_mode = RdpResizeMode::Fit;
                }
            }
        }
        out.connections.push(c);
    }
    if skipped > 0 {
        out.warnings.push(format!("{skipped} connection(s) using other protocols (VNC, Telnet, web, …) were skipped"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Encrypted with the same scheme as mRemoteNG (see the Python snippet in the commit).
    const PROTECTED_DEFAULT: &str = "81wbozAgCzhwcQbCWVeVThlYVqbQnPedyWM0RWAt3VEn8QIbwEXUQEYN44CUDNfXaVH6I8hSy0WARFboRaZn9LjS";
    const PW_DEFAULT: &str = "Yw3Sek2jAYwZ8sgcn4Qeg1QTg0b8FhBBdLtgWCuYm3B9BsnayIjZ7b1yhqyaZXdV6dQisXMM";
    const PROTECTED_CUSTOM: &str = "vIBr14xcNizRJTlv0R6W27tOjb1AD2Uve16gtH+8c+LPR79MeTnBPFr3JMh1rHsn1HbDU+//+VGDzAnfPM6t";
    const PW_CUSTOM: &str = "8knDl2ftdGgD/id42VK9Tp8Lk5DHb3n79DMM/1eDd9MPzJy9VluUflewzb8BNg0n6V93pM/cqA==";

    fn sample(protected: &str, pw: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="utf-8"?>
<Connections Name="Connections" Export="false" EncryptionEngine="AES" BlockCipherMode="GCM" KdfIterations="1000" FullFileEncryption="false" Protected="{protected}" ConfVersion="2.6">
  <Node Name="Servers" Type="Container" Expanded="true">
    <Node Name="Linux" Type="Container">
      <Node Name="web01" Type="Connection" Descr="frontend" Username="root" Domain="" Password="" Hostname="10.1.1.10" Protocol="SSH2" Port="22" />
    </Node>
    <Node Name="dc01" Type="Connection" Username="admin" Domain="CORP" Password="{pw}" Hostname="dc01.corp.local" Protocol="RDP" Port="3390" Resolution="Res1280x800" />
    <Node Name="vnc" Type="Connection" Hostname="x" Protocol="VNC" Port="5900" />
  </Node>
</Connections>"#
        )
    }

    #[test]
    fn imports_tree_and_default_protected_passwords() {
        let mut out = Imported::default();
        import_text(&sample(PROTECTED_DEFAULT, PW_DEFAULT), None, &mut out).unwrap();
        assert_eq!(out.folders.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["Servers", "Linux"]);
        let web = out.connections.iter().find(|c| c.name == "web01").unwrap();
        assert_eq!(web.protocol, Protocol::Ssh);
        assert_eq!(web.port, None);
        assert_eq!(web.username.as_deref(), Some("root"));
        assert_eq!(web.notes, "frontend");
        let dc = out.connections.iter().find(|c| c.name == "dc01").unwrap();
        assert_eq!(dc.port, Some(3390));
        assert_eq!(dc.rdp.width, Some(1280));
        let cred = out.credentials.iter().find(|c| Some(c.id) == dc.credential_id).unwrap();
        assert_eq!(cred.username, "CORP\\admin");
        assert_eq!(out.secrets[&cred.id].password.as_deref(), Some("s3cret"));
        assert_eq!(out.connections.len(), 2);
        assert_eq!(out.warnings.len(), 1);
    }

    #[test]
    fn custom_master_password() {
        let xml = sample(PROTECTED_CUSTOM, PW_CUSTOM);
        let err = import_text(&xml, None, &mut Imported::default()).unwrap_err();
        assert!(err.downcast_ref::<ImportError>().is_some());
        assert!(import_text(&xml, Some("wrong"), &mut Imported::default()).is_err());
        let mut out = Imported::default();
        import_text(&xml, Some("hunter2"), &mut out).unwrap();
        assert_eq!(out.secrets.values().next().unwrap().password.as_deref(), Some("winpass"));
    }
}
