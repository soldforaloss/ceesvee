//! Crash-safe file writes (F03): stage the output in a temporary file inside
//! the destination directory, flush + fsync it, optionally keep a `.bak` copy
//! of the previous destination, then atomically swap the staging file into
//! place. Any failure or cancellation before the swap leaves the destination
//! byte-for-byte untouched and removes the staging file.

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::dto::BackupPolicy;
use crate::error::{AppError, AppResult};

/// Write `dest` atomically: `write` streams into a staging file in the same
/// directory (same filesystem, so the final rename is atomic), which is
/// fsynced and then swapped in. Returns whatever `write` returns (bytes).
pub fn atomic_write(
    dest: &Path,
    backup: BackupPolicy,
    write: impl FnOnce(&mut File) -> AppResult<u64>,
) -> AppResult<u64> {
    let mut writer = AtomicWriter::create(dest, backup)?;

    // Stream the content. On any error (I/O, encoding, cancellation) the
    // writer's drop removes the staging file and the destination has not
    // been touched.
    let bytes = write(writer.file_mut())?;

    writer.commit()?;
    Ok(bytes)
}

/// The staging half of an atomic write, for PUSH-style producers (streaming
/// sinks) that receive their data over multiple calls instead of inside one
/// closure. [`atomic_write`] is a thin wrapper around this. Dropping the
/// writer without [`AtomicWriter::commit`] removes the staging file and
/// leaves the destination byte-for-byte untouched.
pub struct AtomicWriter {
    staging: tempfile::NamedTempFile,
    dest: PathBuf,
    backup: BackupPolicy,
    prior: Option<FileVersion>,
}

impl AtomicWriter {
    /// Open a staging file next to `dest` (same directory, same filesystem,
    /// so the final rename is atomic).
    pub fn create(dest: &Path, backup: BackupPolicy) -> AppResult<AtomicWriter> {
        let dir = dest
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| AppError::invalid("destination has no parent directory"))?;
        let prior = version(dest)?;

