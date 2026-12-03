#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backup;
mod catalog;
mod download;
mod library;
mod panel;
mod scanner;
mod settings;
mod system;
#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod updater;

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Url;
use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use catalog::{CatalogPage, Trainer, Version};
use settings::{Options, Preferences, ProxyMode, Settings, Store};

/// Cancellation flags of downloads in progress, keyed by trainer id.
#[derive(Default)]
struct Transfers(Mutex<HashMap<u64, Arc<AtomicBool>>>);

#[derive(Default)]
struct LatestVersions(Mutex<HashMap<u64, Version>>);

impl LatestVersions {
    fn remember(&self, id: u64, version: Option<&Version>) {
        if let Ok(mut versions) = self.0.lock() {
            if let Some(version) = version {
                versions.insert(id, version.clone());
            } else {
                versions.remove(&id);
            }
        }
    }

    fn get(&self, id: u64) -> Option<Version> {
        self.0.lock().ok()?.get(&id).cloned()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Details {
    trainer: Trainer,
    versions: Vec<Version>,
    has_auto: bool,
    has_downloads: bool,
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "后台任务意外中断。".to_string())?
}

#[tauri::command]
async fn search(query: String, page: u32, state: State<'_, Store>) -> Result<CatalogPage, String> {
    let (client, _) = state.snapshot()?;
    catalog::search(&client, query.trim(), page.max(1)).await
}

#[tauri::command]
async fn details(
    id: u64,
    state: State<'_, Store>,
    latest: State<'_, LatestVersions>,
) -> Result<Details, String> {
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
    latest.remember(id, versions.first());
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Downloaded {
    name: String,
    extracted: bool,
    extract_error: Option<String>,
}

#[tauri::command]
async fn download_version(
    id: u64,
    key: Option<String>,
    progress: Channel<Progress>,
    state: State<'_, Store>,
    transfers: State<'_, Transfers>,
) -> Result<Downloaded, String> {
    let (client, roots) = state.snapshot()?;
    let options = state.settings()?.options;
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
        if let Some(file) = download::find_file(&root.join(id.to_string()).join(&version.key)).await
        {
            return Ok(Downloaded {
                name: file_name(&file),
                extracted: false,
                extract_error: None,
            });
        }
    }
    let cancel = Arc::new(AtomicBool::new(false));
    transfers
        .0
        .lock()
        .map_err(|_| "下载队列暂时不可用。")?
        .insert(id, cancel.clone());
    let folder = roots[0].join(id.to_string()).join(&version.key);
    let result = download::save(
        &client,
        &folder,
        &version.url,
        &version.name,
        &cancel,
        |bytes, total| {
            let _ = progress.send(Progress { bytes, total });
        },
    )
    .await;
    if let Ok(mut active) = transfers.0.lock() {
        active.remove(&id);
    }
    let file = result?;
    let mut done = Downloaded {
        name: file_name(&file),
        extracted: false,
        extract_error: None,
    };
    if options.auto_extract && has_ext(&file, "zip") {
        let (archive, target) = (file.clone(), folder.clone());
        match blocking(move || download::extract_zip(&archive, &target)).await {
            Ok(_) => {
                done.extracted = true;
                if let Some(found) = download::find_file(&folder).await {
                    done.name = file_name(&found);
                }
            }
            Err(error) => done.extract_error = Some(error),
        }
    }
    Ok(done)
}

#[tauri::command]
fn cancel_download(id: u64, transfers: State<'_, Transfers>) -> Result<bool, String> {
    let active = transfers.0.lock().map_err(|_| "下载队列暂时不可用。")?;
    Ok(match active.get(&id) {
        Some(flag) => {
            flag.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    })
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn has_ext(path: &Path, wanted: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(wanted))
}

#[tauri::command]
async fn local_library(
    state: State<'_, Store>,
) -> Result<BTreeMap<u64, Vec<library::LocalFile>>, String> {
    let (_, roots) = state.snapshot()?;
    Ok(library::scan(&roots).await)
}

#[tauri::command]
async fn missing_files(state: State<'_, Store>) -> Result<Vec<library::MissingFile>, String> {
    let (_, roots) = state.snapshot()?;
    Ok(library::missing(&roots).await)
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

/// Resolves the version folder of a downloaded trainer inside a known root.
fn version_folder(
    state: &Store,
    id: u64,
    key: &str,
    root_id: &str,
) -> Result<(PathBuf, PathBuf), String> {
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
    Ok((root, folder))
}

async fn local_file(state: &Store, id: u64, key: &str, root_id: &str) -> Result<PathBuf, String> {
    let missing = "该文件已移动或删除，请刷新我的修改器。";
    let (root, folder) = version_folder(state, id, key, root_id)?;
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

/// Deletes a downloaded version, including extracted files and its record.
#[tauri::command]
async fn remove_local_file(
    id: u64,
    key: String,
    root_id: String,
    state: State<'_, Store>,
) -> Result<(), String> {
    let (root, folder) = version_folder(&state, id, &key, &root_id)?;
    let folder = settings::canonical_in_root(&root, &folder)
        .ok_or("该文件已移动或删除，请刷新我的修改器。")?;
    tokio::fs::remove_dir_all(&folder)
        .await
        .map_err(download::disk_error)?;
    if let Some(game) = folder.parent() {
        let _ = tokio::fs::remove_dir(game).await;
    }
    Ok(())
}

#[tauri::command]
async fn extract_local(
    id: u64,
    key: String,
    root_id: String,
    state: State<'_, Store>,
) -> Result<String, String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    if !has_ext(&file, "zip") {
        return Ok(file_name(&file));
    }
    let folder = file.parent().ok_or("无法解压此文件。")?.to_path_buf();
    let (archive, target) = (file.clone(), folder.clone());
    blocking(move || download::extract_zip(&archive, &target)).await?;
    let found = download::find_file(&folder)
        .await
        .ok_or("压缩包中没有找到修改器。")?;
    if has_ext(&found, "zip") {
        return Err("压缩包中没有找到 EXE 修改器，请打开文件位置查看。".into());
    }
    Ok(file_name(&found))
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
fn save_options(options: Options, state: State<'_, Store>) -> Result<Preferences, String> {
    state.set_options(options)?;
    state.preferences()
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
    blocking(|| Ok(scanner::scan())).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Launched {
    backup: Option<String>,
    backup_error: Option<String>,
    elevated: bool,
    latest_required: Option<Version>,
}

#[tauri::command]
async fn launch_trainer(
    id: u64,
    key: String,
    root_id: String,
    with_game: bool,
    panel_mode: Option<bool>,
    app: AppHandle,
    state: State<'_, Store>,
    latest: State<'_, LatestVersions>,
) -> Result<Launched, String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    if !has_ext(&file, "exe") {
        return Err("此版本是压缩包。请先解压后再启动。".into());
    }
    let config = state.settings()?;
    let panel_mode = panel_mode.unwrap_or(true);
    let mut launched = Launched {
        backup: None,
        backup_error: None,
        elevated: system::is_elevated() || config.options.run_as_admin,
        latest_required: None,
    };
    let (client, roots) = state.snapshot()?;
    let fresh = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let trainer = catalog::load_trainer(&client, id).await?;
        let (versions, _) = catalog::versions(&client, &trainer).await?;
        Ok::<_, String>(versions.into_iter().next())
    })
    .await;
    if let Ok(Ok(version)) = fresh {
        latest.remember(id, version.as_ref());
    }
    if let Some(mut version) = latest.get(id).filter(|version| version.key != key) {
        version.downloaded = false;
        for root in roots {
            if download::find_file(&root.join(id.to_string()).join(&version.key))
                .await
                .is_some()
            {
                version.downloaded = true;
                break;
            }
        }
        launched.latest_required = Some(version);
        return Ok(launched);
    }
    let profile = panel::profile(id)
        .filter(|profile| profile.version_key == key && profile.matches_file(&file));
    if panel_mode
        && (profile.is_some_and(|profile| profile.requires_admin) || config.options.run_as_admin)
        && !system::is_elevated()
    {
        return Err("请以管理员身份重新打开 TrainerDock，再从控制面板启动。".into());
    }
    if config.options.backup_before_launch {
        if let Some(source) = config.save_directories.get(&id).cloned() {
            let data_dir = state.backup_data_dir().to_path_buf();
            let keep = config.options.backup_keep as usize;
            match blocking(move || {
                let made = backup::create(&data_dir, id, &source, "auto")?;
                backup::prune(&data_dir, id, keep);
                Ok(made)
            })
            .await
            {
                Ok(made) => launched.backup = Some(made.name),
                Err(error) => launched.backup_error = Some(error),
            }
        }
    }
    if panel_mode {
        let app = app.clone();
        let shortcuts = profile.map_or(&[][..], |profile| profile.shortcuts);
        blocking(move || {
            app.state::<panel::Panel>()
                .start(&file, root_id, id, key, shortcuts)
        })
        .await?;
    } else if config.options.run_as_admin && !system::is_elevated() {
        let target = file.clone();
        blocking(move || system::launch_elevated(&target)).await?;
    } else {
        app.opener()
            .open_path(file.to_string_lossy(), None::<&str>)
            .map_err(|error| format!("无法启动修改器：{error}"))?;
    }
    if with_game {
        if let Some(game) = config.game_links.get(&id).cloned() {
            start_game(&app, &game).await?;
        }
    }
    Ok(launched)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PanelInfo {
    version_key: Option<&'static str>,
    title: Option<&'static str>,
    requires_admin: bool,
    host_elevated: bool,
    shortcuts: &'static [panel::Shortcut],
    session: Option<panel::Session>,
}

#[tauri::command]
async fn trainer_panel(id: u64, app: AppHandle) -> Result<Option<PanelInfo>, String> {
    if !cfg!(windows) {
        return Ok(None);
    }
    let profile = panel::profile(id);
    blocking(move || {
        Ok(Some(PanelInfo {
            version_key: profile.map(|profile| profile.version_key),
            title: profile.map(|profile| profile.title),
            requires_admin: profile.is_some_and(|profile| profile.requires_admin),
            host_elevated: system::is_elevated(),
            shortcuts: profile.map_or(&[][..], |profile| profile.shortcuts),
            session: app.state::<panel::Panel>().session(id)?,
        }))
    })
    .await
}

#[tauri::command]
async fn set_trainer_panel_background(
    id: u64,
    background: bool,
    app: AppHandle,
) -> Result<(), String> {
    blocking(move || app.state::<panel::Panel>().set_background(id, background)).await
}

#[tauri::command]
async fn trigger_trainer_panel_shortcut(
    window: tauri::WebviewWindow,
    id: u64,
    key: u16,
) -> Result<(), String> {
    blocking(move || window.state::<panel::Panel>().trigger(&window, id, key)).await
}

/// Lowercase image names of all running processes; the UI matches them with
/// downloaded trainer file names to show which trainers are running.
#[tauri::command]
async fn running_processes() -> Result<Vec<String>, String> {
    blocking(|| Ok(system::running_images())).await
}

#[tauri::command]
async fn stop_trainer(
    id: u64,
    key: String,
    root_id: String,
    state: State<'_, Store>,
    app: AppHandle,
) -> Result<(), String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    if !has_ext(&file, "exe") {
        return Err("此版本没有可停止的 EXE 修改器。".into());
    }
    blocking(move || {
        if app.state::<panel::Panel>().stop(id, &root_id, &key)? {
            return Ok(());
        }
        system::stop_file(&file)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Verification {
    sha256: String,
    recorded: Option<String>,
    matches: Option<bool>,
}

#[tauri::command]
async fn verify_local(
    id: u64,
    key: String,
    root_id: String,
    state: State<'_, Store>,
) -> Result<Verification, String> {
    let file = local_file(&state, id, &key, &root_id).await?;
    let sha256 = download::sha256_file(&file).await?;
    let record = match file.parent() {
        Some(folder) => download::read_record(folder).await,
        None => None,
    }
    .filter(|record| record.name == file_name(&file));
    Ok(Verification {
        matches: record.as_ref().map(|record| record.sha256 == sha256),
        recorded: record.map(|record| record.sha256),
        sha256,
    })
}

#[tauri::command]
fn open_home(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(catalog::SITE, None::<&str>)
        .map_err(|_| "无法打开 FLiNG 官网。".into())
}

#[tauri::command]
async fn defender_status(state: State<'_, Store>) -> Result<system::DefenderStatus, String> {
    let (_, roots) = state.snapshot()?;
    let root = roots[0].clone();
    blocking(move || Ok(system::defender_status(&root))).await
}

#[tauri::command]
async fn defender_exclude(state: State<'_, Store>) -> Result<system::DefenderStatus, String> {
    let (_, roots) = state.snapshot()?;
    let root = roots[0].clone();
    blocking(move || {
        system::add_exclusion(&root)?;
        Ok(system::defender_status(&root))
    })
    .await
}

#[tauri::command]
async fn choose_save_directory(
    id: u64,
    reset: bool,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    if reset {
        state.set_save_directory(id, None)?;
    } else if let Some(folder) = app
        .dialog()
        .file()
        .set_title("选择这款游戏的存档目录")
        .blocking_pick_folder()
    {
        let folder = folder.into_path().map_err(download::disk_error)?;
        state.set_save_directory(id, Some(folder))?;
    }
    state.preferences()
}

#[tauri::command]
async fn list_backups(id: u64, state: State<'_, Store>) -> Result<Vec<backup::Backup>, String> {
    let data_dir = state.backup_data_dir().to_path_buf();
    blocking(move || Ok(backup::list(&data_dir, id))).await
}

fn save_directory(state: &Store, id: u64) -> Result<PathBuf, String> {
    state
        .settings()?
        .save_directories
        .get(&id)
        .cloned()
        .ok_or_else(|| "请先选择这款游戏的存档目录。".into())
}

#[tauri::command]
async fn create_backup(id: u64, state: State<'_, Store>) -> Result<backup::Backup, String> {
    let source = save_directory(&state, id)?;
    let data_dir = state.backup_data_dir().to_path_buf();
    blocking(move || backup::create(&data_dir, id, &source, "manual")).await
}

#[tauri::command]
async fn restore_backup(id: u64, name: String, state: State<'_, Store>) -> Result<(), String> {
    let target = save_directory(&state, id)?;
    let data_dir = state.backup_data_dir().to_path_buf();
    blocking(move || backup::restore(&data_dir, id, &name, &target)).await
}

#[tauri::command]
async fn delete_backup(id: u64, name: String, state: State<'_, Store>) -> Result<(), String> {
    let data_dir = state.backup_data_dir().to_path_buf();
    blocking(move || backup::delete(&data_dir, id, &name)).await
}

#[tauri::command]
async fn open_backups(id: u64, app: AppHandle, state: State<'_, Store>) -> Result<(), String> {
    let folder = backup::folder(state.backup_data_dir(), id);
    tokio::fs::create_dir_all(&folder)
        .await
        .map_err(download::disk_error)?;
    app.opener()
        .open_path(folder.to_string_lossy(), None::<&str>)
        .map_err(download::disk_error)
}

#[tauri::command]
fn link_game(
    id: u64,
    game: Option<String>,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    state.set_game_link(id, game.filter(|game| !game.trim().is_empty()))?;
    state.preferences()
}

async fn start_game(app: &AppHandle, game_id: &str) -> Result<(), String> {
    let wanted = game_id.to_owned();
    let game = blocking(move || {
        scanner::scan()
            .into_iter()
            .find(|game| game.id == wanted)
            .ok_or_else(|| "没有在本机找到关联的游戏，请重新扫描后再关联。".to_string())
    })
    .await?;
    if game.launch.is_empty() {
        return Err("这款游戏不支持从 TrainerDock 启动。".into());
    }
    let opened = if game.launch.contains("://") {
        app.opener().open_url(&game.launch, None::<&str>)
    } else {
        app.opener().open_path(&game.launch, None::<&str>)
    };
    opened.map_err(|_| "无法启动游戏。".into())
}

#[tauri::command]
async fn launch_game(id: u64, app: AppHandle, state: State<'_, Store>) -> Result<(), String> {
    let game = state
        .settings()?
        .game_links
        .get(&id)
        .cloned()
        .ok_or("请先在详情中关联本机游戏。")?;
    start_game(&app, &game).await
}

#[tauri::command]
fn set_window_appearance(window: tauri::WebviewWindow, light: bool, caption: Option<u32>) {
    let theme = caption.map(|_| {
        if light {
            tauri::Theme::Light
        } else {
            tauri::Theme::Dark
        }
    });
    let _ = window.set_theme(theme);
    #[cfg(windows)]
    system::set_caption_color(&window, caption);
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updater::PendingUpdate::default());
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Transfers::default())
        .manage(LatestVersions::default())
        .manage(panel::Panel::default())
        .setup(|app| {
            let legacy_data_dir = app.path().app_local_data_dir()?;
            let data_dir = app.path().local_data_dir()?.join("TrainerDock");
            let state = Store::load(data_dir, &legacy_data_dir).map_err(std::io::Error::other)?;
            #[cfg(windows)]
            if let Err(error) = settings::migrate_auto_start() {
                eprintln!("{error}");
            }
            app.manage(state);
            #[cfg(windows)]
            if let Err(error) = tray::setup(app) {
                eprintln!("无法初始化系统托盘：{error}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            updater::check_app_update,
            #[cfg(windows)]
            updater::install_app_update,
            #[cfg(windows)]
            tray::hide_to_tray,
            set_window_appearance,
            trainer_panel,
            set_trainer_panel_background,
            trigger_trainer_panel_shortcut,
            search,
            scan_games,
            launch_trainer,
            running_processes,
            stop_trainer,
            verify_local,
            open_home,
            details,
            download_version,
            cancel_download,
            local_library,
            missing_files,
            open_downloads,
            open_source,
            cover_image,
            show_local_file,
            remove_local_file,
            extract_local,
            get_settings,
            save_settings,
            save_options,
            set_startup,
            test_connection,
            choose_directory,
            defender_status,
            defender_exclude,
            choose_save_directory,
            list_backups,
            create_backup,
            restore_backup,
            delete_backup,
            open_backups,
            link_game,
            launch_game
        ])
        .build(tauri::generate_context!())
        .expect("start TrainerDock")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<panel::Panel>().restore_on_exit();
            }
        });
}
