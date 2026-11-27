//! OpenSSH client configuration (`~/.ssh/config`).

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result};
use uuid::Uuid;

use super::{port_unless_default, Imported};
use crate::model::*;

struct Block {
    patterns: Vec<String>,
    options: Vec<(String, String)>,
}

fn parse(text: &str) -> (Vec<Block>, Vec<String>) {
    let mut blocks = vec![Block { patterns: vec!["*".into()], options: Vec::new() }];
    let mut warnings = Vec::new();
    let mut in_match = false;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, value) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, v)) => (k.to_lowercase(), v.trim_start_matches(|c: char| c.is_whitespace() || c == '=').trim()),
            None => (line.to_lowercase(), ""),
        };
        let value = value.trim_matches('"').to_string();
        match key.as_str() {
            "host" => {
                in_match = false;
                blocks.push(Block { patterns: value.split_whitespace().map(str::to_string).collect(), options: Vec::new() });
            }
            "match" => {
                in_match = true;
                warnings.push(format!("\"Match {value}\" blocks are not supported and were skipped"));
            }
            "include" => warnings.push(format!("\"Include {value}\" was not followed; import that file separately")),
            _ if !in_match => blocks.last_mut().unwrap().options.push((key, value)),
            _ => {}
        }
    }
    (blocks, warnings)
}

fn glob(pattern: &str, text: &str) -> bool {
    fn rec(p: &[u8], t: &[u8]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some(b'*'), _) => rec(&p[1..], t) || (!t.is_empty() && rec(p, &t[1..])),
            (Some(b'?'), Some(_)) => rec(&p[1..], &t[1..]),
            (Some(a), Some(b)) if a.eq_ignore_ascii_case(b) => rec(&p[1..], &t[1..]),
            _ => false,
        }
    }
    rec(pattern.as_bytes(), text.as_bytes())
}

fn matches(patterns: &[String], alias: &str) -> bool {
    let mut hit = false;
    for p in patterns {
        if let Some(neg) = p.strip_prefix('!') {
            if glob(neg, alias) {
                return false;
            }
        } else if glob(p, alias) {
            hit = true;
        }
    }
    hit
}

/// Effective options for `alias`, with OpenSSH's "first value wins" rule.
fn options_for(blocks: &[Block], alias: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for b in blocks.iter().filter(|b| matches(&b.patterns, alias)) {
        for (k, v) in &b.options {
            let multi = matches!(k.as_str(), "localforward" | "remoteforward" | "dynamicforward" | "identityfile");
            let entry = out.entry(k.clone()).or_default();
            if multi || entry.is_empty() {
                entry.push(v.clone());
            }
        }
    }
    out
}

fn parse_forward(kind: TunnelKind, spec: &str) -> Option<Tunnel> {
    let parts: Vec<&str> = spec.split_whitespace().collect();
    let (bind_host, bind_port) = match parts.first()?.rsplit_once(':') {
        Some((h, p)) => (h.trim_matches(['[', ']']).to_string(), p.parse().ok()?),
        None => ("127.0.0.1".to_string(), parts[0].parse().ok()?),
    };
    let (dest_host, dest_port) = if kind == TunnelKind::Dynamic {
        (String::new(), 0)
    } else {
        let (h, p) = parts.get(1)?.rsplit_once(':')?;
        (h.trim_matches(['[', ']']).to_string(), p.parse().ok()?)
    };
    Some(Tunnel {
        id: Uuid::new_v4(),
        kind,
        bind_host: if bind_host.is_empty() || bind_host == "*" { "0.0.0.0".into() } else { bind_host },
        bind_port,
        dest_host,
        dest_port,
        auto_start: true,
    })
}

pub fn import(path: &Path, out: &mut Imported) -> Result<()> {
    let text = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    import_text(&text, out);
    Ok(())
}

