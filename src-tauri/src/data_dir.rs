//! The app's data folder.

use std::path::{Path, PathBuf};

/// The data folder's name from before the app was renamed Jumpgate (its old
/// identifier). It sits next to the current one.
const OLD_NAME: &str = "com.connectaggregator.app";

/// `dir`, after moving the data of a version released as ConnectAggregator
/// into it the first time Jumpgate starts. If that folder can't be moved, it
/// is used where it is, so nothing seems to be lost.
pub fn adopt_old(dir: PathBuf) -> PathBuf {
    adopt_old_with(dir, |from, to| std::fs::rename(from, to))
}

fn adopt_old_with(dir: PathBuf, rename: impl Fn(&Path, &Path) -> std::io::Result<()>) -> PathBuf {
    if dir.exists() {
        return dir;
    }
    let Some(old) = dir.parent().map(|p| p.join(OLD_NAME)) else { return dir };
    if !old.is_dir() {
        return dir;
    }
    match rename(&old, &dir) {
        Ok(()) => {
            tracing::info!("moved the data folder {} to {}", old.display(), dir.display());
            dir
        }
        Err(e) => {
            tracing::warn!("could not move the data folder {} to {}: {e}; using it where it is", old.display(), dir.display());
            old
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folders() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let base = tempfile::tempdir().unwrap();
        let dir = base.path().join("io.github.kevincaug.jumpgate");
        let old = base.path().join("com.connectaggregator.app");
        (base, dir, old)
    }

    #[test]
    fn moves_the_connectaggregator_folder_to_the_new_name_once() {
        let (_base, dir, old) = folders();
        std::fs::create_dir(&old).unwrap();
        std::fs::write(old.join("connections.json"), "{}").unwrap();

        assert_eq!(adopt_old(dir.clone()), dir);
        assert_eq!(std::fs::read_to_string(dir.join("connections.json")).unwrap(), "{}");
        assert!(!old.exists());
    }

    #[test]
    fn leaves_both_alone_once_the_new_folder_exists() {
        let (_base, dir, old) = folders();
        std::fs::create_dir(&old).unwrap();
        std::fs::create_dir(&dir).unwrap();
        assert_eq!(adopt_old(dir.clone()), dir);
        assert!(old.exists());
    }

    #[test]
    fn a_new_install_just_gets_the_new_folder() {
        let (base, dir, _old) = folders();
        assert_eq!(adopt_old(dir.clone()), dir);
        assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0, "nothing is created here");
    }

    #[test]
    fn uses_the_old_folder_where_it_is_when_it_cannot_be_moved() {
        let (_base, dir, old) = folders();
        std::fs::create_dir(&old).unwrap();
        let refuse = |_: &Path, _: &Path| Err(std::io::Error::other("in use"));
        assert_eq!(adopt_old_with(dir, refuse), old);
    }
}
