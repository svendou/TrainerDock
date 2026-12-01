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