pub fn import_text(text: &str, out: &mut Imported) {
    let (blocks, warnings) = parse(text);
    out.warnings.extend(warnings);
    let aliases: Vec<String> = blocks
        .iter()
        .flat_map(|b| b.patterns.iter())
        .filter(|p| !p.contains(['*', '?', '!']))
        .cloned()
        .collect::<indexmap_lite::Ordered>()
        .0;

    let mut by_alias: HashMap<String, Uuid> = HashMap::new();
    let mut jumps: Vec<(Uuid, String)> = Vec::new();
    for alias in &aliases {
        let o = options_for(&blocks, alias);
        let first = |k: &str| o.get(k).and_then(|v| v.first()).cloned();
        let host = first("hostname").unwrap_or_else(|| alias.clone());
        let mut c = Connection::new(Protocol::Ssh, alias.clone(), host);
        c.port = port_unless_default(Protocol::Ssh, first("port").and_then(|p| p.parse().ok()));
        let user = first("user");
        if let Some(key) = first("identityfile") {
            c.credential_id = Some(out.key_credential(user.as_deref().unwrap_or(""), &key));
        }
        c.username = user;
        c.ssh.forward_agent = first("forwardagent").is_some_and(|v| v.eq_ignore_ascii_case("yes"));
        // IdentitiesOnly needs nothing: a connection's own key is always
        // tried before the agent's other keys.
        c.ssh.use_agent = !first("identityagent").is_some_and(|v| v.eq_ignore_ascii_case("none"));
        if first("identityagent").is_some_and(|v| !v.eq_ignore_ascii_case("none") && !v.eq_ignore_ascii_case("SSH_AUTH_SOCK")) {
            out.warnings.push(format!("{alias}: IdentityAgent is not per connection here; set the agent in Settings → SSH"));
        }
        for (k, kind) in [("localforward", TunnelKind::Local), ("remoteforward", TunnelKind::Remote), ("dynamicforward", TunnelKind::Dynamic)] {
            for spec in o.get(k).into_iter().flatten() {
                match parse_forward(kind, spec) {
                    Some(t) => c.ssh.tunnels.push(t),
                    None => out.warnings.push(format!("{alias}: could not read {k} \"{spec}\"")),
                }
            }
        }
        if let Some(j) = first("proxyjump").filter(|j| !j.eq_ignore_ascii_case("none")) {
            jumps.push((c.id, j));
        }
        if first("proxycommand").is_some() {
            out.warnings.push(format!("{alias}: ProxyCommand is not supported; set a gateway instead"));
        }
        by_alias.insert(alias.to_lowercase(), c.id);
        out.connections.push(c);
    }

    // ProxyJump a,b,c: the target goes through c, which goes through b, ...
    // That chain applies only to this target, so an existing hop that would
    // need a different gateway is copied rather than changed for everyone.
    for (target, spec) in jumps {
        let existing: std::collections::HashSet<Uuid> = out.connections.iter().map(|c| c.id).collect();
        let names: Vec<&str> = spec.split(',').map(str::trim).filter(|h| !h.is_empty()).collect();
        let ids: Vec<Uuid> = names.iter().map(|h| hop_connection(out, &mut by_alias, h)).collect();
        let mut child = target;
        for i in (0..ids.len()).rev() {
            let mut gw = ids[i];
            if gw == child {
                break;
            }
            let wanted = if i > 0 { Some(ids[i - 1]) } else { None };
            let current = out.connections.iter().find(|c| c.id == gw).and_then(|c| c.gateway_id);
            if i > 0 && existing.contains(&gw) && current != wanted {
                let mut copy = out.connections.iter().find(|c| c.id == gw).unwrap().clone();
                copy.id = Uuid::new_v4();
                copy.name = format!("{} (via {})", copy.name, names[..i].join(", "));
                copy.gateway_id = None;
                gw = copy.id;
                out.connections.push(copy);
            }
            set_gateway(out, child, gw);
            child = gw;
        }
    }
}

