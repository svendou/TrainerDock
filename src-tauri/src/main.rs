#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod catalog;
mod download;
mod library;
mod scanner;
mod settings;

use std::{collections::BTreeMap, path::PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Url;
use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use catalog::{CatalogPage, Trainer, Version};
use settings::{Preferences, ProxyMode, Settings, Store};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Details {
    trainer: Trainer,
    versions: Vec<Version>,
    has_auto: bool,
    has_downloads: bool,
}

#[tauri::command]
async fn search(query: String, page: u32, state: State<'_, Store>) -> Result<CatalogPage, String> {
    let (client, _) = state.snapshot()?;
    catalog::search(&client, query.trim(), page.max(1)).await
}

#[tauri::command]
async fn details(id: u64, state: State<'_, Store>) -> Result<Details, String> {
    let (client, roots) = state.snapshot()?;
    let trainer = catalog::load_trainer(&client, id).await?;
    let (mut versions, has_auto) = catalog::versions(&client, &trainer).await?;
    let mut has_downloads = false;
    for root in roots {
        let folder = root.join(id.to_string());
        has_downloads |= download::has_downloads(&folder).await;
        for version in &mut versions {
            if !version.downloaded {
                version.downloaded = download::find_file(&folder.join(&version.key))
                    .await
                    .is_some();
            }
        }
    }
    Ok(Details {
        trainer,
        versions,
        has_auto,
        has_downloads,
    })
}

#[derive(Clone, Serialize)]
struct Progress {
    bytes: u64,
    total: Option<u64>,
}

#[tauri::command]
async fn download_version(
    id: u64,
    key: Option<String>,
    progress: Channel<Progress>,
    state: State<'_, Store>,
) -> Result<(), String> {
    let (client, roots) = state.snapshot()?;
    let trainer = catalog::load_trainer(&client, id).await?;
    let (versions, _) = catalog::versions(&client, &trainer).await?;
    let version = match key {
        Some(key) => versions
            .into_iter()
            .find(|version| version.key == key)
            .ok_or("这个版本的下载链接已变更，请刷新版本列表。")?,
        None => versions
            .into_iter()
            .next()
            .ok_or("没有可下载的独立版，请查看来源页面。")?,
    };
    for root in &roots {
        if download::find_file(&root.join(id.to_string()).join(&version.key))
            .await
            .is_some()
        {
            return Ok(());
        }
    }
    let folder = roots[0].join(id.to_string()).join(&version.key);
    download::save(
        &client,
        &folder,
        &version.url,
        &version.name,
        |bytes, total| {
            let _ = progress.send(Progress { bytes, total });
        },
    )
    .await?;
    Ok(())
}

#[tauri::command]
async fn local_library(
    state: State<'_, Store>,
) -> Result<BTreeMap<u64, Vec<library::LocalFile>>, String> {
    let (_, roots) = state.snapshot()?;
    Ok(library::scan(&roots).await)
}

#[tauri::command]
async fn open_downloads(app: AppHandle, state: State<'_, Store>) -> Result<(), String> {
    let (_, roots) = state.snapshot()?;
    let folder = &roots[0];
    tokio::fs::create_dir_all(folder)
        .await
        .map_err(download::disk_error)?;
    app.opener()
        .open_path(folder.to_string_lossy(), None::<&str>)
        .map_err(download::disk_error)
}

async fn local_file(state: &Store, id: u64, key: &str, root_id: &str) -> Result<PathBuf, String> {
    let missing = "该文件已移动或删除，请刷新我的修改器。";
    let (_, roots) = state.snapshot()?;
    let root = roots
        .into_iter()
        .find(|root| library::root_id(root) == root_id)
        .ok_or(missing)?;
    if !settings::valid_version_key(key) {
        return Err(missing.into());
    }
    let folder = root.join(id.to_string()).join(key);
    let file = download::find_file(&folder).await.ok_or(missing)?;
    settings::canonical_in_root(&root, &file).ok_or_else(|| missing.into())
}

#[tauri::command]
async fn show_local_file(
    id: u64,
    key: String,
    root_id: String,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<(), String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    app.opener()
        .reveal_item_in_dir(file)
        .map_err(download::disk_error)
}

#[tauri::command]
async fn remove_local_file(
    id: u64,
    key: String,
    root_id: String,
    state: State<'_, Store>,
) -> Result<(), String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    tokio::fs::remove_file(&file)
        .await
        .map_err(download::disk_error)?;
    if let Some(folder) = file.parent() {
        let _ = tokio::fs::remove_dir(folder).await;
    }
    Ok(())
}

