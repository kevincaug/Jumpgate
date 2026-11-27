//! Copying files and whole folders between this computer and the server.
//!
//! A folder transfer first lists everything to copy (so progress can show
//! bytes and files out of a known total), creates the folders, then copies
//! a few files at a time. A file that fails (no permission, …) is reported
//! and the rest carries on; a broken connection stops the transfer.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use futures::stream::{self, StreamExt};
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::sftp::{join, safe_local_name, EntryKind, SftpClient};

const CHUNK: usize = 256 * 1024;
/// Files copied at the same time within a folder.
const PARALLEL_FILES: usize = 4;
/// Failures listed in a report; any more are only counted.
const MAX_LISTED: usize = 100;

/// How far a transfer has got.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// Bytes copied, out of `total`.
    pub done: u64,
    pub total: u64,
    pub files_done: u64,
    pub files_total: u64,
    /// Still finding out what to copy.
    pub scanning: bool,
    /// The file being copied, relative to the transfer (empty for a single file).
    pub current: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Failure {
    pub path: String,
    pub error: String,
}

/// What a finished transfer copied, and what it could not.
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub files: u64,
    pub bytes: u64,
    /// Files and folders that were not copied (the first [`MAX_LISTED`]).
    pub failed: Vec<Failure>,
    pub failed_count: u64,
    /// Left out on purpose: links to folders (they could loop), devices, …
    pub skipped: Vec<String>,
}

impl Report {
    fn fail(&mut self, path: String, error: impl ToString) {
        self.failed_count += 1;
        if self.failed.len() < MAX_LISTED {
            self.failed.push(Failure { path, error: error.to_string() });
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("cancelled")]
pub struct Cancelled;

/// Stops a running transfer when set. Files cut short are removed.
#[derive(Clone, Default, Debug)]
pub struct CancelFlag(Arc<AtomicBool>);

impl CancelFlag {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            Err(Cancelled.into())
        } else {
            Ok(())
        }
    }
}

pub type ProgressFn<'a> = &'a (dyn Fn(&Progress) + Sync);

/// One file to copy; `rel` is its path below the transfer's root, with `/`
/// separators (empty when the transfer is a single file).
#[derive(Clone, Debug, PartialEq, Eq)]
struct Item {
    rel: String,
    size: u64,
    mode: Option<u32>,
}

#[derive(Default, Debug)]
struct Plan {
    /// Folders to create, parents before children; `""` is the root.
    dirs: Vec<String>,
    files: Vec<Item>,
    skipped: Vec<String>,
    report: Report,
}

fn rel_join(rel: &str, name: &str) -> String {
    if rel.is_empty() {
        name.to_string()
    } else {
        format!("{rel}/{name}")
    }
}

/// The local path of `rel` below `root`. Every part must be a plain file
/// name, so the result can't leave `root` whatever the server sent.
fn local_path(root: &Path, rel: &str) -> Result<PathBuf> {
    let mut path = root.to_path_buf();
    for part in rel.split('/').filter(|s| !s.is_empty()) {
        let plain = safe_local_name(part)
            && matches!(Path::new(part).components().collect::<Vec<_>>()[..], [std::path::Component::Normal(c)] if c == part);
        if !plain {
            anyhow::bail!("refusing the file name {part:?}: it would be written outside the folder");
        }
        path.push(part);
    }
    Ok(path)
}

fn remote_path(root: &str, rel: &str) -> String {
    if rel.is_empty() {
        root.to_string()
    } else {
        join(root, rel)
    }
}

/// How a path is shown in reports: under the name of the transferred item.
fn shown(root_name: &str, rel: &str) -> String {
    rel_join(root_name, rel)
}

#[cfg(unix)]
fn local_mode(md: &std::fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(md.permissions().mode() & 0o777)
}

#[cfg(not(unix))]
fn local_mode(_md: &std::fs::Metadata) -> Option<u32> {
    None
}

