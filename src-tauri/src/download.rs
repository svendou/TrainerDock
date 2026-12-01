use std::path::{Path, PathBuf};

use percent_encoding::percent_decode_str;
use reqwest::{Client, Url};
use tauri::http::header::CONTENT_DISPOSITION;
use tempfile::NamedTempFile;
use tokio::{fs, io::AsyncWriteExt};

use crate::catalog::network_error;

const MAX_BYTES: u64 = 128 * 1024 * 1024;

pub fn disk_error(error: impl std::fmt::Display) -> String {
    format!("无法访问下载目录：{error}")
}

pub async fn find_file(directory: &Path) -> Option<PathBuf> {
    let mut entries = fs::read_dir(directory).await.ok()?;
    while let Some(entry) = entries.next_entry().await.ok()? {
        let path = entry.path();
        let valid = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("zip"));
        if valid
            && entry.file_type().await.ok()?.is_file()
            && entry.metadata().await.ok()?.len() > 0
        {
            return Some(path);
        }
    }
    None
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
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<String, String> {
    if let Some(path) = find_file(folder).await {
        return Ok(path.to_string_lossy().into_owned());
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
    file.write_all(&initial).await.map_err(disk_error)?;
    let mut updated = std::time::Instant::now();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        written += chunk.len() as u64;
        if written > MAX_BYTES {
            return Err("文件超过 128 MB，请从来源页面下载。".into());
        }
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
    progress(written, expected);
    Ok(destination.to_string_lossy().into_owned())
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
        assert_eq!(
            name_from_headers(
                "attachment; filename=default.exe; filename*=UTF-8''Demo%20Trainer.exe"
            ),
            Some("Demo Trainer.exe".into())
        );
    }
}