#[tauri::command]
async fn open_source(id: u64, app: AppHandle, state: State<'_, Store>) -> Result<(), String> {
    let (client, _) = state.snapshot()?;
    let trainer = catalog::load_trainer(&client, id).await?;
    app.opener()
        .open_url(trainer.url, None::<&str>)
        .map_err(|_| "无法打开来源页面。".into())
}

#[tauri::command]
async fn cover_image(url: String, state: State<'_, Store>) -> Result<String, String> {
    const LIMIT: usize = 1536 * 1024;
    let url = Url::parse(&url)
        .ok()
        .filter(catalog::is_cover_url)
        .ok_or("封面地址无效。")?;
    let (client, _) = state.snapshot()?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(catalog::network_error)?
        .error_for_status()
        .map_err(catalog::network_error)?;
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .filter(|value| {
            matches!(
                *value,
                "image/jpeg" | "image/png" | "image/webp" | "image/avif"
            )
        })
        .ok_or("封面格式不可用。")?
        .to_owned();
    let mut contents = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(catalog::network_error)? {
        if contents.len() + chunk.len() > LIMIT {
            return Err("封面文件过大。".into());
        }
        contents.extend(chunk);
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(contents)))
}

#[tauri::command]
fn get_settings(state: State<'_, Store>) -> Result<Preferences, String> {
    state.preferences()
}

#[tauri::command]
fn save_settings(
    proxy_mode: ProxyMode,
    proxy_address: String,
    state: State<'_, Store>,
) -> Result<(), String> {
    state.update(proxy_mode, proxy_address)
}

#[tauri::command]
fn set_startup(enabled: bool) -> Result<(), String> {
    settings::set_auto_start(enabled)
}

#[tauri::command]
async fn test_connection(proxy_mode: ProxyMode, proxy_address: String) -> Result<(), String> {
    let mut config = Settings::default();
    config.proxy_mode = proxy_mode;
    config.proxy_address = proxy_address;
    let client = settings::client(&config)?;
    catalog::load_trainer(&client, 36699).await.map(|_| ())
}

#[tauri::command]
async fn choose_directory(
    reset: bool,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    if reset {
        state.set_directory(None)?;
    } else if let Some(folder) = app
        .dialog()
        .file()
        .set_title("选择修改器下载目录")
        .blocking_pick_folder()
    {
        let folder = folder.into_path().map_err(download::disk_error)?;
        state.set_directory(Some(folder))?;
    }
    state.preferences()
}

#[tauri::command]
async fn scan_games() -> Result<Vec<scanner::Game>, String> {
    tauri::async_runtime::spawn_blocking(scanner::scan)
        .await
        .map_err(|_| "本机游戏扫描失败。".into())
}

#[tauri::command]
async fn launch_trainer(
    id: u64,
    key: String,
    root_id: String,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<(), String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    if !file
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("此版本是压缩包。请先在文件所在目录解压。".into());
    }
    app.opener()
        .open_path(file.to_string_lossy(), None::<&str>)
        .map_err(|error| format!("无法启动修改器：{error}"))
}

#[tauri::command]
async fn local_sha256(
    id: u64,
    key: String,
    root_id: String,
    state: State<'_, Store>,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let file = local_file(&state, id, &key, &root_id).await?;
    let mut file = tokio::fs::File::open(file)
        .await
        .map_err(download::disk_error)?;
    let mut digest = Sha256::new();
    use tokio::io::AsyncReadExt;
    let mut buffer = vec![0; 65536];
    loop {
        let count = file.read(&mut buffer).await.map_err(download::disk_error)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

#[tauri::command]
fn open_home(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(catalog::SITE, None::<&str>)
        .map_err(|_| "无法打开 FLiNG 官网。".into())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_local_data_dir()?;
            let state = Store::load(data_dir).map_err(std::io::Error::other)?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            search,
            scan_games,
            launch_trainer,
            local_sha256,
            open_home,
            details,
            download_version,
            local_library,
            open_downloads,
            open_source,
            cover_image,
            show_local_file,
            remove_local_file,
            get_settings,
            save_settings,
            set_startup,
            test_connection,
            choose_directory
        ])
        .run(tauri::generate_context!())
        .expect("start TrainerDock");
}
