//! Files and folders as one tar stream, with a safe extraction.
//!
//! The stream holds one top entry with the name `name`: a file, or a folder
//! and the entries below it. The extraction writes into a new stage folder
//! next to the target. Only a complete extraction goes to the target, with one
//! rename. Thus an interrupted transfer never leaves partial data at the target.

use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    File,
    Dir,
}

/// The kind of a path. Follows a symbolic link at the path itself.
pub fn kind_of(path: &Path) -> Result<Kind> {
    let meta = std::fs::metadata(path).with_context(|| format!("cannot read {}", path.display()))?;
    if meta.is_dir() {
        Ok(Kind::Dir)
    } else if meta.is_file() {
        Ok(Kind::File)
    } else {
        bail!("{} is not a file or a folder", path.display())
    }
}

/// A name of one path component: not empty, not "." or "..", no separator.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 255 && name != "." && name != ".." && !name.contains(['/', '\\', '\0'])
}

/// The name of the top entry for a local path.
pub fn name_of(path: &Path) -> Result<String> {
    let full = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let name = full
        .components()
        .rev()
        .find_map(|c| match c {
            Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
            _ => None,
        })
        .ok_or_else(|| anyhow!("{} has no name; give a file or a folder", path.display()))?;
    if !valid_name(&name) {
        bail!("the name {name:?} cannot be copied");
    }
    Ok(name)
}

/// Write `source` into `out` as a tar stream with the top entry `name`.
/// Symbolic links are kept as links. They are not followed.
pub fn pack<W: Write>(source: &Path, name: &str, out: &mut W) -> Result<()> {
    let kind = kind_of(source)?;
    let mut builder = tar::Builder::new(out);
    builder.follow_symlinks(false);
    let result = match kind {
        Kind::Dir => builder.append_dir_all(name, source),
        Kind::File => builder.append_path_with_name(source, name),
    }
    .and_then(|_| builder.finish());
    match result {
        Ok(()) => {
            drop(builder);
            Ok(())
        }
        Err(error) => {
            // A drop of the builder writes the end of the archive. A failed archive must not look complete.
            std::mem::forget(builder);
            Err(anyhow!("cannot read {}: {error}", source.display()))
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Unpacked {
    /// The number of files and folders.
    pub entries: u64,
    /// Links and special files that the extraction did not write.
    pub skipped: u64,
}

/// Check the path of an entry: relative, only normal components, below `name`.
fn check_entry_path(path: &Path, name: &str) -> Result<usize> {
    let mut count = 0;
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                if count == 0 && part != name {
                    bail!("the archive has an entry outside {name:?}: {}", path.display());
                }
                count += 1;
            }
            Component::CurDir if count == 0 => {}
            _ => bail!("the archive has an entry with an unsafe path: {}", path.display()),
        }
    }
    if count == 0 {
        bail!("the archive has an entry with no name");
    }
    Ok(count)
}

/// Extract a tar stream into `stage` (an empty folder). Each entry must be below
/// `name`, and the top entry must be of the kind `kind`. With `allow_links`
/// false, symbolic and hard links are not written: they are counted in `skipped`.
pub fn unpack<R: Read>(input: R, name: &str, kind: Kind, stage: &Path, allow_links: bool) -> Result<Unpacked> {
    let mut archive = tar::Archive::new(input);
    archive.set_overwrite(false);
    let mut result = Unpacked::default();
    let mut top = false;
    for entry in archive.entries().context("the archive is not valid")? {
        let mut entry = entry.context("the archive is not complete or not valid")?;
        let path = entry.path().context("an entry has a path that is not valid")?.into_owned();
        let depth = check_entry_path(&path, name)?;
        let kind_of_entry = entry.header().entry_type();
        if depth == 1 {
            let matches = match kind {
                Kind::File => kind_of_entry.is_file(),
                Kind::Dir => kind_of_entry.is_dir(),
            };
            if !matches || top {
                bail!("the top entry of the archive is not the expected {kind:?}");
            }
            top = true;
        } else if kind == Kind::File || !top {
            bail!("the archive has an entry outside {name:?}: {}", path.display());
        }
        if kind_of_entry.is_symlink() || kind_of_entry.is_hard_link() {
            if !allow_links {
                result.skipped += 1;
                continue;
            }
        } else if !kind_of_entry.is_file() && !kind_of_entry.is_dir() {
            result.skipped += 1;
            continue;
        }
        let written = entry
            .unpack_in(stage)
            .with_context(|| format!("cannot write {}", path.display()))?;
        if !written {
            bail!("the archive has an entry outside the target: {}", path.display());
        }
        result.entries += 1;
    }
    if !top {
        bail!("the archive does not have {name:?}");
    }
    // Read to the end: an error of the source after the last entry is an error of the transfer.
    io::copy(&mut archive.into_inner(), &mut io::sink()).context("the transfer did not complete")?;
    Ok(result)
}

