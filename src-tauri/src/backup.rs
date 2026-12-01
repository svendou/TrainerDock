//! Game save backups. Each backup is a ZIP of the user-selected save folder,
//! stored under the app data directory as `backups/<trainer id>/<time>-<kind>.zip`.

use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

use serde::Serialize;

use crate::download::{disk_error, now};

const MAX_BACKUP_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub name: String,
    pub created: u64,
    pub kind: String,
    pub size: u64,
}

pub fn folder(data_dir: &Path, id: u64) -> PathBuf {
    data_dir.join("backups").join(id.to_string())
}

fn parse_name(name: &str) -> Option<(u64, &str)> {
    let stem = name.strip_suffix(".zip")?;
    let (time, kind) = stem.split_once('-')?;
    let kind = match kind {
        "manual" | "auto" | "restore" => kind,
        _ => return None,
    };
    Some((time.parse().ok()?, kind))
}

pub fn list(data_dir: &Path, id: u64) -> Vec<Backup> {
    let mut backups: Vec<Backup> = fs::read_dir(folder(data_dir, id))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let (created, kind) = parse_name(&name)?;
            let kind = kind.to_owned();
            let size = entry.metadata().ok()?.len();
            Some(Backup {
                name,
                created,
                kind,
                size,
            })
        })
        .collect();
    backups.sort_by(|a, b| b.created.cmp(&a.created).then(b.name.cmp(&a.name)));
    backups
}

fn collect(root: &Path, current: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(current).map_err(disk_error)? {
        let entry = entry.map_err(disk_error)?;
        let kind = entry.file_type().map_err(disk_error)?;
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            collect(root, &entry.path(), files)?;
        } else if kind.is_file() {
            files.push(entry.path());
        }
    }
    Ok(())
}

pub fn create(data_dir: &Path, id: u64, source: &Path, kind: &str) -> Result<Backup, String> {
    if !source.is_dir() {
        return Err("存档目录不存在，请重新选择。".into());
    }
    let mut files = Vec::new();
    collect(source, source, &mut files)?;
    if files.is_empty() {
        return Err("存档目录是空的，没有可备份的文件。".into());
    }
    let target_dir = folder(data_dir, id);
    fs::create_dir_all(&target_dir).map_err(disk_error)?;
    let mut created = now();
    let mut name = format!("{created}-{kind}.zip");
    while target_dir.join(&name).exists() {
        created += 1;
        name = format!("{created}-{kind}.zip");
    }
    let temp = tempfile::Builder::new()
        .suffix(".part")
        .tempfile_in(&target_dir)
        .map_err(disk_error)?;
    {
        let mut writer = zip::ZipWriter::new(temp.reopen().map_err(disk_error)?);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .large_file(true);
        let mut total = 0u64;
        let mut buffer = vec![0; 65536];
        for file in &files {
            let relative = file.strip_prefix(source).map_err(disk_error)?;
            let entry_name = relative
                .components()
                .map(|part| part.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            let mut input = fs::File::open(file).map_err(disk_error)?;
            writer
                .start_file(entry_name, options)
                .map_err(|_| "无法写入备份文件。")?;
            loop {
                let count = input.read(&mut buffer).map_err(disk_error)?;
                if count == 0 {
                    break;
                }
                total += count as u64;
                if total > MAX_BACKUP_BYTES {
                    return Err("存档超过 2 GB，已停止备份。".into());
                }
                writer.write_all(&buffer[..count]).map_err(disk_error)?;
            }
        }
        writer.finish().map_err(|_| "无法写入备份文件。")?;
    }
    temp.persist(target_dir.join(&name)).map_err(disk_error)?;
    let size = fs::metadata(target_dir.join(&name))
        .map(|meta| meta.len())
        .unwrap_or_default();
    Ok(Backup {
        name,
        created,
        kind: kind.into(),
        size,
    })
}

fn existing(data_dir: &Path, id: u64, name: &str) -> Result<PathBuf, String> {
    parse_name(name).ok_or("备份名称无效。")?;
    let path = folder(data_dir, id).join(name);
    path.is_file()
        .then_some(path)
        .ok_or_else(|| "这个备份已被删除。".into())
}

/// Restores a backup into the save folder. The current saves are backed up
/// first (kind `restore`) so a restore can always be undone.
pub fn restore(data_dir: &Path, id: u64, name: &str, target: &Path) -> Result<(), String> {
    let path = existing(data_dir, id, name)?;
    if target.is_dir() {
        let _ = create(data_dir, id, target, "restore");
    }
    fs::create_dir_all(target).map_err(disk_error)?;
    crate::download::extract_zip(&path, target).map(|_| ())
}

pub fn delete(data_dir: &Path, id: u64, name: &str) -> Result<(), String> {
    fs::remove_file(existing(data_dir, id, name)?).map_err(disk_error)
}

/// Keeps the newest `keep` automatic backups; manual backups are never pruned.
pub fn prune(data_dir: &Path, id: u64, keep: usize) {
    for backup in list(data_dir, id)
        .into_iter()
        .filter(|backup| backup.kind == "auto")
        .skip(keep)
    {
        let _ = fs::remove_file(folder(data_dir, id).join(backup.name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backs_up_restores_and_prunes() {
        let data = tempfile::tempdir().unwrap();
        let saves = tempfile::tempdir().unwrap();
        fs::create_dir_all(saves.path().join("slot1")).unwrap();
        fs::write(saves.path().join("slot1/save.dat"), b"v1").unwrap();

        let first = create(data.path(), 7, saves.path(), "manual").unwrap();
        assert_eq!(first.kind, "manual");
        fs::write(saves.path().join("slot1/save.dat"), b"v2").unwrap();
        restore(data.path(), 7, &first.name, saves.path()).unwrap();
        assert_eq!(
            fs::read(saves.path().join("slot1/save.dat")).unwrap(),
            b"v1"
        );
        assert!(list(data.path(), 7).iter().any(|b| b.kind == "restore"));

        for _ in 0..3 {
            create(data.path(), 7, saves.path(), "auto").unwrap();
        }
        prune(data.path(), 7, 1);
        let kinds: Vec<_> = list(data.path(), 7).into_iter().map(|b| b.kind).collect();
        assert_eq!(kinds.iter().filter(|k| *k == "auto").count(), 1);
        assert!(kinds.contains(&"manual".to_string()));
        assert!(delete(data.path(), 7, "../x-manual.zip").is_err());
        assert!(parse_name("123-other.zip").is_none());
    }
}
