use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use percent_encoding::percent_decode_str;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::http::header::CONTENT_DISPOSITION;
use tempfile::NamedTempFile;
use tokio::{fs, io::AsyncWriteExt};

use crate::catalog::network_error;

const MAX_BYTES: u64 = 128 * 1024 * 1024;
const MAX_EXTRACTED: u64 = 512 * 1024 * 1024;
pub const RECORD: &str = ".trainerdock.json";
pub const CANCELLED: &str = "已取消下载。";

/// Written next to every completed download so later checks can tell whether
/// the file was removed (for example quarantined by antivirus) or modified.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub name: String,
    pub sha256: String,
    pub size: u64,
    pub source: String,
    pub downloaded_at: u64,
}

pub async fn read_record(folder: &Path) -> Option<Record> {
    let data = fs::read(folder.join(RECORD)).await.ok()?;
    serde_json::from_slice(&data).ok()
}

pub fn disk_error(error: impl std::fmt::Display) -> String {
    format!("无法访问下载目录：{error}")
}

fn has_extension(path: &Path, wanted: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(wanted))
}

async fn non_empty_file(path: &Path) -> bool {
    fs::metadata(path)
        .await
        .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
}

/// Finds the runnable trainer in a version folder. An extracted EXE (directly
/// in the folder or one level below it) wins over the original ZIP archive.
pub async fn find_file(directory: &Path) -> Option<PathBuf> {
    let mut archive = None;
    let mut nested = Vec::new();
    let mut entries = fs::read_dir(directory).await.ok()?;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        let Ok(kind) = entry.file_type().await else {
            continue;
        };
        if kind.is_dir() {
            nested.push(path);
        } else if has_extension(&path, "exe") && non_empty_file(&path).await {
            return Some(path);
        } else if archive.is_none() && has_extension(&path, "zip") && non_empty_file(&path).await {
            archive = Some(path);
        }
    }
    nested.sort();
    for folder in nested {
        let Ok(mut entries) = fs::read_dir(&folder).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if has_extension(&path, "exe") && non_empty_file(&path).await {
                return Some(path);
            }
        }
    }
    archive
}

pub async fn has_downloads(directory: &Path) -> bool {
    let Ok(mut entries) = fs::read_dir(directory).await else {
        return false;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if find_file(&entry.path()).await.is_some() {
            return true;
        }
    }
    false
}

fn file_name(suggested: &str, fallback: &str, extension: &str) -> String {
    let stem = Path::new(suggested)
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| ext.eq_ignore_ascii_case(extension))
        .and_then(|_| suggested.rsplit_once('.').map(|(stem, _)| stem))
        .unwrap_or(fallback);
    let safe: String = stem
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .take(96)
        .collect();
    let safe = safe.trim_matches([' ', '.']);
    let device_name = safe
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(device_name.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            device_name.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        });
    if safe.is_empty() || reserved {
        return format!("FLiNG-trainer.{extension}");
    }
    format!("{safe}.{extension}")
}

fn name_from_headers(value: &str) -> Option<String> {
    let mut regular = None;
    for parameter in value.split(';').skip(1) {
        let Some((name, value)) = parameter.trim().split_once('=') else {
            continue;
        };
        if name.eq_ignore_ascii_case("filename*") {
            if let Some((charset, value)) = value.split_once('\'') {
                if charset.eq_ignore_ascii_case("utf-8") {
                    if let Some((_, encoded)) = value.split_once('\'') {
                        if let Ok(decoded) = percent_decode_str(encoded).decode_utf8() {
                            return Some(decoded.into_owned());
                        }
                    }
                }
            }
        } else if name.eq_ignore_ascii_case("filename") {
            regular = Some(value.trim_matches('"').to_owned());
        }
    }
    regular
}

