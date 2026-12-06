use std::{
    fs::{self, File, OpenOptions},
    io::{self, Seek},
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

use crate::download::{disk_error, now};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSettings {
    pub directory: PathBuf,
    pub auto_backup: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Manual,
    Automatic,
    BeforeRestore,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    created: u64,
    kind: Kind,
    note: String,
    source: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    version: u32,
    bytes: u64,
    #[serde(flatten)]
    metadata: Metadata,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub settings: Option<SaveSettings>,
    pub directory: PathBuf,
    pub game_linked: bool,
    pub snapshots: Vec<Snapshot>,
}

fn named(version: u32) -> String {
    format!("v{version:04}.zip")
}

fn version_from_name(name: &str) -> Option<u32> {
    let version = name.strip_prefix('v')?.strip_suffix(".zip")?.parse().ok()?;
    (version != 0 && named(version) == name).then_some(version)
}

fn archives(folder: &Path) -> Result<Vec<(u32, PathBuf)>, String> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(disk_error(error)),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry.map_err(disk_error)?;
        if let Some(version) = entry.file_name().to_str().and_then(version_from_name) {
            found.push((version, entry.path()));
        }
    }
    found.sort_unstable_by_key(|(version, _)| std::cmp::Reverse(*version));
    Ok(found)
}

pub fn list(folder: &Path) -> Result<Vec<Snapshot>, String> {
    let mut snapshots = Vec::new();
    for (version, path) in archives(folder)? {
        let Ok((archive, metadata)) = open_snapshot(&path) else {
            continue;
        };
        snapshots.push(Snapshot {
            version,
            bytes: archive.into_inner().metadata().map_err(disk_error)?.len(),
            metadata,
        });
    }
    Ok(snapshots)
}