/// The final path of a copy: in `dest` if `dest` is a folder, else `dest` itself.
/// A folder never replaces an existing path, and nothing replaces a folder.
/// A file replaces a file.
pub fn target(dest: &Path, name: &str, kind: Kind) -> Result<PathBuf> {
    let path = if dest.is_dir() {
        dest.join(name)
    } else {
        let parent = parent_of(dest);
        if !parent.is_dir() {
            bail!("the folder {} does not exist", parent.display());
        }
        dest.to_path_buf()
    };
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.is_dir() {
            bail!("{} exists and is a folder; remove it first, or give a different target", path.display());
        }
        if kind == Kind::Dir {
            bail!("{} exists; remove it first, or give a different target", path.display());
        }
    }
    Ok(path)
}

fn parent_of(path: &Path) -> PathBuf {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

/// A new, empty folder next to the target. A drop removes it with all its content.
pub struct Stage {
    path: PathBuf,
}

impl Stage {
    pub fn next_to(target: &Path) -> Result<Stage> {
        let parent = parent_of(target);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = parent.join(format!(".sand-cp-{}-{nanos:x}", std::process::id()));
        std::fs::create_dir(&path).with_context(|| format!("cannot make a folder in {}", parent.display()))?;
        Ok(Stage { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Move the top entry to the target.
    pub fn commit(self, name: &str, target: &Path) -> Result<()> {
        std::fs::rename(self.path.join(name), target).with_context(|| format!("cannot write {}", target.display()))?;
        Ok(())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.path).ok();
    }
}

/// Count the bytes that go through a reader or a writer.
pub struct Counter<T> {
    pub inner: T,
    pub bytes: u64,
}

impl<T> Counter<T> {
    pub fn new(inner: T) -> Self {
        Counter { inner, bytes: 0 }
    }
}

impl<T: Read> Read for Counter<T> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buf)?;
        self.bytes += count as u64;
        Ok(count)
    }
}