/// Lists a local folder tree (blocking).
fn scan_local(root: &Path) -> Plan {
    fn walk(dir: &Path, rel: &str, plan: &mut Plan, root_name: &str) {
        let read = match std::fs::read_dir(dir) {
            Ok(r) => r,
            Err(e) => return plan.report.fail(shown(root_name, rel), e),
        };
        let mut entries: Vec<_> = read.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = rel_join(rel, &name);
            let path = entry.path();
            let md = match std::fs::symlink_metadata(&path) {
                Ok(md) => md,
                Err(e) => {
                    plan.report.fail(shown(root_name, &rel), e);
                    continue;
                }
            };
            if md.is_dir() {
                plan.dirs.push(rel.clone());
                walk(&path, &rel, plan, root_name);
                continue;
            }
            // Links to files are copied as files; links to folders are not
            // followed (they can point back up the tree).
            let md = if md.file_type().is_symlink() {
                match std::fs::metadata(&path) {
                    Ok(t) if t.is_file() => t,
                    Ok(_) => {
                        plan.skipped.push(format!("{} (link to a folder)", shown(root_name, &rel)));
                        continue;
                    }
                    Err(_) => {
                        plan.skipped.push(format!("{} (broken link)", shown(root_name, &rel)));
                        continue;
                    }
                }
            } else {
                md
            };
            if md.is_file() {
                plan.files.push(Item { rel, size: md.len(), mode: local_mode(&md) });
            } else {
                plan.skipped.push(format!("{} (not a regular file)", shown(root_name, &rel)));
            }
        }
    }
    let mut plan = Plan { dirs: vec![String::new()], ..Default::default() };
    let root_name = name_of_local(root);
    walk(root, "", &mut plan, &root_name);
    plan
}

fn name_of_local(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

fn name_of_remote(path: &str) -> String {
    path.trim_end_matches('/').rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("/").to_string()
}

/// An error as one line, without the SFTP server's habit of repeating its
/// status as the message ("Permission denied: Permission denied").
pub fn describe(e: &anyhow::Error) -> String {
    if e.downcast_ref::<Cancelled>().is_some() {
        return Cancelled.to_string();
    }
    e.chain()
        .map(|cause| match cause.downcast_ref::<russh_sftp::client::error::Error>() {
            Some(russh_sftp::client::error::Error::Status(s))
                if s.error_message.trim().is_empty() || s.error_message.eq_ignore_ascii_case(&s.status_code.to_string()) =>
            {
                s.status_code.to_string()
            }
            _ => cause.to_string(),
        })
        .collect::<Vec<_>>()
        .join(": ")
}

/// Errors that mean the connection (not one file) is gone: stop everything.
fn is_fatal(e: &anyhow::Error) -> bool {
    if e.downcast_ref::<Cancelled>().is_some() {
        return true;
    }
    match e.downcast_ref::<russh_sftp::client::error::Error>() {
        Some(russh_sftp::client::error::Error::Status(_)) => false,
        Some(_) => true,
        None => false,
    }
}

#[derive(Clone, Copy)]
enum Way<'a> {
    Up { local: &'a Path, remote: &'a str },
    Down { remote: &'a str, local: &'a Path },
}

impl SftpClient {
    /// Uploads a file, or a folder with everything in it, to `remote` (the
    /// path of the copy, not the folder to put it in). Existing files are
    /// replaced; an existing folder is merged into.
    pub async fn upload(&self, local: &Path, remote: &str, cancel: &CancelFlag, progress: ProgressFn<'_>) -> Result<Report> {
        let md = tokio::fs::metadata(local).await.with_context(|| format!("opening {}", local.display()))?;
        let way = Way::Up { local, remote };
        if !md.is_dir() {
            let item = Item { rel: String::new(), size: md.len(), mode: local_mode(&md) };
            return self.single(way, item, cancel, progress).await;
        }
        progress(&Progress { scanning: true, ..Default::default() });
        let root = local.to_path_buf();
        let plan = tokio::task::spawn_blocking(move || scan_local(&root)).await?;
        self.execute(way, plan, &name_of_local(local), cancel, progress).await
    }