fn open_snapshot(path: &Path) -> Result<(ZipArchive<File>, Metadata), String> {
    let info = fs::symlink_metadata(path).map_err(disk_error)?;
    if !info.is_file() || is_link(&info) {
        return Err("备份文件不可用。".into());
    }
    let file = File::open(path).map_err(disk_error)?;
    let archive = ZipArchive::new(file).map_err(|_| "备份已损坏，无法打开。")?;
    let metadata = serde_json::from_slice(archive.comment()).map_err(|_| "无法读取备份信息。")?;
    Ok((archive, metadata))
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 != 0; // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

pub fn checked_source(
    source: &Path,
    install: &Path,
    allow_missing: bool,
) -> Result<PathBuf, String> {
    let resolve = |path: &Path| {
        #[cfg(windows)]
        return dunce::canonicalize(path);
        #[cfg(not(windows))]
        return path.canonicalize();
    };
    let source = match resolve(source) {
        Ok(directory) if directory.is_dir() => directory,
        Err(error) if allow_missing && error.kind() == io::ErrorKind::NotFound => {
            let parent = source.parent().ok_or("找不到存档目录，请重新选择。")?;
            let name = source.file_name().ok_or("找不到存档目录，请重新选择。")?;
            let parent = resolve(parent).map_err(disk_error)?;
            if !parent.is_dir() {
                return Err("找不到存档目录，请重新选择。".into());
            }
            parent.join(name)
        }
        _ => return Err("找不到存档目录，请重新选择。".into()),
    };
    let install = resolve(install).map_err(disk_error)?;
    if source.parent().is_none() || source.starts_with(&install) || install.starts_with(&source) {
        return Err("请选择 TrainerDock 安装目录之外的游戏存档目录。".into());
    }
    Ok(source)
}

fn lock_folder(folder: &Path) -> Result<File, String> {
    fs::create_dir_all(folder).map_err(disk_error)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    options.open(folder.join(".lock")).map_err(|error| {
        if error.raw_os_error() == Some(32) {
            "已有存档操作正在执行，请稍候。".into()
        } else {
            disk_error(error)
        }
    })
}

fn archive_directory<W: io::Write + Seek>(
    zip: &mut ZipWriter<W>,
    root: &Path,
    current: &Path,
) -> Result<(), String> {
    for item in fs::read_dir(current).map_err(disk_error)? {
        let item = item.map_err(disk_error)?;
        let path = item.path();
        let info = fs::symlink_metadata(&path).map_err(disk_error)?;
        if is_link(&info) {
            return Err("存档目录包含链接或云端占位文件，请先将文件完整保存在本机。".into());
        }
        let relative = path.strip_prefix(root).map_err(disk_error)?;
        let name = relative
            .to_str()
            .ok_or("存档包含无法识别的文件名。")?
            .replace('\\', "/");
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        if info.is_dir() {
            zip.add_directory(format!("{name}/"), options)
                .map_err(disk_error)?;
            archive_directory(zip, root, &path)?;
        } else if info.is_file() {
            let mut input = File::open(&path).map_err(disk_error)?;
            zip.start_file(name, options.large_file(info.len() >= u64::from(u32::MAX)))
                .map_err(disk_error)?;
            if io::copy(&mut input, zip).map_err(disk_error)? != info.len()
                || input.metadata().map_err(disk_error)?.modified().ok() != info.modified().ok()
            {
                return Err("备份时有存档文件发生变化，请关闭游戏后再试。".into());
            }
        } else {
            return Err("存档目录包含无法备份的文件类型。".into());
        }
    }
    Ok(())
}

fn create_locked(folder: &Path, source: &Path, kind: Kind, note: &str) -> Result<Snapshot, String> {
    let version = archives(folder)?
        .first()
        .map_or(0, |(version, _)| *version)
        .checked_add(1)
        .ok_or("备份编号已用完。")?;
    let metadata = Metadata {
        created: now(),
        kind,
        note: note.trim().chars().take(120).collect(),
        source: source.to_owned(),
    };
    let mut temp = tempfile::NamedTempFile::new_in(folder).map_err(disk_error)?;
    let mut zip = ZipWriter::new(temp.as_file_mut());
    zip.set_comment(serde_json::to_string(&metadata).map_err(disk_error)?);
    archive_directory(&mut zip, source, source)?;
    zip.finish()
        .map_err(disk_error)?
        .sync_all()
        .map_err(disk_error)?;
    let bytes = temp.as_file().metadata().map_err(disk_error)?.len();
    temp.persist_noclobber(folder.join(named(version)))
        .map_err(disk_error)?;
    Ok(Snapshot {
        version,
        bytes,
        metadata,
    })
}

pub fn create(folder: &Path, source: &Path, kind: Kind, note: &str) -> Result<Snapshot, String> {
    let _lock = lock_folder(folder)?;
    create_locked(folder, source, kind, note)
}

fn safe_path(name: &str) -> bool {
    name.trim_end_matches('/').split('/').all(|part| {
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        !part.is_empty()
            && !part.ends_with([' ', '.'])
            && !part
                .chars()
                .any(|c| c.is_control() || "\\:*?\"<>|".contains(c))
            && !matches!(
                stem.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            )
            && !["COM", "LPT"].into_iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|digit| {
                    matches!(
                        digit,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            })
    })
}

fn stage_archive(archive: &mut ZipArchive<File>, destination: &Path) -> Result<(), String> {
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(disk_error)?;
        let relative = entry
            .enclosed_name()
            .filter(|path| {
                path.components()
                    .all(|part| matches!(part, Component::Normal(_)))
            })
            .ok_or("备份中包含无效的文件路径。")?;
        if entry.is_symlink() || !safe_path(entry.name()) {
            return Err("备份中包含无效的存档项目。".into());
        }
        let target = destination.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(disk_error)?;
        } else {
            fs::create_dir_all(target.parent().ok_or("无效的存档目录。")?).map_err(disk_error)?;
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .map_err(disk_error)?;
            if io::copy(&mut entry, &mut output).map_err(disk_error)? != entry.size() {
                return Err("备份校验失败。".into());
            }
            output.sync_all().map_err(disk_error)?;
        }
    }
    Ok(())
}

