#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod catalog;
mod download;
mod hotkeys;
mod library;
mod overlay;
mod panel;
mod saves;
mod scanner;
mod settings;
mod system;
mod translation;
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
struct TrainerOperations(tokio::sync::Mutex<()>);

impl TrainerOperations {
    fn begin(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        self.0
            .try_lock()
            .map_err(|_| "正在启动或停止修改器，请稍候。".into())
    }
}

#[derive(Default)]
struct CachedOptions(Mutex<HashMap<u64, Vec<catalog::TrainerOption>>>);

impl CachedOptions {
    fn remember(&self, id: u64, options: &[catalog::TrainerOption]) {
        if !options.is_empty() {
            if let Ok(mut map) = self.0.lock() {
                map.insert(id, options.to_vec());
            }
        }
    }

    fn get(&self, id: u64) -> Option<Vec<catalog::TrainerOption>> {
        self.0.lock().ok()?.get(&id).cloned()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Details {
    trainer: Trainer,
    latest_version: Option<Version>,
    history: Vec<Version>,
    options: Vec<catalog::TrainerOption>,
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
    include_history: Option<bool>,
    state: State<'_, Store>,
    cached_options: State<'_, CachedOptions>,
) -> Result<Details, String> {
    let (client, _) = state.snapshot()?;
    let trainer = catalog::load_trainer(&client, id).await?;
    let include_history = include_history.unwrap_or(false);
    let (versions, options) = if include_history {
        catalog::versions_and_options(&client, &trainer).await?
    } else {
        (catalog::versions(&client, &trainer).await?.0, Vec::new())
    };
    cached_options.remember(id, &options);
    let mut versions = versions.into_iter();
    let latest_version = versions.next();
    Ok(Details {
        trainer,
        latest_version,
        history: if include_history {
            versions.collect()
        } else {
            Vec::new()
        },
        options,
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
fn save_options(
    options: Options,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    let overlay_enabled = options.overlay_enabled;
    state.set_options(options)?;
    #[cfg(windows)]
    if !overlay_enabled && overlay::overlay_status(app.clone()).visible {
        overlay::dismiss(&app, false);
    }
    app.state::<hotkeys::GlobalHotkeys>().refresh(&app);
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

fn game_save_status(store: &Store, id: u64) -> Result<saves::Status, String> {
    let directory = store.save_folder(id);
    Ok(saves::Status {
        settings: store.save_settings(id)?,
        game_linked: store.game_executable(id).is_some_and(|path| path.is_file()),
        snapshots: saves::list(&directory)?,
        directory,
    })
}

#[tauri::command]
async fn save_status(id: u64, app: AppHandle) -> Result<saves::Status, String> {
    blocking(move || game_save_status(&app.state::<Store>(), id)).await
}

#[tauri::command]
async fn choose_save_directory(id: u64, app: AppHandle) -> Result<saves::Status, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("选择这款游戏的存档目录")
        .blocking_pick_folder();
    blocking(move || {
        let state = app.state::<Store>();
        if let Some(picked) = picked {
            let _operation = app.state::<TrainerOperations>().inner().begin()?;
            let directory = picked.into_path().map_err(download::disk_error)?;
            let directory = saves::checked_source(&directory, state.install_dir(), false)?;
            let auto_backup = state
                .save_settings(id)?
                .is_some_and(|old| old.directory == directory && old.auto_backup);
            state.set_save_settings(
                id,
                saves::SaveSettings {
                    directory,
                    auto_backup,
                },
            )?;
        }
        game_save_status(&state, id)
    })
    .await
}

#[tauri::command]
async fn set_auto_save_backup(
    id: u64,
    enabled: bool,
    app: AppHandle,
) -> Result<saves::Status, String> {
    blocking(move || {
        let _operation = app.state::<TrainerOperations>().inner().begin()?;
        let state = app.state::<Store>();
        let mut config = state.save_settings(id)?.ok_or("请先选择游戏存档目录。")?;
        config.auto_backup = enabled;
        state.set_save_settings(id, config)?;
        game_save_status(&state, id)
    })
    .await
}

fn create_game_save(
    state: &Store,
    id: u64,
    kind: saves::Kind,
    note: &str,
) -> Result<saves::Snapshot, String> {
    let config = state.save_settings(id)?.ok_or("请先选择游戏存档目录。")?;
    let source = saves::checked_source(&config.directory, state.install_dir(), false)?;
    if source != config.directory {
        return Err("存档目录已变更，请重新选择。".into());
    }
    saves::create(&state.save_folder(id), &source, kind, note)
}

#[tauri::command]
async fn create_save_backup(
    id: u64,
    note: String,
    app: AppHandle,
) -> Result<saves::Status, String> {
    blocking(move || {
        let _operation = app.state::<TrainerOperations>().inner().begin()?;
        let state = app.state::<Store>();
        create_game_save(&state, id, saves::Kind::Manual, &note)?;
        game_save_status(&state, id)
    })
    .await
}

#[tauri::command]
async fn backup_before_game_launch(id: u64, app: AppHandle) -> Result<(), String> {
    blocking(move || {
        let _operation = app.state::<TrainerOperations>().inner().begin()?;
        let state = app.state::<Store>();
        if state
            .save_settings(id)?
            .is_some_and(|config| config.auto_backup)
        {
            create_game_save(&state, id, saves::Kind::Automatic, "")
                .map_err(|error| format!("启动前备份失败。{error}"))?;
        }
        Ok(())
    })
    .await
}

#[cfg(windows)]
#[tauri::command]
async fn restore_save_backup(
    id: u64,
    version: u32,
    app: AppHandle,
) -> Result<saves::Status, String> {
    blocking(move || {
        let _operation = app.state::<TrainerOperations>().inner().begin()?;
        let state = app.state::<Store>();
        let config = state.save_settings(id)?.ok_or("请先选择游戏存档目录。")?;
        let exe = state
            .game_executable(id)
            .filter(|path| path.is_file())
            .ok_or("请先关联实际运行的游戏程序。")?;
        let source = saves::checked_source(&config.directory, state.install_dir(), true)?;
        if source != config.directory {
            return Err("存档目录已变更，请重新选择。".into());
        }
        let game_closed = || {
            if panel::game_image_is_running(&exe)
                || app
                    .state::<panel::Panel>()
                    .active_session(&state)?
                    .is_some_and(|running| {
                        running.id == id
                            && running.game_connection == panel::GameConnection::Connected
                    })
            {
                return Err("请完全退出游戏后再恢复存档。".into());
            }
            Ok(())
        };
        game_closed()?;
        saves::restore(&state.save_folder(id), &source, version, game_closed)?;
        game_save_status(&state, id)
    })
    .await
}

#[tauri::command]
fn open_save_backups(id: u64, app: AppHandle, state: State<'_, Store>) -> Result<(), String> {
    let folder = state.save_folder(id);
    std::fs::create_dir_all(&folder).map_err(download::disk_error)?;
    app.opener()
        .open_path(folder.to_string_lossy().into_owned(), None::<&str>)
        .map_err(download::disk_error)
}

#[tauri::command]
async fn scan_games() -> Result<Vec<scanner::Game>, String> {
    blocking(|| Ok(scanner::scan())).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Launched {
    elevated: bool,
}

#[tauri::command]
async fn launch_trainer(
    id: u64,
    key: String,
    root_id: String,
    panel_mode: Option<bool>,
    app: AppHandle,
    state: State<'_, Store>,
    cached_options: State<'_, CachedOptions>,
) -> Result<Launched, String> {
    let operations = app.state::<TrainerOperations>();
    // An exited session's watcher may still be updating the tray and shortcuts.
    let _operation = operations.0.lock().await;
    let file = local_file(&state, id, &key, &root_id).await?;
    if !has_ext(&file, "exe") {
        return Err("此版本是压缩包。请先解压后再启动。".into());
    }
    let config = state.settings()?;
    let panel_mode = panel_mode.unwrap_or(true);
    #[cfg(windows)]
    if !panel_mode
        && (app.state::<panel::Panel>().is_active_for(id)? || panel::game_image_is_running(&file))
    {
        return Err("此修改器已在运行，请先退出已有实例。".into());
    }
    let launched = Launched {
        elevated: system::is_elevated() || config.options.run_as_admin,
    };
    let profile = panel::profile(id);
    if panel_mode
        && (profile.is_some_and(|profile| profile.requires_admin) || config.options.run_as_admin)
        && !system::is_elevated()
    {
        return Err("请以管理员身份重新打开 TrainerDock，再从控制面板启动。".into());
    }
    if panel_mode {
        let panel_options = match cached_options.get(id) {
            Some(options) => options,
            None => {
                let (client, _) = state.snapshot()?;
                let fetched = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    let trainer = catalog::load_trainer(&client, id).await?;
                    let (_, options) = catalog::versions_and_options(&client, &trainer).await?;
                    Ok::<_, String>(options)
                })
                .await;
                match fetched {
                    Ok(Ok(options)) => {
                        cached_options.remember(id, &options);
                        options
                    }
                    _ => Vec::new(),
                }
            }
        };
        let trainer_name = file_name(&file);
        let app_for_start = app.clone();
        let matched_profile =
            profile.filter(|profile| profile.version_key == key && profile.matches_file(&file));
        let shortcuts = panel::shortcuts(panel_options, matched_profile.or(profile));
        blocking(move || {
            app_for_start.state::<panel::Panel>().start(
                &app_for_start,
                &file,
                root_id,
                id,
                key,
                shortcuts,
            )
        })
        .await?;
        #[cfg(windows)]
        overlay::track_game(&app, id);
        app.state::<hotkeys::GlobalHotkeys>().refresh(&app);
        #[cfg(windows)]
        tray::refresh(&app, Some((trainer_name, true)));
    } else if config.options.run_as_admin && !system::is_elevated() {
        let target = file.clone();
        blocking(move || system::launch_elevated(&target)).await?;
    } else {
        app.opener()
            .open_path(file.to_string_lossy(), None::<&str>)
            .map_err(|error| format!("无法启动修改器：{error}"))?;
    }
    Ok(launched)
}

#[tauri::command]
async fn restart_elevated(app: AppHandle) -> Result<(), String> {
    let operations = app.state::<TrainerOperations>();
    let _operation = operations.begin()?;
    let app_for_stop = app.clone();
    blocking(move || {
        app_for_stop.state::<panel::Panel>().stop_active()?;
        app_for_stop
            .state::<hotkeys::GlobalHotkeys>()
            .refresh(&app_for_stop);
        system::restart_self_elevated()
    })
    .await?;
    app.exit(0);
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PanelInfo {
    version_key: Option<&'static str>,
    title: Option<&'static str>,
    requires_admin: bool,
    host_elevated: bool,
    num_lock: bool,
    anti_cheat: Option<&'static str>,
    session: Option<panel::Session>,
}

#[tauri::command]
async fn trainer_panel(id: u64, app: AppHandle) -> Result<Option<PanelInfo>, String> {
    if !cfg!(windows) {
        return Ok(None);
    }
    let profile = panel::profile(id);
    blocking(move || {
        let store = app.state::<Store>();
        let anti_cheat = store
            .game_executable(id)
            .as_deref()
            .and_then(scanner::detect_anti_cheat);
        Ok(Some(PanelInfo {
            version_key: profile.map(|profile| profile.version_key),
            title: profile.map(|profile| profile.title),
            requires_admin: profile.is_some_and(|profile| profile.requires_admin),
            host_elevated: system::is_elevated(),
            num_lock: panel::num_lock_enabled(),
            anti_cheat,
            session: app.state::<panel::Panel>().session(id, store.inner())?,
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
    let app_for_bg = app.clone();
    blocking(move || {
        app_for_bg
            .state::<panel::Panel>()
            .set_background(id, background)
    })
    .await?;
    #[cfg(windows)]
    tray::refresh(&app, Some((format!("#{id}"), background)));
    Ok(())
}

#[tauri::command]
async fn active_panel_session(app: AppHandle) -> Result<Option<panel::ActiveSession>, String> {
    if !cfg!(windows) {
        return Ok(None);
    }
    blocking(move || {
        app.state::<panel::Panel>()
            .active_session(app.state::<Store>().inner())
    })
    .await
}

#[tauri::command]
fn set_hotkey_binding(
    id: u64,
    key: String,
    label: String,
    shortcut: Option<String>,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    let canonical = match shortcut.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(hotkeys::parse_global_shortcut(raw)?.2),
        None => None,
    };
    let _ = state.set_hotkey_binding(id, key, label, canonical)?;
    app.state::<hotkeys::GlobalHotkeys>().refresh(&app);
    state.preferences()
}

#[tauri::command]
fn apply_compact_hotkeys(
    id: u64,
    items: Vec<(String, String)>,
    clear: bool,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    let next = if clear {
        Vec::new()
    } else {
        hotkeys::compact_bindings_for(&items)
    };
    if !clear && next.is_empty() {
        return Err("当前修改器没有需要转换的小键盘数字热键（Num 0~9）。".into());
    }
    let _ = state.replace_hotkey_bindings(id, next)?;
    app.state::<hotkeys::GlobalHotkeys>().refresh(&app);
    state.preferences()
}

#[tauri::command]
async fn enable_num_lock() -> Result<bool, String> {
    blocking(|| Ok(panel::ensure_num_lock())).await
}

#[tauri::command]
async fn choose_game_executable(
    id: u64,
    reset: bool,
    app: AppHandle,
    state: State<'_, Store>,
) -> Result<Preferences, String> {
    if reset {
        state.set_game_executable(id, None)?;
    } else if let Some(picked) = app
        .dialog()
        .file()
        .set_title("选择本机游戏主程序 (.exe)")
        .add_filter("Windows 可执行文件", &["exe"])
        .blocking_pick_file()
    {
        let path = picked.into_path().map_err(download::disk_error)?;
        if !path.is_file() || !has_ext(&path, "exe") {
            return Err("请选择有效的 .exe 游戏程序。".into());
        }
        state.set_game_executable(id, Some(path))?;
    }
    state.preferences()
}

#[tauri::command]
async fn launch_game(id: u64, app: AppHandle, state: State<'_, Store>) -> Result<(), String> {
    let exe = state
        .game_executable(id)
        .filter(|path| path.is_file() && has_ext(path, "exe"))
        .ok_or("尚未记录该游戏的程序位置，可点击「关联游戏程序」手动指定。")?;
    blocking(move || {
        if let Some(id) = scanner::steam_app_id(&exe) {
            return app
                .opener()
                .open_url(format!("steam://rungameid/{id}"), None::<&str>)
                .map_err(|_| "无法打开 Steam，请先启动 Steam 后重试。".into());
        }
        #[cfg(windows)]
        {
            system::launch_game_file(&exe)
        }
        #[cfg(not(windows))]
        {
            app.opener()
                .open_path(exe.to_string_lossy(), None::<&str>)
                .map_err(|_| "无法启动游戏程序。".into())
        }
    })
    .await
}

#[tauri::command]
async fn trigger_trainer_panel_shortcut(
    window: tauri::WebviewWindow,
    id: u64,
    key: String,
    instance_id: Option<u32>,
    detailed: Option<bool>,
) -> Result<panel::ActionReport, String> {
    blocking(move || {
        let mut trace = panel::ActionTrace::default();
        let result = window
            .state::<panel::Panel>()
            .trigger(
                &window,
                window.state::<Store>().inner(),
                id,
                &key,
                instance_id,
                &mut trace.dispatch,
            )
            .map(|_| panel::ControlResult::default());
        trace.report(result, detailed.unwrap_or(false))
    })
    .await
}

#[cfg(windows)]
#[tauri::command]
async fn trainer_panel_controls(id: u64, app: AppHandle) -> Result<Vec<panel::Control>, String> {
    blocking(move || app.state::<panel::Panel>().controls(id)).await
}

#[cfg(windows)]
#[tauri::command]
async fn apply_trainer_panel_control(
    id: u64,
    key: String,
    label: String,
    checked: Option<bool>,
    value: Option<String>,
    follow_up: Option<bool>,
    instance_id: Option<u32>,
    detailed: Option<bool>,
    window: tauri::WebviewWindow,
) -> Result<panel::ActionReport, String> {
    blocking(move || {
        let mut trace = panel::ActionTrace::default();
        let result = window.state::<panel::Panel>().apply_control(
            &window,
            window.state::<Store>().inner(),
            id,
            &key,
            &label,
            checked,
            value.as_deref(),
            instance_id,
            &mut trace,
        );
        if result.as_ref().is_ok_and(|r| r.pending) && !follow_up.unwrap_or(false) {
            return Err("原修改器尚未确认开关，请查看原窗口。".into());
        }
        trace.report(result, detailed.unwrap_or(false))
    })
    .await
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
    let operations = app.state::<TrainerOperations>();
    let _operation = operations.begin()?;
    let file = local_file(&state, id, &key, &root_id).await?;
    if !has_ext(&file, "exe") {
        return Err("此版本没有可停止的 EXE 修改器。".into());
    }
    let app_for_stop = app.clone();
    blocking(move || {
        if app_for_stop
            .state::<panel::Panel>()
            .stop(id, &root_id, &key)?
        {
            app_for_stop
                .state::<hotkeys::GlobalHotkeys>()
                .refresh(&app_for_stop);
            #[cfg(windows)]
            {
                tray::refresh(&app_for_stop, None);
                overlay::notify_session_ended(&app_for_stop);
            }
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
fn open_feedback_page(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(
            "https://github.com/svendou/TrainerDock/issues/new",
            None::<&str>,
        )
        .map_err(|_| "无法打开 GitHub 反馈页面。".into())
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
fn set_window_appearance(
    window: tauri::WebviewWindow,
    light: bool,
    caption: Option<u32>,
    mica: bool,
) -> bool {
    let theme = caption.map(|_| {
        if light {
            tauri::Theme::Light
        } else {
            tauri::Theme::Dark
        }
    });
    let _ = window.set_theme(theme);
    #[cfg(windows)]
    {
        system::set_caption_color(&window, caption);
        system::set_window_material(
            &window,
            mica.then_some(system::WindowMaterial::Mica { light }),
        )
    }
    #[cfg(not(windows))]
    {
        let _ = mica;
        false
    }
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
        .manage(TrainerOperations::default())
        .manage(CachedOptions::default())
        .manage(hotkeys::GlobalHotkeys::default())
        .manage(overlay::OverlayState::default())
        .manage(panel::Panel::default())
        .on_window_event(|window, event| match (window.label(), event) {
            ("main", tauri::WindowEvent::Destroyed) => {
                window.app_handle().exit(0);
            }
            (overlay::OVERLAY_LABEL, tauri::WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                #[cfg(windows)]
                {
                    use tauri::Emitter;
                    let _ = window.emit("overlay:collapse", true);
                }
            }
            _ => {}
        })
        .setup(|app| {
            let legacy_data_dir = app.path().app_local_data_dir()?;
            let data_dir = app.path().local_data_dir()?.join("TrainerDock");
            let exe = std::env::current_exe()?;
            let install_dir = exe
                .parent()
                .ok_or_else(|| std::io::Error::other("无法取得 TrainerDock 的安装路径。"))?;
            let state = Store::load(data_dir, &legacy_data_dir, install_dir)
                .map_err(std::io::Error::other)?;
            #[cfg(windows)]
            if let Err(error) = settings::migrate_auto_start() {
                eprintln!("{error}");
            }
            app.manage(state);
            #[cfg(windows)]
            if let Err(error) = overlay::watch_position(app.handle()) {
                eprintln!("{error}");
            }
            app.state::<hotkeys::GlobalHotkeys>().refresh(app.handle());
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
            overlay::overlay_status,
            overlay::toggle_overlay,
            overlay::show_overlay,
            overlay::hide_overlay,
            overlay::set_overlay_collapsed,
            #[cfg(windows)]
            overlay::fit_overlay_content,
            overlay::open_main_from_overlay,
            #[cfg(windows)]
            overlay::set_overlay_acrylic,
            set_window_appearance,
            trainer_panel,
            active_panel_session,
            set_trainer_panel_background,
            trigger_trainer_panel_shortcut,
            set_hotkey_binding,
            apply_compact_hotkeys,
            enable_num_lock,
            choose_game_executable,
            launch_game,
            restart_elevated,
            #[cfg(windows)]
            trainer_panel_controls,
            #[cfg(windows)]
            apply_trainer_panel_control,
            search,
            save_status,
            choose_save_directory,
            set_auto_save_backup,
            create_save_backup,
            backup_before_game_launch,
            #[cfg(windows)]
            restore_save_backup,
            open_save_backups,
            scan_games,
            launch_trainer,
            running_processes,
            stop_trainer,
            verify_local,
            open_home,
            open_feedback_page,
            details,
            translation::translate_options,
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
        ])
        .build(tauri::generate_context!())
        .expect("start TrainerDock")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<hotkeys::GlobalHotkeys>().shutdown();
                app.state::<panel::Panel>().restore_on_exit();
            }
        });
}
