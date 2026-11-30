#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod catalog;
mod download;

use reqwest::{redirect::Policy, Client};
use serde::Serialize;
use std::{path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use catalog::{CatalogPage, Trainer, Version};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Details {
    trainer: Trainer,
    versions: Vec<Version>,
    has_auto: bool,
    has_downloads: bool,
}

#[tauri::command]
async fn search(
    query: String,
    page: u32,
    client: State<'_, Client>,
) -> Result<CatalogPage, String> {
    catalog::search(&client, query.trim(), page.max(1)).await
}

fn download_folder(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|path| path.join("downloads"))
        .map_err(download::disk_error)
}

#[tauri::command]
async fn details(id: u64, app: AppHandle, client: State<'_, Client>) -> Result<Details, String> {
    let trainer = catalog::load_trainer(&client, id).await?;
    let (mut versions, has_auto) = catalog::versions(&client, &trainer).await?;
    let folder = download_folder(&app)?.join(id.to_string());
    for version in &mut versions {
        version.downloaded = download::find_file(&folder.join(&version.key))
            .await
            .is_some();
    }
    let has_downloads = download::has_downloads(&folder).await;
    Ok(Details {
        trainer,
        versions,
        has_auto,
        has_downloads,
    })
}

#[tauri::command]
async fn download_version(
    id: u64,
    key: String,
    app: AppHandle,
    client: State<'_, Client>,
) -> Result<String, String> {
    let trainer = catalog::load_trainer(&client, id).await?;
    let (versions, _) = catalog::versions(&client, &trainer).await?;
    let version = versions
        .into_iter()
        .find(|version| version.key == key)
        .ok_or("这个版本的下载链接已变更，请刷新版本列表。")?;
    let folder = download_folder(&app)?
        .join(id.to_string())
        .join(&version.key);
    download::save(&client, &folder, &version.url, &version.name).await
}

#[tauri::command]
async fn open_downloads(app: AppHandle, id: Option<u64>) -> Result<(), String> {
    let mut folder = download_folder(&app)?;
    if let Some(id) = id {
        folder.push(id.to_string());
    }
    tokio::fs::create_dir_all(&folder)
        .await
        .map_err(download::disk_error)?;
    app.opener()
        .open_path(folder.to_string_lossy(), None::<&str>)
        .map_err(download::disk_error)
}

#[tauri::command]
async fn open_source(id: u64, app: AppHandle, client: State<'_, Client>) -> Result<(), String> {
    let trainer = catalog::load_trainer(&client, id).await?;
    app.opener()
        .open_url(trainer.url, None::<&str>)
        .map_err(|_| "无法打开来源页面。".to_owned())
}

fn main() {
    let client = Client::builder()
        .user_agent(concat!("TrainerDock/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(90))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() < 6 && catalog::on_source(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .expect("HTTP client");
    tauri::Builder::default()
        .manage(client)
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            search,
            details,
            download_version,
            open_downloads,
            open_source
        ])
        .run(tauri::generate_context!())
        .expect("start TrainerDock");
}
