//! Protected path ancestry for private sockets, credentials and durable rollback state.
use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use rustix::fs::{FlockOperation, OFlags, flock};

/// Protects path discovery across restarts, not only the final leaf open.
///
/// Root/current-UID owners are trusted. Writable ancestors require the sticky bit;
/// each child is independently required to have a trusted owner, so another UID
/// cannot rename or substitute that child. Same-UID/root mutation is outside C1.
pub(crate) fn private_parent(path: &Path) -> io::Result<()> {
    let rejected = || {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "a folder above the socket or lock is a link, or others can write to it; use a private path with no links",
        )
    };
    let parent = path.parent().ok_or_else(rejected)?;
    if !path.is_absolute() {
        return Err(rejected());
    }
    let uid = rustix::process::geteuid().as_raw();
    let mut current = PathBuf::new();
    for component in parent.components() {
        if matches!(component, Component::ParentDir | Component::CurDir) {
            return Err(rejected());
        }
        current.push(component);
        let metadata = std::fs::symlink_metadata(&current)?;
        if !metadata.is_dir()
            || metadata.file_type().is_symlink()
            || !matches!(metadata.uid(), owner if owner == 0 || owner == uid)
            || (metadata.mode() & 0o022 != 0 && metadata.mode() & 0o1000 == 0)
        {
            return Err(rejected());
        }
    }
    let metadata = std::fs::symlink_metadata(parent)?;
    if metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the folder holding the socket or lock must be yours with mode 0700; run chmod 700 on it, or use another path",
        ));
    }
    Ok(())
}

/// Locks a permanent private file named `kind` in errors, failing with `busy` when it is held.
///
/// The lock lasts as long as the returned file. A file replaced while it was being locked is
/// refused, because two owners could then each hold a lock.
pub(crate) fn private_lock(path: &Path, kind: &str, busy: &'static str) -> io::Result<File> {
    private_parent(path)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits().cast_signed())
        .open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file()
        || opened.uid() != rustix::process::geteuid().as_raw()
        || opened.mode() & 0o077 != 0
        || opened.nlink() != 1
    {
        return Err(io::Error::other(format!(
            "{kind} lock file is not a private file you own; give it your ownership and mode 0600, and never delete it"
        )));
    }
    flock(&file, FlockOperation::NonBlockingLockExclusive).map_err(|error| {
        if error == rustix::io::Errno::WOULDBLOCK {
            io::Error::new(io::ErrorKind::WouldBlock, busy)
        } else {
            error.into()
        }
    })?;
    let named = std::fs::symlink_metadata(path)?;
    if named.dev() != opened.dev() || named.ino() != opened.ino() {
        return Err(io::Error::other(format!(
            "{kind} lock file was replaced while it was being locked; try again"
        )));
    }
    Ok(file)
}
