use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::model::Document;

/// Loads and saves the connection document as pretty-printed JSON.
///
/// Saves go to a temporary file that is then renamed over the original, so a
/// crash mid-write never leaves a truncated document. The previous version is
/// kept next to it as `<name>.bak`.
pub struct DocumentStore {
    path: PathBuf,
}

impl DocumentStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<Document> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("{} is not a valid connection document", self.path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Document::default()),
            Err(e) => Err(e).with_context(|| format!("reading {}", self.path.display())),
        }
    }

    pub fn save(&self, doc: &Document) -> Result<()> {
        let json = serde_json::to_vec_pretty(doc)?;
        write_atomic(&self.path, &json, true)
    }
}

/// Writes `bytes` to `path` via a temp file + rename. With `backup`, the
/// existing file is first copied to `<path>.bak`.
pub fn write_atomic(path: &Path, bytes: &[u8], backup: bool) -> Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    if backup && path.exists() {
        let _ = fs::copy(path, path.with_extension(ext_with(path, "bak")));
    }
    let tmp = path.with_extension(ext_with(path, "tmp"));
    {
        let mut f = fs::File::create(&tmp).with_context(|| format!("creating {}", tmp.display()))?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

fn ext_with(path: &Path, suffix: &str) -> String {
    match path.extension().and_then(|e| e.to_str()) {
        Some(ext) => format!("{ext}.{suffix}"),
        None => suffix.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::*;

    #[test]
    fn missing_file_loads_empty_document_and_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let store = DocumentStore::new(dir.path().join("connections.json"));
        let mut doc = store.load().unwrap();
        assert!(doc.connections.is_empty());

        doc.folders.push(Folder { id: uuid::Uuid::new_v4(), name: "Prod".into(), parent_id: None, sort: 0, color: None });
        store.save(&doc).unwrap();
        store.save(&doc).unwrap();
        assert_eq!(store.load().unwrap(), doc);
        assert!(dir.path().join("connections.json.bak").exists());
        assert!(!dir.path().join("connections.json.tmp").exists());
    }
}