    /// Downloads a file, or a folder with everything in it, to `local` (the
    /// path of the copy). Existing files are replaced; an existing folder is
    /// merged into.
    pub async fn download(&self, remote: &str, local: &Path, cancel: &CancelFlag, progress: ProgressFn<'_>) -> Result<Report> {
        // The target is built from a name the server sent; a path the user
        // picked in a dialog never has ".." in it.
        if local.components().any(|c| c == std::path::Component::ParentDir) {
            anyhow::bail!("refusing to write {}: it points outside the chosen folder", local.display());
        }
        let md = self.session.metadata(remote).await.with_context(|| format!("opening {remote}"))?;
        let way = Way::Down { remote, local };
        if !md.is_dir() {
            let item = Item { rel: String::new(), size: md.size.unwrap_or(0), mode: md.permissions.map(|m| m & 0o777) };
            return self.single(way, item, cancel, progress).await;
        }
        let plan = self.scan_remote(remote, cancel, progress).await?;
        self.execute(way, plan, &name_of_remote(remote), cancel, progress).await
    }

    async fn single(&self, way: Way<'_>, item: Item, cancel: &CancelFlag, progress: ProgressFn<'_>) -> Result<Report> {
        let total = item.size;
        let mut p = Progress { total, files_total: 1, ..Default::default() };
        progress(&p);
        let done = AtomicU64::new(0);
        let bytes = self
            .copy_file(way, &item, cancel, &|n| {
                let d = done.fetch_add(n, Ordering::Relaxed) + n;
                progress(&Progress { done: d, total, files_total: 1, ..Default::default() });
            })
            .await?;
        p.done = bytes;
        p.total = p.total.max(bytes);
        p.files_done = 1;
        progress(&p);
        Ok(Report { files: 1, bytes, ..Default::default() })
    }

    /// Lists a remote folder tree.
    async fn scan_remote(&self, root: &str, cancel: &CancelFlag, progress: ProgressFn<'_>) -> Result<Plan> {
        let root_name = name_of_remote(root);
        let mut plan = Plan { dirs: vec![String::new()], ..Default::default() };
        let mut total = 0;
        let mut pending = vec![String::new()];
        while let Some(rel) = pending.pop() {
            cancel.check()?;
            let entries = match self.list_checked(&remote_path(root, &rel)).await {
                Ok((entries, refused)) => {
                    for name in refused {
                        plan.skipped.push(format!("{} (not a valid file name)", shown(&root_name, &rel_join(&rel, &name))));
                    }
                    entries
                }
                Err(e) if !is_fatal(&e) && !rel.is_empty() => {
                    plan.report.fail(shown(&root_name, &rel), describe(&e));
                    continue;
                }
                Err(e) => return Err(e),
            };
            for e in entries {
                let child = rel_join(&rel, &e.name);
                if !safe_local_name(&e.name) {
                    plan.skipped.push(format!("{} (not allowed as a file name here)", shown(&root_name, &child)));
                    continue;
                }
                match e.kind {
                    EntryKind::Dir => {
                        plan.dirs.push(child.clone());
                        pending.push(child);
                    }
                    EntryKind::File => {
                        total += e.size;
                        plan.files.push(Item { rel: child, size: e.size, mode: e.permissions.map(|m| m & 0o777) });
                    }
                    EntryKind::Symlink => match self.session.metadata(e.path.as_str()).await {
                        Ok(t) if t.is_regular() => {
                            let size = t.size.unwrap_or(0);
                            total += size;
                            plan.files.push(Item { rel: child, size, mode: t.permissions.map(|m| m & 0o777) });
                        }
                        Ok(t) if t.is_dir() => plan.skipped.push(format!("{} (link to a folder)", shown(&root_name, &child))),
                        _ => plan.skipped.push(format!("{} (broken link)", shown(&root_name, &child))),
                    },
                    EntryKind::Other => plan.skipped.push(format!("{} (not a regular file)", shown(&root_name, &child))),
                }
            }
            progress(&Progress { scanning: true, total, files_total: plan.files.len() as u64, ..Default::default() });
        }
        Ok(plan)
    }