        let staging = tempfile::Builder::new()
            .prefix(".ceesvee-save-")
            .suffix(".tmp")
            .tempfile_in(dir)?;
        Ok(AtomicWriter {
            staging,
            dest: dest.to_path_buf(),
            backup,
            prior,
        })
    }

    /// The staging file to stream content into.
    pub fn file_mut(&mut self) -> &mut File {
        self.staging.as_file_mut()
    }

    /// Flush + fsync the staging file, take the backup copy when requested,
    /// and atomically swap the staging file into place.
    pub fn commit(self) -> AppResult<()> {
        self.commit_checked(|| Ok(()))
    }

    pub(crate) fn destination(&self) -> &Path {
        &self.dest
    }

    pub(crate) fn commit_checked(mut self, check: impl FnOnce() -> AppResult<()>) -> AppResult<()> {
        let backup = self.prepare()?;
        check()?;
        self.check_destination()?;
        if let Some(backup) = backup {
            backup.persist()?;
        }
        self.persist()
    }

    fn check_destination(&self) -> AppResult<()> {
        if version(&self.dest)? != self.prior {
            return Err(AppError::invalid(format!(
                "{} changed while saving. Choose another destination or reload the file.",
                self.dest.display()
            )));
        }
        Ok(())
    }

    /// Prepare both writes without publishing either destination yet.
    fn prepare(&mut self) -> AppResult<Option<AtomicWriter>> {
        self.check_destination()?;
        // A tempfile starts private (0600). Keep a shared file's permission
        // bits on replacement, without carrying over setuid/setgid bits.
        #[cfg(unix)]
        let permissions = match self.dest.symlink_metadata() {
            Ok(meta) => meta.is_file().then(|| meta.permissions()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let sync = |file: &mut File| -> AppResult<()> {
            file.flush()?;
            #[cfg(unix)]
            if let Some(mode) = &permissions {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(std::fs::Permissions::from_mode(mode.mode() & 0o777))?;
            }
            // Push bytes to storage before the atomic swap.
            file.sync_all()?;
            Ok(())
        };
        sync(self.file_mut())?;

        if self.backup == BackupPolicy::Single && self.dest.try_exists()? {
            // Stage the backup too: writing through an existing .bak link
            // would truncate its target, possibly the original file itself.
            let mut original = crate::util::regular_file(&self.dest)?;
            let mut backup = Self::create(&bak_path(&self.dest), BackupPolicy::None)?;
            std::io::copy(&mut original, backup.file_mut())?;
            // Never grant access according to an unrelated, older .bak.
            sync(backup.file_mut())?;
            return Ok(Some(backup));
        }
        Ok(None)
    }

    fn persist(self) -> AppResult<()> {
        self.check_destination()?;
        if self.prior.is_some() {
            self.staging.persist(&self.dest)
        } else {
            self.staging.persist_noclobber(&self.dest)
        }
        .map_err(|e| AppError::Io(e.error))?;
        Ok(())
    }
}

/// A split export includes every part, manifest and requested backup. Keep
/// closed temp paths so large splits do not exhaust Linux file descriptors.
#[derive(Default)]
pub(crate) struct ExportSet(Vec<StagedFile>);

struct StagedFile {
    dest: PathBuf,
    staging: tempfile::TempPath,
    prior: Option<FileVersion>,
}

#[derive(PartialEq)]
struct FileVersion {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    inode: u64,
}

// Refuse special files and detect replacements while staging or rolling back.
fn version(path: &Path) -> AppResult<Option<FileVersion>> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(Some(FileVersion {
            len: meta.len(),
            modified: meta.modified().ok(),
            #[cfg(unix)]
            inode: std::os::unix::fs::MetadataExt::ino(&meta),
        })),
        Ok(_) => Err(AppError::invalid(format!(
            "cannot replace {} because it is not a regular file",
            path.display()
        ))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

impl ExportSet {
    pub(crate) fn stage(&mut self, mut writer: AtomicWriter) -> AppResult<()> {
        if let Some(backup) = writer.prepare()? {
            self.0.push(StagedFile {
                prior: backup.prior,
                dest: backup.dest,
                staging: backup.staging.into_temp_path(),
            });
        }
        self.0.push(StagedFile {
            prior: writer.prior,
            dest: writer.dest,
            staging: writer.staging.into_temp_path(),
        });
        Ok(())
    }

    /// Publish the completed set. Restore earlier parts on an error or
    /// cancellation. Each rename is atomic, but the set is not crash-atomic.
    pub(crate) fn commit(self, ctx: &crate::job::JobCtx) -> AppResult<()> {
        let Some(first) = self.0.first() else {
            return ctx.check();
        };
        let dir = first.dest.parent().expect("validated by AtomicWriter");
        let rollback = tempfile::Builder::new()
            .prefix(".ceesvee-export-")
            .tempdir_in(dir)?;
        let mut committed = Vec::with_capacity(self.0.len());
        let result = (|| -> AppResult<()> {
            for (i, output) in self.0.into_iter().enumerate() {
                ctx.check()?;
                let path = output.dest;
                if version(&path)? != output.prior {
                    return Err(AppError::invalid(format!(
                        "{} changed during the export",
                        path.display()
                    )));
                }
                let installed = version(&output.staging)?;
                let prior = if output.prior.is_some() {
                    // A hard link retains the original without duplicating
                    // potentially large files. Fall back on other filesystems.
                    let saved = rollback.path().join(i.to_string());
                    if std::fs::hard_link(&path, &saved).is_err() {
                        std::fs::copy(&path, &saved)?;
                    }
                    output.staging.persist(&path).map_err(|e| e.error)?;
                    Some(saved)
                } else {
                    output
                        .staging
                        .persist_noclobber(&path)
                        .map_err(|e| e.error)?;
                    None
                };
                committed.push((path, prior, installed));
            }
            Ok(())
        })();
        if let Err(error) = &result {
            let mut failed = false;
            for (path, prior, installed) in committed.into_iter().rev() {
                if !matches!(version(&path), Ok(current) if current == installed) {
                    failed = true;
                    continue;
                }
                let restored = match prior {
                    Some(saved) => std::fs::rename(saved, path),
                    None => std::fs::remove_file(path),
                };
                failed |= restored.is_err();
            }
            if failed {
                return Err(AppError::Other(format!(
                    "{error}. Could not restore all outputs. Recovery files are in {}",
                    rollback.keep().display()
                )));
            }
        }
        result
    }
}

/// `data.csv` -> `data.csv.bak`, next to the destination.
pub fn bak_path(dest: &Path) -> PathBuf {
    let mut name = dest.file_name().unwrap_or_default().to_os_string();
    name.push(".bak");
    dest.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_stray_temp_files(dir: &Path) -> bool {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .all(|e| !e.file_name().to_string_lossy().contains(".ceesvee-save-"))
    }

    #[test]
    fn publishing_a_set_restores_parts_and_backups_on_a_late_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("part-1.csv");
        let second = dir.path().join("part-2.csv");
        let third = dir.path().join("part-3.csv");
        let backup = bak_path(&first);
        std::fs::write(&first, b"old").unwrap();
        std::fs::write(&backup, b"older").unwrap();

        let mut set = ExportSet::default();
        for path in [&first, &second, &third] {
            let mut writer = AtomicWriter::create(path, BackupPolicy::Single).unwrap();
            writer.file_mut().write_all(b"new").unwrap();
            set.stage(writer).unwrap();
        }
        assert_eq!(std::fs::read(&first).unwrap(), b"old");
        assert_eq!(std::fs::read(&backup).unwrap(), b"older");
        assert!(!second.exists());

        // Another writer claims a later target before publication.
        std::fs::write(&third, b"unrelated").unwrap();
        let registry = crate::job::JobRegistry::default();
        let ctx = registry.begin("export", None, |_| {});
        assert!(set.commit(&ctx).is_err());
        assert_eq!(std::fs::read(&first).unwrap(), b"old");
        assert_eq!(std::fs::read(&backup).unwrap(), b"older");
        assert!(!second.exists());
        assert_eq!(std::fs::read(&third).unwrap(), b"unrelated");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn publishing_a_set_preserves_successful_overwrite_and_backup_behavior() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out.csv");
        let backup = bak_path(&path);
        std::fs::write(&path, b"old").unwrap();
        std::fs::write(&backup, b"older").unwrap();
        let mut writer = AtomicWriter::create(&path, BackupPolicy::Single).unwrap();
        writer.file_mut().write_all(b"new").unwrap();
        let mut set = ExportSet::default();
        set.stage(writer).unwrap();
        let registry = crate::job::JobRegistry::default();
        set.commit(&registry.begin("export", None, |_| {})).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(std::fs::read(&backup).unwrap(), b"old");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_concurrent_writer_cannot_be_overwritten_during_staging() {
        for existing in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let dest = dir.path().join("shared.csv");
            if existing {
                std::fs::write(&dest, b"original").unwrap();
            }
            let mut writer = AtomicWriter::create(&dest, BackupPolicy::Single).unwrap();
            writer.file_mut().write_all(b"pending").unwrap();
            std::fs::write(&dest, b"another writer").unwrap();
            assert!(writer.commit().is_err());
            assert_eq!(std::fs::read(&dest).unwrap(), b"another writer");
            assert!(!bak_path(&dest).exists());
            assert!(no_stray_temp_files(dir.path()));
        }
    }

    #[test]
    fn non_regular_destinations_are_rejected_before_staging() {
        let dir = tempfile::tempdir().unwrap();
        assert!(AtomicWriter::create(dir.path(), BackupPolicy::Single).is_err());
        #[cfg(unix)]
        {
            let link = dir.path().join("shared.csv");
            std::os::unix::fs::symlink("/dev/null", &link).unwrap();
            assert!(AtomicWriter::create(&link, BackupPolicy::Single).is_err());
            assert!(link.is_symlink());
        }
    }

    #[test]
    fn writes_new_file_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        let bytes = atomic_write(&dest, BackupPolicy::None, |f| {
            f.write_all(b"a,b\n1,2\n")?;
            Ok(8)
        })
        .unwrap();
        assert_eq!(bytes, 8);
        assert_eq!(std::fs::read(&dest).unwrap(), b"a,b\n1,2\n");
        assert!(no_stray_temp_files(dir.path()));
    }

    #[test]
    fn replaces_existing_destination() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        std::fs::write(&dest, b"old").unwrap();
        atomic_write(&dest, BackupPolicy::None, |f| {
            f.write_all(b"new")?;
            Ok(3)
        })
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        assert!(!bak_path(&dest).exists(), "no backup was requested");
    }

    #[test]
    fn injected_failure_leaves_destination_untouched_and_no_temp() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        std::fs::write(&dest, b"precious").unwrap();

        let result = atomic_write(&dest, BackupPolicy::None, |f| {
            // Write a partial chunk, then fail (as a disk-full or an
            // unmappable-character error would).
            f.write_all(b"partial garbage")?;
            Err(AppError::invalid("injected failure"))
        });
        assert!(result.is_err());
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            b"precious",
            "destination must be untouched after a failed write"
        );
        assert!(
            no_stray_temp_files(dir.path()),
            "failed staging files must be cleaned up"
        );
    }

    #[test]
    fn cancellation_removes_the_staging_file() {
        // Cancellation surfaces as Err(Cancelled) from the write closure —
        // identical cleanup path to any other failure.
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        let result = atomic_write(&dest, BackupPolicy::None, |f| {
            f.write_all(b"half a file")?;
            Err(AppError::Cancelled)
        });
        assert!(matches!(result, Err(AppError::Cancelled)));
        assert!(
            !dest.exists(),
            "cancelled first save must not create the file"
        );
        assert!(no_stray_temp_files(dir.path()));
    }

    #[test]
    fn single_backup_policy_keeps_prior_contents() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        std::fs::write(&dest, b"version-1").unwrap();

        atomic_write(&dest, BackupPolicy::Single, |f| {
            f.write_all(b"version-2")?;
            Ok(9)
        })
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"version-2");
        assert_eq!(std::fs::read(bak_path(&dest)).unwrap(), b"version-1");

        // A second save rolls the backup forward to version-2.
        atomic_write(&dest, BackupPolicy::Single, |f| {
            f.write_all(b"version-3")?;
            Ok(9)
        })
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"version-3");
        assert_eq!(std::fs::read(bak_path(&dest)).unwrap(), b"version-2");
    }

    #[test]
    fn replacing_a_linked_backup_cannot_overwrite_an_unrelated_file() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        let other = dir.path().join("other.csv");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::write(&other, b"unrelated").unwrap();
        std::fs::hard_link(&other, bak_path(&dest)).unwrap();
        atomic_write(&dest, BackupPolicy::Single, |file| {
            file.write_all(b"new")?;
            Ok(3)
        })
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        assert_eq!(std::fs::read(bak_path(&dest)).unwrap(), b"old");
        assert_eq!(std::fs::read(other).unwrap(), b"unrelated");
        assert!(no_stray_temp_files(dir.path()));
    }

    #[cfg(unix)]
    #[test]
    fn backups_do_not_inherit_a_more_permissive_previous_backup_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("private.csv");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600)).unwrap();
        let backup = bak_path(&dest);
        std::fs::write(&backup, b"public").unwrap();
        std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o644)).unwrap();
        atomic_write(&dest, BackupPolicy::Single, |file| {
            file.write_all(b"new")?;
            Ok(3)
        })
        .unwrap();
        assert_eq!(std::fs::read(&backup).unwrap(), b"old");
        assert_eq!(
            backup.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[cfg(unix)]
    #[test]
    fn replacing_a_shared_csv_preserves_access_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        std::fs::write(&dest, b"old").unwrap();
        std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o640)).unwrap();
        atomic_write(&dest, BackupPolicy::None, |file| {
            file.write_all(b"new")?;
            Ok(3)
        })
        .unwrap();
        assert_eq!(dest.metadata().unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn backup_is_not_created_when_destination_is_new() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("fresh.csv");
        atomic_write(&dest, BackupPolicy::Single, |f| {
            f.write_all(b"x")?;
            Ok(1)
        })
        .unwrap();
        assert!(!bak_path(&dest).exists());
    }

    #[test]
    fn bak_path_appends_to_the_full_name() {
        assert_eq!(
            bak_path(Path::new("C:/data/report.csv"))
                .file_name()
                .unwrap(),
            "report.csv.bak"
        );
    }
}
