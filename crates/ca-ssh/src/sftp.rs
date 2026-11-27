//! SFTP file browsing and transfers over an established connection.

use std::time::UNIX_EPOCH;

use anyhow::{Context, Result};
use russh_sftp::client::SftpSession;

use crate::client::SshConnection;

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

/// Browsing and file operations; transfers are in [`crate::transfer`].
pub struct SftpClient {
    pub(crate) session: SftpSession,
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

    /// Lists a directory, folders first, then by name. Names that can't be a
    /// single file name (see [`valid_remote_name`]) are left out.
    pub async fn list(&self, path: &str) -> Result<Vec<DirEntry>> {
        let (entries, refused) = self.list_checked(path).await?;
        if !refused.is_empty() {
            tracing::warn!("{path}: the server listed invalid file names, left out: {refused:?}");
        }
        Ok(entries)
    }

    /// Like [`SftpClient::list`], also returning the names that were left out.
    pub async fn list_checked(&self, path: &str) -> Result<(Vec<DirEntry>, Vec<String>)> {
        let mut out = Vec::new();
        let mut refused = Vec::new();
        for e in self.session.read_dir(path).await.with_context(|| format!("listing {path}"))? {
            let name = e.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            // A malicious server can send "../../.bashrc" as a file name.
            if !valid_remote_name(&name) {
                refused.push(name);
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
        Ok((out, refused))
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

    pub async fn close(&self) {
        let _ = self.session.close().await;
    }
}

/// Whether a name from a server's directory listing can be one file name:
/// not empty, not `.` or `..`, no `/` and no NUL. Real servers never send
/// anything else; a malicious one might, to make a download write elsewhere
/// (like the scp attack CVE-2019-6111).
pub fn valid_remote_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\0'])
}

/// Whether `name` (from the server) can be used as one file name on this
/// computer without meaning anything else, i.e. without leaving the folder
/// it is written to.
pub fn safe_local_name(name: &str) -> bool {
    safe_local_name_for(name, cfg!(windows))
}

/// [`safe_local_name`] for Windows or for macOS/Linux. On Windows a name
/// from a Linux server may contain `\` or `:` (separators and drive letters
/// there) or be a device name like `CON`.
pub fn safe_local_name_for(name: &str, windows: bool) -> bool {
    if !valid_remote_name(name) {
        return false;
    }
    if !windows {
        return true;
    }
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2",
        "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let stem = name.split('.').next().unwrap_or("").trim_end();
    !name.chars().any(|c| matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control())
        // Windows drops trailing dots and spaces ("..." would become "..").
        && !name.ends_with(['.', ' '])
        && !RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem))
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
    fn names_from_the_server() {
        for bad in ["", ".", "..", "../x", "a/b", "/etc/passwd", "x\0y"] {
            assert!(!valid_remote_name(bad), "{bad:?}");
            assert!(!safe_local_name_for(bad, false) && !safe_local_name_for(bad, true), "{bad:?}");
        }
        for ok in ["notes.txt", ".bashrc", "...", "a b", "back\\slash", "c:d", "CON", "ümlaut"] {
            assert!(valid_remote_name(ok) && safe_local_name_for(ok, false), "{ok:?}");
        }
        // Fine on a Linux server, but not as a Windows file name.
        for bad in ["..\\x", "a\\b", "C:x", "C:\\x", "x:stream", "...", "end.", "end ", "con", "CON.txt", "lpt1", "a|b", "a?b"] {
            assert!(!safe_local_name_for(bad, true), "{bad:?}");
        }
        for ok in ["notes.txt", ".bashrc", "console.log", "a b", "COM10"] {
            assert!(safe_local_name_for(ok, true), "{ok:?}");
        }
    }

    #[test]
    fn remote_paths() {
        assert_eq!(join("/home/a", "b"), "/home/a/b");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(parent("/home/a/"), "/home");
        assert_eq!(parent("/home"), "/");
        assert_eq!(parent("/"), "/");
    }
}