/// The connection for one ProxyJump hop: an alias from the file, or a new
/// connection for a `user@host:port` hop.
fn hop_connection(out: &mut Imported, by_alias: &mut HashMap<String, Uuid>, hop: &str) -> Uuid {
    if let Some(id) = by_alias.get(&hop.to_lowercase()) {
        return *id;
    }
    let (user, rest) = match hop.split_once('@') {
        Some((u, r)) => (Some(u.to_string()), r),
        None => (None, hop),
    };
    let (h, p) = super::split_host_port(rest);
    let mut c = Connection::new(Protocol::Ssh, hop.to_string(), h);
    c.port = port_unless_default(Protocol::Ssh, p);
    c.username = user;
    let id = c.id;
    by_alias.insert(hop.to_lowercase(), id);
    out.connections.push(c);
    id
}

fn set_gateway(out: &mut Imported, id: Uuid, gw: Uuid) {
    if let Some(c) = out.connections.iter_mut().find(|c| c.id == id) {
        c.gateway_id = Some(gw);
    }
}

/// Keeps first occurrences in order.
mod indexmap_lite {
    pub struct Ordered(pub Vec<String>);
    impl FromIterator<String> for Ordered {
        fn from_iter<I: IntoIterator<Item = String>>(iter: I) -> Self {
            let mut seen = std::collections::HashSet::new();
            Ordered(iter.into_iter().filter(|s| seen.insert(s.to_lowercase())).collect())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = r#"
# comment
Host bastion
    HostName bastion.example.com
    User ops
    IdentityFile ~/.ssh/id_ed25519

Host db-* !db-skip
    User postgres

Host db-1
    HostName 10.0.0.5
    Port 2222
    ProxyJump bastion
    LocalForward 15432 localhost:5432
    DynamicForward 1080

Host web
    HostName web.internal
    ProxyJump admin@jump.example.com:2200,bastion
    ForwardAgent yes

Host vault
    IdentityAgent none

Host *
    User fallback
    ServerAliveInterval 30
"#;

    #[test]
    fn imports_hosts_with_defaults_jumps_and_forwards() {
        let mut out = Imported::default();
        import_text(CONFIG, &mut out);
        let get = |n: &str| out.connections.iter().find(|c| c.name == n).unwrap();
        let bastion = get("bastion");
        assert_eq!(bastion.host, "bastion.example.com");
        assert_eq!(bastion.username.as_deref(), Some("ops"));
        let cred = out.credentials.iter().find(|c| Some(c.id) == bastion.credential_id).unwrap();
        assert_eq!(cred.key_path.as_deref(), Some("~/.ssh/id_ed25519"));

        let db = get("db-1");
        assert_eq!(db.username.as_deref(), Some("postgres"));
        assert_eq!(db.port, Some(2222));
        assert_eq!(db.gateway_id, Some(bastion.id));
        assert_eq!(db.ssh.tunnels.len(), 2);
        assert_eq!(db.ssh.tunnels[0].dest_port, 5432);
        assert_eq!(db.ssh.tunnels[1].kind, TunnelKind::Dynamic);

        // web goes jump -> bastion -> web; the shared bastion is copied for that
        // chain so db-1 keeps reaching bastion directly.
        let web = get("web");
        assert_eq!(web.username.as_deref(), Some("fallback"));
        let jump = get("admin@jump.example.com:2200");
        assert_eq!(jump.port, Some(2200));
        assert_eq!(jump.username.as_deref(), Some("admin"));
        let via = get("bastion (via admin@jump.example.com:2200)");
        assert_eq!(web.gateway_id, Some(via.id));
        assert_eq!(via.gateway_id, Some(jump.id));
        assert_eq!(via.host, "bastion.example.com");
        assert_eq!(get("bastion").gateway_id, None);
        assert_eq!(get("db-1").gateway_id, Some(get("bastion").id));
        assert!(!out.connections.iter().any(|c| c.name.contains('*')));

        // Agent options.
        assert!(web.ssh.forward_agent && web.ssh.use_agent);
        assert!(!bastion.ssh.forward_agent && bastion.ssh.use_agent);
        assert!(!get("vault").ssh.use_agent);
    }

    #[test]
    fn negated_patterns() {
        assert!(matches(&["db-*".into(), "!db-skip".into()], "db-1"));
        assert!(!matches(&["db-*".into(), "!db-skip".into()], "db-skip"));
        assert!(glob("web?", "WEB1"));
    }
}