impl<T: Write> Write for Counter<T> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let count = self.inner.write(buf)?;
        self.bytes += count as u64;
        Ok(count)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("sand-link-test-{label}-{}-{:?}", std::process::id(), std::thread::current().id()));
        std::fs::remove_dir_all(&path).ok();
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn header(path: &str, kind: tar::EntryType, size: u64) -> tar::Header {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(kind);
        header.set_size(size);
        header.set_mode(0o644);
        // set_path refuses "..": write the bytes directly, as a hostile archive does.
        let bytes = path.as_bytes();
        header.as_old_mut().name[..bytes.len()].copy_from_slice(bytes);
        header.set_cksum();
        header
    }

    fn archive(entries: &[(&str, tar::EntryType, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (path, kind, data) in entries {
            let mut h = header(path, *kind, data.len() as u64);
            if *kind == tar::EntryType::Symlink {
                h.set_size(0);
                h.set_link_name("/etc/passwd").unwrap();
                h.set_cksum();
                builder.append(&h, io::empty()).unwrap();
            } else {
                builder.append(&h, *data).unwrap();
            }
        }
        builder.into_inner().unwrap()
    }

    #[test]
    fn a_folder_with_binary_and_empty_files_goes_through() {
        let source = temp("pack-src").join("data");
        std::fs::create_dir_all(source.join("sub/empty-dir")).unwrap();
        let binary: Vec<u8> = (0..=255u8).cycle().take(300_000).collect();
        std::fs::write(source.join("sub/binary.bin"), &binary).unwrap();
        std::fs::write(source.join("empty.txt"), b"").unwrap();
        let mut stream = Vec::new();
        pack(&source, "data", &mut stream).unwrap();

        let dest = temp("pack-dst");
        let final_path = target(&dest, "data", Kind::Dir).unwrap();
        let stage = Stage::next_to(&final_path).unwrap();
        let result = unpack(&stream[..], "data", Kind::Dir, stage.path(), false).unwrap();
        stage.commit("data", &final_path).unwrap();
        assert_eq!(std::fs::read(final_path.join("sub/binary.bin")).unwrap(), binary);
        assert_eq!(std::fs::read(final_path.join("empty.txt")).unwrap(), b"");
        assert!(final_path.join("sub/empty-dir").is_dir());
        assert_eq!(result.skipped, 0);
        // Only the target is left: the stage folder is gone.
        assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 1);
    }

    #[test]
    fn a_path_outside_the_top_entry_is_refused() {
        for path in ["../evil", "other/file", "data/../../evil", "/etc/evil"] {
            let stream = archive(&[("data/", tar::EntryType::Directory, b""), (path, tar::EntryType::Regular, b"x")]);
            let stage = temp("unsafe");
            let error = unpack(&stream[..], "data", Kind::Dir, &stage, false).unwrap_err();
            assert!(error.to_string().contains("outside") || error.to_string().contains("unsafe"), "{path}: {error}");
            assert!(!stage.parent().unwrap().join("evil").exists());
        }
    }

    #[test]
    fn links_are_skipped_on_the_local_side() {
        let stream = archive(&[
            ("data/", tar::EntryType::Directory, b""),
            ("data/link", tar::EntryType::Symlink, b""),
            ("data/file", tar::EntryType::Regular, b"x"),
        ]);
        let stage = temp("links");
        let result = unpack(&stream[..], "data", Kind::Dir, &stage, false).unwrap();
        assert_eq!(result, Unpacked { entries: 2, skipped: 1 });
        assert!(std::fs::symlink_metadata(stage.join("data/link")).is_err());
    }

    #[test]
    fn a_truncated_archive_fails() {
        let source = temp("trunc-src").join("big.bin");
        std::fs::write(&source, vec![7u8; 100_000]).unwrap();
        let mut stream = Vec::new();
        pack(&source, "big.bin", &mut stream).unwrap();
        let stage = temp("trunc");
        assert!(unpack(&stream[..50_000], "big.bin", Kind::File, &stage, false).is_err());
    }

    #[test]
    fn the_kind_of_the_top_entry_must_match() {
        let stream = archive(&[("data", tar::EntryType::Regular, b"x")]);
        assert!(unpack(&stream[..], "data", Kind::Dir, &temp("kind"), false).is_err());
        let stream = archive(&[("data", tar::EntryType::Regular, b"x"), ("data/more", tar::EntryType::Regular, b"y")]);
        assert!(unpack(&stream[..], "data", Kind::File, &temp("kind2"), false).is_err());
    }

    #[test]
    fn a_folder_does_not_replace_or_merge() {
        let dest = temp("target");
        std::fs::create_dir(dest.join("data")).unwrap();
        std::fs::write(dest.join("file"), b"x").unwrap();
        assert!(target(&dest, "data", Kind::Dir).is_err());
        assert!(target(&dest, "data", Kind::File).is_err());
        assert!(target(&dest.join("file"), "data", Kind::Dir).is_err());
        assert_eq!(target(&dest.join("file"), "x", Kind::File).unwrap(), dest.join("file"));
        assert_eq!(target(&dest.join("new"), "x", Kind::File).unwrap(), dest.join("new"));
        assert!(target(&dest.join("no/such/new"), "x", Kind::File).is_err());
    }

    #[test]
    fn names() {
        assert!(valid_name("a.txt"));
        for bad in ["", ".", "..", "a/b", "a\\b"] {
            assert!(!valid_name(bad), "{bad}");
        }
    }
}
