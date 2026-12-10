//! The secret key of the sandbox: 32 bytes in a file with mode 0600, made on first use. It never leaves the file: the
//! tool prints only the public endpoint ID.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

use anyhow::{Context, Result, bail};
use iroh::SecretKey;

/// Read the key, or make it if the file does not exist. Two processes that start at the same time get the same key: the
/// new key goes to a temporary file, then a hard link (which never replaces a file) makes it the key.
pub fn load_or_create(path: &Path) -> Result<SecretKey> {
    if let Some(key) = read(path)? {
        return Ok(key);
    }
    if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        make_private_dir(dir)?;
    }
    let key = SecretKey::generate();
    let temporary = path.with_file_name(format!(
        ".{}.{}.new",
        path.file_name().and_then(|name| name.to_str()).unwrap_or("key"),
        std::process::id()
    ));
    write_private(&temporary, &key.to_bytes())?;
    let linked = fs::hard_link(&temporary, path);
    let _ = fs::remove_file(&temporary);
    match linked {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        // A file system with no hard links: create the file itself (create_new never replaces one).
        Err(_) => match write_private(path, &key.to_bytes()) {
            Ok(()) => {}
            Err(error) if error.downcast_ref::<std::io::Error>().is_some_and(|e| e.kind() == ErrorKind::AlreadyExists) => {}
            Err(error) => return Err(error),
        },
    }
    read(path)?.with_context(|| format!("the key file {} was not made", path.display()))
}

fn read(path: &Path) -> Result<Option<SecretKey>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("cannot read the key file {}", path.display())),
    };
    check_private(path)?;
    let Ok(bytes) = <[u8; 32]>::try_from(bytes.as_slice()) else {
        bail!("the key file {} is not a key (not 32 bytes)", path.display());
    };
    Ok(Some(SecretKey::from_bytes(&bytes)))
}

#[cfg(unix)]
fn check_private(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path)?.permissions().mode();
    if mode & 0o077 != 0 {
        bail!("the key file {} can be read by others (mode {:o}); it must be 0600", path.display(), mode & 0o777);
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_private(_path: &Path) -> Result<()> {
    Ok(())
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn make_private_dir(dir: &Path) -> Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).with_context(|| format!("cannot make the folder {}", dir.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sand-iroh-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_key_is_made_once_and_kept() {
        let dir = folder("key");
        let path = dir.join("iroh").join("key");
        let first = load_or_create(&path).unwrap();
        let second = load_or_create(&path).unwrap();
        assert_eq!(first.public(), second.public());
        assert_eq!(fs::read(&path).unwrap().len(), 32);
        // No temporary file stays.
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parallel_first_uses_get_one_key() {
        let dir = folder("race");
        let path = dir.join("key");
        let ids: Vec<_> = (0..8)
            .map(|_| {
                let path = path.clone();
                std::thread::spawn(move || load_or_create(&path).unwrap().public())
            })
            .map(|thread| thread.join().unwrap())
            .collect();
        assert!(ids.iter().all(|id| *id == ids[0]));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_is_not_a_key_is_refused() {
        let dir = folder("bad");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("key");
        write_private(&path, b"short").unwrap();
        assert!(load_or_create(&path).unwrap_err().to_string().contains("not 32 bytes"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_key_that_others_can_read_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = folder("open");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("key");
        write_private(&path, &[9u8; 32]).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load_or_create(&path).unwrap_err().to_string().contains("0600"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