pub async fn save(
    client: &Client,
    folder: &Path,
    url: &Url,
    display_name: &str,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<PathBuf, String> {
    if let Some(path) = find_file(folder).await {
        return Ok(path);
    }
    let mut response = client
        .get(url.clone())
        .send()
        .await
        .map_err(network_error)?;
    if response.status().is_redirection() {
        return Err("FLiNG 将此文件转到了其他站点，请从来源页面下载。".into());
    }
    response = response.error_for_status().map_err(network_error)?;
    let expected = response.content_length();
    progress(0, expected);
    if expected.is_some_and(|bytes| bytes > MAX_BYTES) {
        return Err("文件超过 128 MB，请从来源页面下载。".into());
    }
    let suggested = response
        .headers()
        .get(CONTENT_DISPOSITION.as_str())
        .and_then(|value| name_from_headers(value.to_str().ok()?))
        .or_else(|| {
            let last = response.url().path_segments()?.next_back()?;
            percent_decode_str(last)
                .decode_utf8()
                .ok()
                .map(|name| name.into_owned())
        })
        .unwrap_or_default();

    // Reject HTML/error pages before writing anything to the download directory.
    let mut initial = Vec::new();
    while initial.len() < 4 {
        let Some(chunk) = response.chunk().await.map_err(network_error)? else {
            return Err("下载内容不完整，请重试。".into());
        };
        initial.extend_from_slice(&chunk);
    }
    let extension = if initial.starts_with(b"MZ") {
        "exe"
    } else if initial.starts_with(b"PK\x03\x04") {
        "zip"
    } else {
        return Err("FLiNG 没有返回 EXE 或 ZIP 文件，请从来源页面下载。".into());
    };
    let mut written = initial.len() as u64;
    if written > MAX_BYTES {
        return Err("文件超过 128 MB，请从来源页面下载。".into());
    }
    fs::create_dir_all(folder).await.map_err(disk_error)?;
    let destination = folder.join(file_name(&suggested, display_name, extension));
    let temp = tempfile::Builder::new()
        .suffix(".part")
        .tempfile_in(folder)
        .map_err(disk_error)?;
    let mut file = fs::File::from_std(temp.reopen().map_err(disk_error)?);
    let mut digest = Sha256::new();
    digest.update(&initial);
    file.write_all(&initial).await.map_err(disk_error)?;
    let mut updated = std::time::Instant::now();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        written += chunk.len() as u64;
        if written > MAX_BYTES {
            return Err("文件超过 128 MB，请从来源页面下载。".into());
        }
        digest.update(&chunk);
        file.write_all(&chunk).await.map_err(disk_error)?;
        if updated.elapsed() >= std::time::Duration::from_millis(120) {
            progress(written, expected);
            updated = std::time::Instant::now();
        }
    }
    if expected.is_some_and(|bytes| bytes != written) {
        return Err("下载大小与服务器返回的信息不符，请重试。".into());
    }
    file.sync_all().await.map_err(disk_error)?;
    drop(file);
    mark_internet_file(&temp, url).await?;
    match temp.persist_noclobber(&destination) {
        Ok(_) => {}
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(disk_error(error)),
    }
    let record = Record {
        name: destination
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        sha256: format!("{:x}", digest.finalize()),
        size: written,
        source: url.to_string(),
        downloaded_at: now(),
    };
    if let Ok(data) = serde_json::to_vec_pretty(&record) {
        let _ = fs::write(folder.join(RECORD), data).await;
    }
    progress(written, expected);
    Ok(destination)
}

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_secs())
        .unwrap_or_default()
}

pub async fn sha256_file(path: &Path) -> Result<String, String> {
    use tokio::io::AsyncReadExt;
    let mut file = fs::File::open(path).await.map_err(disk_error)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 65536];
    loop {
        let count = file.read(&mut buffer).await.map_err(disk_error)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

/// Extracts a downloaded ZIP into its own version folder. Entries that would
/// escape the folder are skipped and the total size is capped.
pub fn extract_zip(archive_path: &Path, destination: &Path) -> Result<usize, String> {
    let file = std::fs::File::open(archive_path).map_err(disk_error)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| "压缩包已损坏，无法解压。")?;
    let mut total = 0u64;
    let mut count = 0;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| "压缩包已损坏，无法解压。")?;
        let Some(relative) = entry.enclosed_name() else {
            continue;
        };
        let target = destination.join(relative);
        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(disk_error)?;
            continue;
        }
        total += entry.size();
        if total > MAX_EXTRACTED {
            return Err("压缩包解压后超过 512 MB，已停止解压。".into());
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(disk_error)?;
        }
        let mut output = std::fs::File::create(&target).map_err(disk_error)?;
        std::io::copy(&mut entry, &mut output).map_err(disk_error)?;
        count += 1;
    }
    Ok(count)
}

async fn mark_internet_file(file: &NamedTempFile, url: &Url) -> Result<(), String> {
    if cfg!(windows) {
        let mut stream = file.path().as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        fs::write(
            PathBuf::from(stream),
            format!("[ZoneTransfer]\r\nZoneId=3\r\nHostUrl={url}\r\n"),
        )
        .await
        .map_err(disk_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_safe_windows_file_names() {
        assert_eq!(
            file_name("Forum edition.EXE", "Fallback", "exe"),
            "Forum edition.exe"
        );
        assert_eq!(
            file_name("../../evil.exe", "Fallback", "exe"),
            "_.._evil.exe"
        );
        assert_eq!(
            file_name("COM1.exe", "Fallback", "exe"),
            "FLiNG-trainer.exe"
        );
        assert_eq!(file_name("folder.zip", "Fallback", "exe"), "Fallback.exe");
        assert!(has_extension(Path::new("A.EXE"), "exe"));
        assert!(!has_extension(Path::new("A.exe.txt"), "exe"));
        assert_eq!(
            name_from_headers(
                "attachment; filename=default.exe; filename*=UTF-8''Demo%20Trainer.exe"
            ),
            Some("Demo Trainer.exe".into())
        );
    }
}

#[cfg(test)]
mod archive_tests {
    use super::*;
    use std::io::Write;

    #[tokio::test]
    async fn extracts_zip_and_prefers_exe() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("version");
        std::fs::create_dir_all(&dir).unwrap();
        let archive = dir.join("Trainer.zip");
        {
            let mut writer = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
            let options = zip::write::SimpleFileOptions::default();
            writer.start_file("Demo Trainer.exe", options).unwrap();
            writer.write_all(b"MZdemo").unwrap();
            writer.start_file("../escape.exe", options).unwrap();
            writer.write_all(b"MZbad").unwrap();
            writer.finish().unwrap();
        }
        assert_eq!(find_file(&dir).await.as_deref(), Some(archive.as_path()));
        assert_eq!(extract_zip(&archive, &dir).unwrap(), 1);
        assert!(!root.path().join("escape.exe").exists());
        let found = find_file(&dir).await.unwrap();
        assert!(has_extension(&found, "exe"));
        assert_eq!(sha256_file(&found).await.unwrap().len(), 64);
    }
}