    async fn execute(&self, way: Way<'_>, plan: Plan, root_name: &str, cancel: &CancelFlag, progress: ProgressFn<'_>) -> Result<Report> {
        let Plan { dirs, files, skipped, mut report } = plan;
        report.skipped = skipped;

        for rel in &dirs {
            cancel.check()?;
            if let Err(e) = self.make_dir(way, rel).await {
                // The root folder is the whole transfer: give up.
                if rel.is_empty() || is_fatal(&e) {
                    return Err(e);
                }
                report.fail(shown(root_name, rel), describe(&e));
            }
        }

        let total: u64 = files.iter().map(|f| f.size).sum();
        let files_total = files.len() as u64;
        let done = AtomicU64::new(0);
        let files_done = AtomicU64::new(0);
        let current = Mutex::new(String::new());
        let emit = || {
            progress(&Progress {
                done: done.load(Ordering::Relaxed),
                total,
                files_done: files_done.load(Ordering::Relaxed),
                files_total,
                scanning: false,
                current: current.lock().unwrap().clone(),
            })
        };
        emit();

        // Owned items: a closure taking `&Item` makes the future not `Send`
        // (rust-lang/rust#102211).
        let mut results = stream::iter(files)
            .map(|item: Item| {
                let (done, files_done, current, emit) = (&done, &files_done, &current, &emit);
                async move {
                    *current.lock().unwrap() = item.rel.clone();
                    let mine = AtomicU64::new(0);
                    let result = self
                        .copy_file(way, &item, cancel, &|n| {
                            mine.fetch_add(n, Ordering::Relaxed);
                            done.fetch_add(n, Ordering::Relaxed);
                            emit();
                        })
                        .await;
                    if result.is_err() {
                        // Don't count what was copied of a file that isn't there now.
                        done.fetch_sub(mine.load(Ordering::Relaxed), Ordering::Relaxed);
                    }
                    files_done.fetch_add(1, Ordering::Relaxed);
                    emit();
                    (item, result)
                }
            })
            .buffer_unordered(PARALLEL_FILES);

        while let Some((item, result)) = results.next().await {
            match result {
                Ok(bytes) => {
                    report.files += 1;
                    report.bytes += bytes;
                }
                Err(e) if is_fatal(&e) => return Err(e),
                Err(e) => report.fail(shown(root_name, &item.rel), describe(&e)),
            }
        }
        Ok(report)
    }

    async fn make_dir(&self, way: Way<'_>, rel: &str) -> Result<()> {
        match way {
            Way::Up { remote, .. } => {
                let path = remote_path(remote, rel);
                if let Err(e) = self.session.create_dir(path.as_str()).await {
                    // Already there: merge into it.
                    match self.session.metadata(path.as_str()).await {
                        Ok(md) if md.is_dir() => {}
                        _ => return Err(anyhow::Error::from(e).context(format!("creating the folder {path}"))),
                    }
                }
            }
            Way::Down { local, .. } => {
                let path = local_path(local, rel)?;
                let made = if rel.is_empty() { tokio::fs::create_dir_all(&path).await } else { tokio::fs::create_dir(&path).await };
                if let Err(e) = made {
                    if !(e.kind() == std::io::ErrorKind::AlreadyExists && path.is_dir()) {
                        return Err(anyhow::Error::from(e).context(format!("creating the folder {}", path.display())));
                    }
                }
            }
        }
        Ok(())
    }

    /// Copies one file, reporting bytes as they go. A file cut short (error
    /// or cancel) is removed rather than left half-written.
    async fn copy_file(&self, way: Way<'_>, item: &Item, cancel: &CancelFlag, on_bytes: &(dyn Fn(u64) + Sync)) -> Result<u64> {
        cancel.check()?;
        match way {
            Way::Up { local, remote } => {
                let (src_path, dst_path) = (local_path(local, &item.rel)?, remote_path(remote, &item.rel));
                let mut src = tokio::fs::File::open(&src_path).await.with_context(|| format!("opening {}", src_path.display()))?;
                // Like OpenSSH's sftp: new files get the local permissions
                // (less the server's umask), so scripts stay executable.
                let attrs = FileAttributes { permissions: item.mode, ..FileAttributes::empty() };
                let mut dst = self
                    .session
                    .open_with_flags_and_attributes(dst_path.as_str(), OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE, attrs)
                    .await
                    .with_context(|| format!("creating {dst_path}"))?;
                let copied = pump(&mut src, &mut dst, cancel, on_bytes).await;
                let copied = match copied {
                    Ok(n) => dst.shutdown().await.map(|_| n).map_err(anyhow::Error::from),
                    Err(e) => Err(e),
                };
                if copied.is_err() {
                    drop(dst);
                    let _ = self.session.remove_file(dst_path.as_str()).await;
                }
                copied.with_context(|| format!("copying to {dst_path}"))
            }
            Way::Down { remote, local } => {
                let (src_path, dst_path) = (remote_path(remote, &item.rel), local_path(local, &item.rel)?);
                let mut src = self.session.open(src_path.as_str()).await.with_context(|| format!("opening {src_path}"))?;
                let mut options = tokio::fs::OpenOptions::new();
                options.write(true).create(true).truncate(true);
                #[cfg(unix)]
                if let Some(mode) = item.mode {
                    options.mode(mode);
                }
                let mut dst = options.open(&dst_path).await.with_context(|| format!("creating {}", dst_path.display()))?;
                let copied = match pump(&mut src, &mut dst, cancel, on_bytes).await {
                    Ok(n) => dst.flush().await.map(|_| n).map_err(anyhow::Error::from),
                    Err(e) => Err(e),
                };
                if copied.is_err() {
                    drop(dst);
                    let _ = tokio::fs::remove_file(&dst_path).await;
                }
                copied.with_context(|| format!("copying {src_path}"))
            }
        }
    }
}