pub fn restore(
    folder: &Path,
    source: &Path,
    version: u32,
    verify_game_closed: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let _lock = lock_folder(folder)?;
    let (mut archive, metadata) = open_snapshot(&folder.join(named(version)))?;
    if source != metadata.source {
        return Err("先前备份来自另一个存档目录，请先选回该目录。".into());
    }
    let parent = source.parent().ok_or("请选择具体的存档文件夹。")?;
    let staging = tempfile::Builder::new()
        .prefix(".trainerdock-restore-")
        .tempdir_in(parent)
        .map_err(disk_error)?;
    let replacement = staging.path().join("new");
    let original = staging.path().join("previous");
    fs::create_dir(&replacement).map_err(disk_error)?;
    stage_archive(&mut archive, &replacement)?;
    verify_game_closed()?;
    // An interrupted directory swap can leave the selected path temporarily absent.
    if !source.try_exists().map_err(disk_error)? {
        fs::rename(&replacement, source).map_err(disk_error)?;
        return Ok(());
    }
    let safety = create_locked(
        folder,
        source,
        Kind::BeforeRestore,
        &format!("恢复 v{version:04} 前"),
    )?;
    verify_game_closed()?;

    fs::rename(source, &original).map_err(disk_error)?;
    if let Err(error) = fs::rename(&replacement, source) {
        if fs::rename(&original, source).is_err() {
            let kept = staging.keep();
            return Err(format!(
                "存档未替换。原存档保留在 {}，保护快照为 v{:04}。",
                kept.join("previous").display(),
                safety.version
            ));
        }
        return Err(disk_error(error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_exact_contents_and_preserves_the_current_save() {
        let work = tempfile::tempdir().unwrap();
        let source = work.path().join("saves");
        let backups = work.path().join("games/42");
        fs::create_dir_all(source.join("empty-slot")).unwrap();
        fs::write(source.join("current.dat"), b"snapshot-one").unwrap();

        let first = create(&backups, &source, Kind::Manual, "before boss").unwrap();
        assert_eq!(first.version, 1);
        assert!(backups.join("v0001.zip").is_file());

        fs::write(source.join("current.dat"), b"updated save").unwrap();
        fs::write(source.join("new-slot.dat"), b"created later").unwrap();
        restore(&backups, &source, 1, || Ok(())).unwrap();
        let snapshots = list(&backups).unwrap();
        assert_eq!(snapshots[0].version, 2);
        assert!(matches!(snapshots[0].metadata.kind, Kind::BeforeRestore));
        assert_eq!(
            fs::read(source.join("current.dat")).unwrap(),
            b"snapshot-one"
        );
        assert!(source.join("empty-slot").is_dir());
        assert!(!source.join("new-slot.dat").exists());

        restore(&backups, &source, 2, || Ok(())).unwrap();
        assert_eq!(
            fs::read(source.join("current.dat")).unwrap(),
            b"updated save"
        );
        assert_eq!(
            fs::read(source.join("new-slot.dat")).unwrap(),
            b"created later"
        );
        fs::rename(&source, work.path().join("interrupted-swap")).unwrap();
        restore(&backups, &source, 2, || Ok(())).unwrap();
        assert_eq!(
            fs::read(source.join("current.dat")).unwrap(),
            b"updated save"
        );
        assert_eq!(
            list(&backups)
                .unwrap()
                .iter()
                .map(|save| save.version)
                .collect::<Vec<_>>(),
            [3, 2, 1]
        );
    }

    #[test]
    fn refuses_restore_on_bad_archive_or_running_game() {
        let work = tempfile::tempdir().unwrap();
        let source = work.path().join("saves");
        let backups = work.path().join("games/19");
        let file = source.join("slot.dat");
        fs::create_dir(&source).unwrap();
        fs::write(&file, b"saved earlier").unwrap();
        create(&backups, &source, Kind::Manual, "").unwrap();
        fs::write(&file, b"keep me").unwrap();

        assert!(restore(&backups, &source, 1, || Err("游戏正在运行".into())).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"keep me");
        fs::write(backups.join(named(1)), b"bad zip").unwrap();
        assert!(restore(&backups, &source, 1, || Ok(())).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"keep me");
        assert_eq!(
            create(&backups, &source, Kind::Automatic, "")
                .unwrap()
                .version,
            2
        );
    }

    #[test]
    fn rejects_a_zip_entry_that_would_leave_the_staging_directory() {
        let work = tempfile::tempdir().unwrap();
        let path = work.path().join("bad.zip");
        let mut archive = ZipWriter::new(File::create(&path).unwrap());
        archive
            .start_file("../escape.dat", SimpleFileOptions::default())
            .unwrap();
        drop(archive.finish().unwrap());
        let mut archive = ZipArchive::new(File::open(path).unwrap()).unwrap();
        let destination = work.path().join("stage");
        fs::create_dir(&destination).unwrap();
        assert!(stage_archive(&mut archive, &destination).is_err());
        assert!(!work.path().join("escape.dat").exists());
    }
}
