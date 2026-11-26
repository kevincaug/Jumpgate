//! Microsoft `.rdp` files (as saved by mstsc and the Windows App).

use std::path::Path;

use anyhow::{Context, Result};

use super::{port_unless_default, split_host_port, Imported};
use crate::model::*;

/// `.rdp` files are usually UTF-16LE with a byte-order mark.
fn decode(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)).into_owned()
    }
}

pub fn import(path: &Path, out: &mut Imported) -> Result<()> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    let name = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    import_text(&decode(&bytes), &name, out);
    Ok(())
}

pub fn import_text(text: &str, name: &str, out: &mut Imported) {
    let mut get = std::collections::HashMap::new();
    for line in text.lines() {
        let mut parts = line.trim().splitn(3, ':');
        if let (Some(k), Some(_t), Some(v)) = (parts.next(), parts.next(), parts.next()) {
            get.insert(k.trim().to_lowercase(), v.trim().to_string());
        }
    }
    let Some(address) = get.get("full address").filter(|a| !a.is_empty()) else {
        out.warnings.push(format!("{name}: no server address"));
        return;
    };
    let (host, port) = split_host_port(address);
    let port = port.or_else(|| get.get("server port").and_then(|p| p.parse().ok()));
    let mut c = Connection::new(Protocol::Rdp, if name.is_empty() { host.clone() } else { name.to_string() }, host);
    c.port = port_unless_default(Protocol::Rdp, port);
    c.username = get.get("username").filter(|u| !u.is_empty()).cloned();
    c.rdp.domain = get.get("domain").filter(|d| !d.is_empty()).cloned();
    let full_screen = get.get("screen mode id").is_some_and(|m| m == "2");
    if !full_screen {
        let w = get.get("desktopwidth").and_then(|v| v.parse().ok());
        let h = get.get("desktopheight").and_then(|v| v.parse().ok());
        if let (Some(w), Some(h)) = (w, h) {
            c.rdp.width = Some(w);
            c.rdp.height = Some(h);
            c.rdp.resize_mode = RdpResizeMode::Fit;
        }
    }
    if get.get("smart sizing").is_some_and(|v| v == "1") {
        c.rdp.resize_mode = RdpResizeMode::Fit;
    }
    c.rdp.clipboard = get.get("redirectclipboard").is_none_or(|v| v == "1");
    if get.get("gatewayhostname").is_some_and(|g| !g.is_empty()) && get.get("gatewayusagemethod").is_none_or(|m| m != "0") {
        out.warnings.push(format!("{}: uses an RD Gateway, which is not supported yet", c.name));
    }
    if get.contains_key("password 51") {
        out.warnings.push(format!("{}: saved passwords in .rdp files are Windows-encrypted and were not imported", c.name));
    }
    out.connections.push(c);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_utf16_rdp_file() {
        let text = "screen mode id:i:1\r\ndesktopwidth:i:1600\r\ndesktopheight:i:900\r\nfull address:s:win.example.com:3390\r\nusername:s:CORP\\alice\r\ngatewayhostname:s:gw.example.com\r\ngatewayusagemethod:i:1\r\n";
        let mut bytes = vec![0xFF, 0xFE];
        for u in text.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let mut out = Imported::default();
        import_text(&decode(&bytes), "Win box", &mut out);
        let c = &out.connections[0];
        assert_eq!((c.name.as_str(), c.host.as_str(), c.port), ("Win box", "win.example.com", Some(3390)));
        assert_eq!(c.username.as_deref(), Some("CORP\\alice"));
        assert_eq!((c.rdp.width, c.rdp.height), (Some(1600), Some(900)));
        assert_eq!(out.warnings.len(), 1);
    }
}
