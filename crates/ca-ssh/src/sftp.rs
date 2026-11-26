//! SFTP file browsing and transfers over an established connection.

use std::path::Path;
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result};
use russh_sftp::client::SftpSession;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::client::SshConnection;

const CHUNK: usize = 256 * 1024;

#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    Dir,
    File,
    Symlink,
    Other,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    /// Seconds since the Unix epoch.
    pub modified: Option<u64>,
    pub permissions: Option<u32>,
}

pub struct SftpClient {
    session: SftpSession,
}

impl SftpClient {
    pub async fn open(conn: &SshConnection) -> Result<Self> {
        let channel = conn.handle().channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        let session = SftpSession::new(channel.into_stream()).await.context("starting SFTP")?;
        Ok(Self { session })
    }

    /// The absolute path of the login directory.
    pub async fn home(&self) -> Result<String> {
        Ok(self.session.canonicalize(".").await?.to_string())
    }

    pub async fn canonicalize(&self, path: &str) -> Result<String> {
        Ok(self.session.canonicalize(path).await?.to_string())
    }

    /// Lists a directory, folders first, then by name.
    pub async fn list(&self, path: &str) -> Result<Vec<DirEntry>> {
        let mut out = Vec::new();
        for e in self.session.read_dir(path).await.with_context(|| format!("listing {path}"))? {
            let name = e.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let md = e.metadata();
            let ft = e.file_type();
            let kind = if ft.is_dir() {
                EntryKind::Dir
            } else if ft.is_symlink() {
                EntryKind::Symlink
            } else if ft.is_file() {
                EntryKind::File
            } else {
                EntryKind::Other
            };
            out.push(DirEntry {
                path: join(path, &name),
                name,
                kind,
                size: md.size.unwrap_or(0),
                modified: md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()),
                permissions: md.permissions,
            });
        }
        out.sort_by(|a, b| {
            (a.kind != EntryKind::Dir)
                .cmp(&(b.kind != EntryKind::Dir))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(out)
    }

    pub async fn is_dir(&self, path: &str) -> Result<bool> {
        Ok(self.session.metadata(path).await?.is_dir())
    }

    pub async fn mkdir(&self, path: &str) -> Result<()> {
        Ok(self.session.create_dir(path).await?)
    }

    pub async fn rename(&self, from: &str, to: &str) -> Result<()> {
        Ok(self.session.rename(from, to).await?)
    }

    /// Deletes a file, or a directory and everything in it.
    pub async fn remove(&self, path: &str) -> Result<()> {
        let md = self.session.symlink_metadata(path).await?;
        if md.is_dir() {
            for e in Box::pin(self.list(path)).await? {
                Box::pin(self.remove(&e.path)).await?;
            }
            self.session.remove_dir(path).await?;
        } else {
            self.session.remove_file(path).await?;
        }
        Ok(())
    }

    /// Copies a remote file to `local`. `progress(done, total)` is called
    /// after every chunk.
    pub async fn download(&self, remote: &str, local: &Path, mut progress: impl FnMut(u64, u64)) -> Result<()> {
        let mut src = self.session.open(remote).await.with_context(|| format!("opening {remote}"))?;
        let total = src.metadata().await.ok().and_then(|m| m.size).unwrap_or(0);
        let mut dst = tokio::fs::File::create(local).await.with_context(|| format!("creating {}", local.display()))?;
        let mut buf = vec![0u8; CHUNK];
        let mut done = 0u64;
        loop {
            let n = src.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await?;
            done += n as u64;
            progress(done, total);
        }
        dst.flush().await?;
        Ok(())
    }

    /// Copies a local file to `remote`, replacing it if it exists.
    pub async fn upload(&self, local: &Path, remote: &str, mut progress: impl FnMut(u64, u64)) -> Result<()> {
        let mut src = tokio::fs::File::open(local).await.with_context(|| format!("opening {}", local.display()))?;
        let total = src.metadata().await.map(|m| m.len()).unwrap_or(0);
        let mut dst = self.session.create(remote).await.with_context(|| format!("creating {remote}"))?;
        let mut buf = vec![0u8; CHUNK];
        let mut done = 0u64;
        loop {
            let n = src.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await?;
            done += n as u64;
            progress(done, total);
        }
        dst.shutdown().await?;
        Ok(())
    }

    pub async fn close(&self) {
        let _ = self.session.close().await;
    }
}

/// Joins remote (always `/`-separated) paths.
pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// The parent of a remote path (`/` stays `/`).
pub fn parent(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => trimmed[..i].into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_paths() {
        assert_eq!(join("/home/a", "b"), "/home/a/b");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(parent("/home/a/"), "/home");
        assert_eq!(parent("/home"), "/");
        assert_eq!(parent("/"), "/");
    }
}
