use std::{collections::BTreeMap, path::Path};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::settings::{canonical_in_root, valid_version_key};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFile {
    pub key: String,
    pub root_id: String,
    pub name: String,
    pub size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingFile {
    pub id: u64,
    pub key: String,
    pub root_id: String,
    pub name: String,
    pub downloaded_at: u64,
}

/// Version folders that recorded a completed download but no longer contain
/// the trainer, which usually means antivirus quarantined or deleted it.
pub async fn missing(roots: &[std::path::PathBuf]) -> Vec<MissingFile> {
    let mut result = Vec::new();
    for root in roots {
        let Ok(mut entries) = tokio::fs::read_dir(root).await else {
            continue;
        };
        let id_for_root = root_id(root);
        while let Ok(Some(game)) = entries.next_entry().await {
            let Some(id) = game
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u64>().ok())
            else {
                continue;
            };
            let Ok(mut versions) = tokio::fs::read_dir(game.path()).await else {
                continue;
            };
            while let Ok(Some(version)) = versions.next_entry().await {
                let key = version.file_name().to_string_lossy().into_owned();
                if !valid_version_key(&key) {
                    continue;
                }
                let Some(record) = crate::download::read_record(&version.path()).await else {
                    continue;
                };
                if crate::download::find_file(&version.path()).await.is_none() {
                    result.push(MissingFile {
                        id,
                        key,
                        root_id: id_for_root.clone(),
                        name: record.name,
                        downloaded_at: record.downloaded_at,
                    });
                }
            }
        }
    }
    result
}

pub fn root_id(root: &Path) -> String {
    format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()))
}

pub async fn scan(roots: &[std::path::PathBuf]) -> BTreeMap<u64, Vec<LocalFile>> {
    let mut games = BTreeMap::<u64, Vec<LocalFile>>::new();
    for root in roots {
        let Ok(mut entries) = tokio::fs::read_dir(root).await else {
            continue;
        };
        let id_for_root = root_id(root);
        while let Ok(Some(game)) = entries.next_entry().await {
            let Some(id) = game
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u64>().ok())
            else {
                continue;
            };
            let Ok(mut versions) = tokio::fs::read_dir(game.path()).await else {
                continue;
            };
            while let Ok(Some(version)) = versions.next_entry().await {
                let key = version.file_name().to_string_lossy().into_owned();
                if !valid_version_key(&key) {
                    continue;
                }
                let Some(file) = crate::download::find_file(&version.path()).await else {
                    continue;
                };
                if canonical_in_root(root, &file).is_none() {
                    continue;
                }
                let Ok(meta) = tokio::fs::metadata(&file).await else {
                    continue;
                };
                games.entry(id).or_default().push(LocalFile {
                    key,
                    root_id: id_for_root.clone(),
                    name: file
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    size: meta.len(),
                });
            }
        }
    }
    for files in games.values_mut() {
        files.sort_by(|a, b| a.name.cmp(&b.name));
    }
    games
}
