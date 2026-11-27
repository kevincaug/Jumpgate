//! Prints what an importer finds in a file, without changing anything.
//! Usage: cargo run -p jumpgate-core --example import_preview -- <royalTs|mRemoteNg|rdpFiles|sshConfig|csv> <file>...
use jumpgate_core::import::{import, ImportKind};

fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let kind: ImportKind = serde_json::from_value(serde_json::Value::String(args.next().unwrap_or_default()))?;
    let paths: Vec<String> = args.collect();
    let imp = import(kind, &paths, None)?;
    if let Some(name) = &imp.suggested_name {
        println!("suggested folder: {name}");
    }
    let folder = |id: Option<uuid::Uuid>| {
        let mut parts = Vec::new();
        let mut cur = id;
        while let Some(f) = cur.and_then(|id| imp.folders.iter().find(|f| f.id == id)) {
            parts.insert(0, f.name.clone());
            cur = f.parent_id;
        }
        parts.join(" / ")
    };
    for c in &imp.connections {
        let cred = c.credential_id.and_then(|id| imp.credentials.iter().find(|x| x.id == id));
        println!(
            "{:?}  {:<28} {:<20} port={:<5} user={:<12} credential={:<12} folder={}",
            c.protocol,
            c.name,
            c.host,
            c.port.map(|p| p.to_string()).unwrap_or_else(|| "-".into()),
            c.username.clone().or_else(|| cred.map(|x| x.username.clone())).unwrap_or_else(|| "-".into()),
            cred.map(|x| x.name.as_str()).unwrap_or("-"),
            folder(c.parent_id),
        );
    }
    println!("credentials: {:?}", imp.credentials.iter().map(|c| (&c.name, &c.username)).collect::<Vec<_>>());
    println!("passwords: {}", imp.secrets.len());
    for w in &imp.warnings {
        println!("warning: {w}");
    }
    Ok(())
}