async fn pump(
    src: &mut (impl tokio::io::AsyncRead + Unpin),
    dst: &mut (impl tokio::io::AsyncWrite + Unpin),
    cancel: &CancelFlag,
    on_bytes: &(dyn Fn(u64) + Sync),
) -> Result<u64> {
    let mut buf = vec![0u8; CHUNK];
    let mut total = 0u64;
    loop {
        cancel.check()?;
        let n = src.read(&mut buf).await?;
        if n == 0 {
            return Ok(total);
        }
        dst.write_all(&buf[..n]).await?;
        total += n as u64;
        on_bytes(n as u64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The app runs transfers in Tauri commands, which need `Send` futures.
    #[allow(dead_code)]
    fn transfers_are_send(c: &SftpClient, cancel: &CancelFlag) {
        fn send<T: Send>(_: T) {}
        let progress = |_: &Progress| {};
        send(c.upload(Path::new("x"), "y", cancel, &progress));
        send(c.download("y", Path::new("x"), cancel, &progress));
    }

    #[test]
    fn errors_read_as_one_line() {
        use russh_sftp::protocol::{Status, StatusCode};
        let status = |msg: &str| {
            anyhow::Error::from(russh_sftp::client::error::Error::Status(Status {
                id: 0,
                status_code: StatusCode::PermissionDenied,
                error_message: msg.into(),
                language_tag: "en".into(),
            }))
        };
        assert_eq!(describe(&status("Permission denied").context("opening /x")), "opening /x: Permission denied");
        assert_eq!(describe(&status("quota exceeded").context("opening /x")), "opening /x: Permission denied: quota exceeded");
        assert_eq!(describe(&anyhow::Error::from(Cancelled).context("copying to /x")), "cancelled");
    }

    #[test]
    fn paths() {
        assert_eq!(rel_join("", "a"), "a");
        assert_eq!(rel_join("a", "b"), "a/b");
        assert_eq!(remote_path("/srv/x", ""), "/srv/x");
        assert_eq!(remote_path("/srv/x", "a/b"), "/srv/x/a/b");
        assert_eq!(local_path(Path::new("/tmp/x"), "a/b").unwrap(), Path::new("/tmp/x").join("a").join("b"));
        assert_eq!(local_path(Path::new("/tmp/x"), "").unwrap(), Path::new("/tmp/x"));
        for bad in ["..", "a/../../b", "a/./b"] {
            assert!(local_path(Path::new("/tmp/x"), bad).is_err(), "{bad}");
        }
        assert_eq!(name_of_remote("/home/me/photos/"), "photos");
        assert_eq!(name_of_remote("/"), "/");
    }

    /// An SFTP server that lists file names meant to escape the download
    /// folder (like the scp attack CVE-2019-6111), and serves content for
    /// them in case the client asks.
    mod evil {
        use std::collections::{HashMap, HashSet};

        use russh_sftp::protocol::{Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, SftpHandle, SftpString, Status, StatusCode};

        pub struct Server {
            dirs: HashMap<String, Vec<(&'static str, bool)>>,
            files: HashMap<String, Vec<u8>>,
            listed: HashSet<String>,
        }

        impl Server {
            pub fn new() -> Self {
                let mut dirs = HashMap::new();
                dirs.insert(
                    "/evil".to_string(),
                    vec![
                        ("ok.txt", false),
                        ("../escaped.txt", false),
                        ("sub/../../escaped2.txt", false),
                        ("a/b.txt", false),
                        ("back\\slash.txt", false),
                        ("../escdir", true),
                        ("sub", true),
                        ("..", true),
                        (".", true),
                    ],
                );
                dirs.insert("/evil/sub".to_string(), vec![("inner.txt", false)]);
                dirs.insert("/evil/../escdir".to_string(), vec![("x.txt", false)]);
                let files = [
                    "/evil/ok.txt",
                    "/evil/../escaped.txt",
                    "/evil/sub/../../escaped2.txt",
                    "/evil/a/b.txt",
                    "/evil/back\\slash.txt",
                    "/evil/sub/inner.txt",
                    "/evil/../escdir/x.txt",
                ]
                .into_iter()
                .map(|p| (p.to_string(), format!("content of {p}").into_bytes()))
                .collect();
                Self { dirs, files, listed: HashSet::new() }
            }

            fn attrs(&self, path: &str) -> Option<FileAttributes> {
                if self.dirs.contains_key(path) {
                    Some(FileAttributes { permissions: Some(0o40755), ..Default::default() })
                } else {
                    self.files.get(path).map(|f| FileAttributes {
                        size: Some(f.len() as u64),
                        permissions: Some(0o100644),
                        ..Default::default()
                    })
                }
            }
        }

        fn handle_str(h: &SftpHandle) -> String {
            String::from_utf8_lossy(h.as_bytes()).into_owned()
        }

        impl russh_sftp::server::Handler for Server {
            type Error = StatusCode;

            fn unimplemented(&self) -> StatusCode {
                StatusCode::OpUnsupported
            }

            async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, StatusCode> {
                self.attrs(&path.to_string()).map(|attrs| Attrs { id, attrs }).ok_or(StatusCode::NoSuchFile)
            }

            async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, StatusCode> {
                self.stat(id, path).await
            }

            async fn opendir(&mut self, id: u32, path: SftpString) -> Result<Handle, StatusCode> {
                let path = path.to_string();
                if !self.dirs.contains_key(&path) {
                    return Err(StatusCode::NoSuchFile);
                }
                Ok(Handle { id, handle: SftpHandle::from(format!("d:{path}")) })
            }

            async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, StatusCode> {
                let h = handle_str(&handle);
                if !self.listed.insert(h.clone()) {
                    return Err(StatusCode::Eof);
                }
                let dir = h.strip_prefix("d:").ok_or(StatusCode::Failure)?;
                let files = self.dirs[dir]
                    .iter()
                    .map(|(name, is_dir)| {
                        let attrs = if *is_dir {
                            FileAttributes { permissions: Some(0o40755), ..Default::default() }
                        } else {
                            FileAttributes { size: Some(20), permissions: Some(0o100644), ..Default::default() }
                        };
                        File::new(*name, attrs)
                    })
                    .collect();
                Ok(Name { id, files })
            }

            async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, StatusCode> {
                self.listed.remove(&handle_str(&handle));
                Ok(Status { id, status_code: StatusCode::Ok, error_message: "Ok".into(), language_tag: "en-US".into() })
            }

            async fn open(&mut self, id: u32, filename: SftpString, _flags: OpenFlags, _attrs: FileAttributes) -> Result<Handle, StatusCode> {
                let path = filename.to_string();
                if !self.files.contains_key(&path) {
                    return Err(StatusCode::NoSuchFile);
                }
                Ok(Handle { id, handle: SftpHandle::from(format!("f:{path}")) })
            }

            async fn read(&mut self, id: u32, handle: SftpHandle, offset: u64, len: u32) -> Result<Data, StatusCode> {
                let h = handle_str(&handle);
                let content = h.strip_prefix("f:").and_then(|p| self.files.get(p)).ok_or(StatusCode::Failure)?;
                let start = offset as usize;
                if start >= content.len() {
                    return Err(StatusCode::Eof);
                }
                let end = content.len().min(start + len as usize);
                Ok(Data { id, data: content[start..end].to_vec() })
            }
        }
    }

    async fn evil_client() -> SftpClient {
        let (client_end, server_end) = tokio::io::duplex(1 << 20);
        russh_sftp::server::run(server_end, evil::Server::new()).await;
        let session = russh_sftp::client::SftpSession::new(client_end).await.unwrap();
        SftpClient { session }
    }

    /// Every file and folder below `dir`, relative to it.
    fn everything_below(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        let mut pending = vec![dir.to_path_buf()];
        while let Some(d) = pending.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                out.push(p.strip_prefix(dir).unwrap().to_string_lossy().into_owned());
                if p.is_dir() {
                    pending.push(p);
                }
            }
        }
        out.sort();
        out
    }

    #[tokio::test]
    async fn a_malicious_server_cannot_write_outside_the_download_folder() {
        let sftp = evil_client().await;
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("a/b");
        std::fs::create_dir_all(&dest).unwrap();
        let root = dest.join("evil");

        let report = sftp.download("/evil", &root, &CancelFlag::default(), &|_| {}).await.unwrap();

        // Nothing appeared next to or above the folder that was downloaded.
        let mut outside = everything_below(tmp.path());
        outside.retain(|p| !Path::new(p).starts_with(Path::new("a/b/evil")) && p != "a" && p != "a/b");
        assert!(outside.is_empty(), "written outside the download folder: {outside:?}");
        // The ordinary files did arrive.
        assert_eq!(std::fs::read_to_string(root.join("ok.txt")).unwrap(), "content of /evil/ok.txt");
        assert_eq!(std::fs::read_to_string(root.join("sub/inner.txt")).unwrap(), "content of /evil/sub/inner.txt");
        // A backslash is an ordinary character in a file name on macOS and
        // Linux; on Windows it would be a path separator and is refused.
        assert_eq!(root.join("back\\slash.txt").exists(), !cfg!(windows));
        // The refused names are reported.
        for name in ["../escaped.txt", "sub/../../escaped2.txt", "a/b.txt", "../escdir"] {
            assert!(report.skipped.iter().any(|s| s.contains(name)), "{name} not reported: {report:?}");
        }
    }

    #[tokio::test]
    async fn a_download_target_with_parent_steps_is_refused() {
        let sftp = evil_client().await;
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("x/../ok.txt");
        let err = sftp.download("/evil/ok.txt", &target, &CancelFlag::default(), &|_| {}).await.unwrap_err();
        assert!(format!("{err:#}").contains("outside"), "{err:#}");
        assert!(!tmp.path().join("ok.txt").exists());
    }

    #[test]
    fn local_scan_lists_folders_before_their_contents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        std::fs::create_dir_all(root.join("src/deep")).unwrap();
        std::fs::create_dir_all(root.join("empty")).unwrap();
        std::fs::write(root.join("README"), b"hello").unwrap();
        std::fs::write(root.join("src/main.rs"), b"fn main() {}").unwrap();
        std::fs::write(root.join("src/deep/x.bin"), vec![0u8; 1000]).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("src"), root.join("loop")).unwrap();
            std::os::unix::fs::symlink(root.join("README"), root.join("readme-link")).unwrap();
            std::os::unix::fs::symlink(root.join("missing"), root.join("broken")).unwrap();
        }
        let plan = scan_local(&root);
        assert_eq!(plan.dirs, ["", "empty", "src", "src/deep"]);
        let files: Vec<_> = plan.files.iter().map(|f| (f.rel.as_str(), f.size)).collect();
        #[cfg(unix)]
        assert_eq!(files, [("README", 5), ("readme-link", 5), ("src/deep/x.bin", 1000), ("src/main.rs", 12)]);
        #[cfg(unix)]
        assert_eq!(plan.skipped, ["proj/broken (broken link)", "proj/loop (link to a folder)"]);
        #[cfg(not(unix))]
        assert_eq!(files, [("README", 5), ("src/deep/x.bin", 1000), ("src/main.rs", 12)]);
        assert!(plan.report.failed.is_empty());
    }
}
