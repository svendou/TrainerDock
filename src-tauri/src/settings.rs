use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use reqwest::{redirect::Policy, Client, Proxy, Url};
use serde::{Deserialize, Serialize};

use crate::{catalog, download};

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseBehavior {
    #[default]
    Ask,
    Minimize,
    Exit,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyBinding {
    pub key: String,
    pub label: String,
    pub shortcut: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub max_concurrent: u8,
    pub auto_extract: bool,
    pub run_as_admin: bool,
    pub notify_updates: bool,
    pub auto_stop_trainer: bool,
    pub visual_effects: bool,
    pub overlay_transparency: u8,
    pub overlay_enabled: bool,
    pub auto_show_overlay: bool,
    pub overlay_shortcut: String,
    pub close_behavior: CloseBehavior,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            max_concurrent: 2,
            auto_extract: true,
            run_as_admin: false,
            notify_updates: true,
            auto_stop_trainer: true,
            visual_effects: true,
            overlay_transparency: 16,
            overlay_enabled: true,
            auto_show_overlay: true,
            overlay_shortcut: "Alt+`".into(),
            close_behavior: CloseBehavior::Ask,
        }
    }
}

impl Options {
    fn normalized(mut self) -> Self {
        self.max_concurrent = self.max_concurrent.clamp(1, 5);
        self.overlay_transparency = self.overlay_transparency.min(25);
        self.overlay_shortcut = crate::hotkeys::parse_global_shortcut(&self.overlay_shortcut)
            .map(|(_, _, canonical)| canonical)
            .unwrap_or_else(|_| "Alt+`".into());
        self
    }
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
pub struct OverlayPosition {
    pub monitor: Option<String>,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub proxy_mode: ProxyMode,
    pub proxy_address: String,
    pub download_directory: Option<PathBuf>,
    previous_directories: Vec<PathBuf>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    game_executables: BTreeMap<u64, PathBuf>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub hotkey_bindings: BTreeMap<u64, Vec<HotkeyBinding>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    overlay_positions: BTreeMap<u64, OverlayPosition>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    save_games: BTreeMap<u64, crate::saves::SaveSettings>,
    pub options: Options,
}

pub struct Runtime {
    pub settings: Settings,
    pub client: Client,
}

pub struct Store {
    data_dir: PathBuf,
    install_dir: PathBuf,
    default_downloads: PathBuf,
    legacy_downloads: PathBuf,
    runtime: Mutex<Runtime>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    proxy_mode: ProxyMode,
    proxy_address: String,
    download_directory: PathBuf,
    auto_start: bool,
    options: Options,
    game_executables: BTreeMap<u64, String>,
    hotkey_bindings: BTreeMap<u64, Vec<HotkeyBinding>>,
    version: &'static str,
}

pub fn client(settings: &Settings) -> Result<Client, String> {
    let mut builder = Client::builder()
        .user_agent(concat!("TrainerDock/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(90))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() < 6 && catalog::on_source(attempt.url()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }));
    builder = match settings.proxy_mode {
        ProxyMode::System => builder,
        ProxyMode::Direct => builder.no_proxy(),
        ProxyMode::Custom => {
            let url = validate_proxy(&settings.proxy_address)?;
            builder.proxy(Proxy::all(url).map_err(|_| "无法使用此代理地址。")?)
        }
    };
    builder.build().map_err(catalog::network_error)
}

pub fn translation_client(settings: &Settings) -> Result<Client, String> {
    let mut builder = Client::builder()
        .user_agent(concat!("TrainerDock/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(8))
        .redirect(Policy::none());
    builder = match settings.proxy_mode {
        ProxyMode::System => builder,
        ProxyMode::Direct => builder.no_proxy(),
        ProxyMode::Custom => {
            let url = validate_proxy(&settings.proxy_address)?;
            builder.proxy(Proxy::all(url).map_err(|_| "无法使用此代理地址。")?)
        }
    };
    builder.build().map_err(catalog::network_error)
}

fn validate_proxy(address: &str) -> Result<Url, String> {
    Url::parse(address.trim())
        .ok()
        .filter(|url| {
            matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h")
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && matches!(url.path(), "" | "/")
                && url.query().is_none()
                && url.fragment().is_none()
        })
        .ok_or_else(|| "请输入代理地址，例如 http://127.0.0.1:7890。".into())
}

fn migrate_folder(legacy: &Path, current: &Path, name: &str) -> bool {
    let source = legacy.join(name);
    let destination = current.join(name);
    if !source.is_dir() || destination.exists() {
        return !source.is_dir();
    }
    std::fs::create_dir_all(current).is_ok() && std::fs::rename(source, destination).is_ok()
}

impl Store {
    pub fn load(data_dir: PathBuf, legacy: &Path, install_dir: &Path) -> Result<Self, String> {
        // WebView2 owns its profile in the legacy directory and can keep it locked.
        migrate_folder(legacy, &data_dir, "downloads");
        let settings = std::fs::read(data_dir.join("settings.json")).or_else(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                std::fs::read(legacy.join("settings.json"))
            } else {
                Err(error)
            }
        });
        let mut settings = match settings {
            Ok(data) => serde_json::from_slice(&data).map_err(|_| "无法读取 settings.json。")?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(error) => return Err(download::disk_error(error)),
        };
        let client = match client(&settings) {
            Ok(client) => client,
            Err(_) => {
                settings.proxy_mode = ProxyMode::System;
                client(&settings)?
            }
        };
        Ok(Self {
            data_dir,
            install_dir: install_dir.to_owned(),
            default_downloads: install_dir.join("download"),
            legacy_downloads: legacy.join("downloads"),
            runtime: Mutex::new(Runtime { settings, client }),
        })
    }

    fn access(&self) -> Result<std::sync::MutexGuard<'_, Runtime>, String> {
        self.runtime
            .lock()
            .map_err(|_| "设置暂时不可用，请重启应用。".into())
    }

    pub fn snapshot(&self) -> Result<(Client, Vec<PathBuf>), String> {
        let runtime = self.access()?;
        Ok((runtime.client.clone(), self.roots(&runtime.settings)))
    }

    pub fn preferences(&self) -> Result<Preferences, String> {
        let runtime = self.access()?;
        let settings = &runtime.settings;
        Ok(Preferences {
            proxy_mode: settings.proxy_mode,
            proxy_address: settings.proxy_address.clone(),
            download_directory: self.active_root(settings),
            auto_start: auto_start()?,
            options: settings.options.clone(),
            game_executables: settings
                .game_executables
                .iter()
                .filter(|(_, path)| path.is_file())
                .map(|(&id, path)| {
                    let name = path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| path.to_string_lossy().into_owned());
                    (id, name)
                })
                .collect(),
            hotkey_bindings: settings.hotkey_bindings.clone(),
            version: env!("CARGO_PKG_VERSION"),
        })
    }

    pub fn settings(&self) -> Result<Settings, String> {
        Ok(self.access()?.settings.clone())
    }

    pub fn game_executable(&self, id: u64) -> Option<PathBuf> {
        self.access()
            .ok()?
            .settings
            .game_executables
            .get(&id)
            .cloned()
    }

    pub fn set_game_executable(&self, id: u64, path: Option<PathBuf>) -> Result<(), String> {
        self.modify(|settings| match path {
            Some(path) => {
                settings.game_executables.insert(id, path);
            }
            None => {
                settings.game_executables.remove(&id);
            }
        })
    }

    pub fn hotkey_bindings_for(&self, id: u64) -> Vec<HotkeyBinding> {
        self.access()
            .ok()
            .and_then(|rt| rt.settings.hotkey_bindings.get(&id).cloned())
            .unwrap_or_default()
    }

    pub fn set_hotkey_binding(
        &self,
        id: u64,
        key: String,
        label: String,
        shortcut: Option<String>,
    ) -> Result<Vec<HotkeyBinding>, String> {
        self.modify(|settings| {
            let list = settings.hotkey_bindings.entry(id).or_default();
            list.retain(|item| !(item.key == key && item.label == label));
            if let Some(shortcut) = shortcut {
                list.retain(|item| !item.shortcut.eq_ignore_ascii_case(&shortcut));
                list.push(HotkeyBinding {
                    key,
                    label,
                    shortcut,
                });
            }
            if list.is_empty() {
                settings.hotkey_bindings.remove(&id);
            }
        })?;
        Ok(self.hotkey_bindings_for(id))
    }

    pub fn replace_hotkey_bindings(
        &self,
        id: u64,
        bindings: Vec<HotkeyBinding>,
    ) -> Result<Vec<HotkeyBinding>, String> {
        self.modify(|settings| {
            if bindings.is_empty() {
                settings.hotkey_bindings.remove(&id);
            } else {
                settings.hotkey_bindings.insert(id, bindings);
            }
        })?;
        Ok(self.hotkey_bindings_for(id))
    }

    #[cfg(windows)]
    pub fn remember_game_executable(&self, id: u64, path: PathBuf) {
        if self.game_executable(id).as_ref() != Some(&path) {
            let _ = self.modify(|settings| {
                settings.game_executables.insert(id, path);
            });
        }
    }

    #[cfg(windows)]
    pub fn overlay_position(&self, id: u64) -> Option<OverlayPosition> {
        self.access()
            .ok()?
            .settings
            .overlay_positions
            .get(&id)
            .cloned()
    }

    #[cfg(windows)]
    pub fn save_overlay_position(&self, id: u64, position: OverlayPosition) -> Result<(), String> {
        if self.overlay_position(id).as_ref() == Some(&position) {
            return Ok(());
        }
        self.modify(|settings| {
            settings.overlay_positions.insert(id, position);
        })
    }

    pub fn install_dir(&self) -> &Path {
        &self.install_dir
    }

    pub fn save_settings(&self, id: u64) -> Result<Option<crate::saves::SaveSettings>, String> {
        Ok(self.access()?.settings.save_games.get(&id).cloned())
    }

    pub fn set_save_settings(
        &self,
        id: u64,
        config: crate::saves::SaveSettings,
    ) -> Result<(), String> {
        self.modify(|settings| {
            settings.save_games.insert(id, config);
        })
    }

    pub fn save_folder(&self, id: u64) -> PathBuf {
        self.install_dir.join("games").join(id.to_string())
    }

    pub fn set_options(&self, options: Options) -> Result<(), String> {
        self.modify(|settings| settings.options = options.normalized())
    }

    fn modify(&self, change: impl FnOnce(&mut Settings)) -> Result<(), String> {
        let mut runtime = self.access()?;
        let mut settings = runtime.settings.clone();
        change(&mut settings);
        self.persist(&settings)?;
        runtime.settings = settings;
        Ok(())
    }

    pub fn update(&self, mode: ProxyMode, address: String) -> Result<(), String> {
        let mut runtime = self.access()?;
        let mut settings = runtime.settings.clone();
        settings.proxy_mode = mode;
        settings.proxy_address = address.trim().to_owned();
        let client = client(&settings)?;
        self.persist(&settings)?;
        *runtime = Runtime { settings, client };
        Ok(())
    }

    pub fn set_directory(&self, selected: Option<PathBuf>) -> Result<(), String> {
        let mut runtime = self.access()?;
        let mut settings = runtime.settings.clone();
        let next = selected.map(|path| path.join("TrainerDock"));
        let previous = settings.download_directory.take();
        if let Some(previous) = previous.filter(|previous| Some(previous) != next.as_ref()) {
            if !settings.previous_directories.contains(&previous) {
                settings.previous_directories.push(previous);
            }
        }
        settings.download_directory = next;
        let active = self.active_root(&settings);
        std::fs::create_dir_all(&active).map_err(download::disk_error)?;
        tempfile::NamedTempFile::new_in(&active).map_err(download::disk_error)?;
        self.persist(&settings)?;
        runtime.settings = settings;
        Ok(())
    }

    fn active_root(&self, settings: &Settings) -> PathBuf {
        settings
            .download_directory
            .clone()
            .unwrap_or_else(|| self.default_downloads.clone())
    }

    fn roots(&self, settings: &Settings) -> Vec<PathBuf> {
        let mut roots = vec![self.active_root(settings)];
        for path in [
            self.default_downloads.clone(),
            self.data_dir.join("downloads"),
            self.legacy_downloads.clone(),
        ]
        .into_iter()
        .chain(settings.previous_directories.iter().cloned())
        {
            if !roots.contains(&path) {
                roots.push(path);
            }
        }
        roots
    }

    fn persist(&self, settings: &Settings) -> Result<(), String> {
        use std::io::Write;
        std::fs::create_dir_all(&self.data_dir).map_err(download::disk_error)?;
        let mut temp =
            tempfile::NamedTempFile::new_in(&self.data_dir).map_err(download::disk_error)?;
        let data = serde_json::to_vec_pretty(settings).map_err(|_| "无法保存应用设置。")?;
        temp.write_all(&data).map_err(download::disk_error)?;
        temp.as_file().sync_all().map_err(download::disk_error)?;
        temp.persist(self.data_dir.join("settings.json"))
            .map_err(download::disk_error)?;
        Ok(())
    }
}

#[cfg(windows)]
const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
#[cfg(windows)]
const APP_NAME: &str = "TrainerDock";
#[cfg(windows)]
const STARTUP_KEY: &str = "Software\\TrainerDock";
#[cfg(windows)]
const STARTUP_PATH: &str = "StartupPath";

#[cfg(windows)]
fn auto_start() -> Result<bool, String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let read = user
        .open_subkey(RUN_KEY)
        .and_then(|key| key.get_value::<String, _>(APP_NAME));
    match read {
        Ok(value) => Ok(!value.trim().is_empty()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("无法读取 Windows 开机启动设置。".into()),
    }
}

#[cfg(windows)]
pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = user
        .create_subkey(RUN_KEY)
        .map_err(|_| "无法更新 Windows 开机启动设置。")?;
    let result = if enabled {
        let exe = std::env::current_exe().map_err(|_| "无法取得 TrainerDock 的安装路径。")?;
        let windows = std::env::var_os("SystemRoot").ok_or("无法取得 Windows 目录。")?;
        let powershell =
            PathBuf::from(windows).join("System32/WindowsPowerShell/v1.0/powershell.exe");
        // Store the executable separately to stay under Windows' 260-character Run limit.
        let command = format!(
            r#""{}" -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath (Get-ItemPropertyValue 'HKCU:\{STARTUP_KEY}' '{STARTUP_PATH}') -Verb RunAs""#,
            powershell.display()
        );
        let (startup, _) = user
            .create_subkey(STARTUP_KEY)
            .map_err(|_| "无法保存开机启动路径。")?;
        startup
            .set_value(STARTUP_PATH, &dunce::simplified(&exe).as_os_str())
            .map_err(|_| "无法保存开机启动路径。")?;
        key.set_value(APP_NAME, &command)
    } else {
        key.delete_value(APP_NAME)
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) if !enabled && error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法更新 Windows 开机启动设置。".into()),
    }
}

#[cfg(windows)]
pub fn migrate_auto_start() -> Result<(), String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let value = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN_KEY)
        .and_then(|key| key.get_value::<String, _>(APP_NAME));
    if let Ok(value) = value {
        let exe = std::env::current_exe().map_err(|_| "无法取得 TrainerDock 的安装路径。")?;
        if value
            .trim()
            .trim_matches('"')
            .eq_ignore_ascii_case(&exe.to_string_lossy())
        {
            return set_auto_start(true);
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn auto_start() -> Result<bool, String> {
    Ok(false)
}

#[cfg(not(windows))]
pub fn set_auto_start(_: bool) -> Result<(), String> {
    Err("开机启动适用于 Windows。".into())
}

pub fn valid_version_key(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

pub fn canonical_in_root(root: &Path, file: &Path) -> Option<PathBuf> {
    let root = root.canonicalize().ok()?;
    let file = file.canonicalize().ok()?;
    file.starts_with(root).then_some(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_with_an_existing_webview_profile_and_preserves_user_data() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = temp.path().join("legacy");
        let current = temp.path().join("TrainerDock");
        let install_dir = temp.path().join("Program Files").join("TrainerDock");
        std::fs::create_dir_all(legacy.join("EBWebView")).unwrap();
        std::fs::create_dir_all(legacy.join("downloads")).unwrap();
        std::fs::create_dir_all(legacy.join("backups")).unwrap();
        let cache = legacy.join("EBWebView").join("profile");
        std::fs::write(&cache, b"profile").unwrap();
        #[cfg(windows)]
        let _locked = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&cache)
                .unwrap()
        };
        let original = br#"{"options":{"backupKeep":9,"maxConcurrent":3}}"#;
        std::fs::write(legacy.join("settings.json"), original).unwrap();
        std::fs::write(legacy.join("downloads").join("file"), b"download").unwrap();
        std::fs::write(legacy.join("backups").join("file"), b"backup").unwrap();
        let store = Store::load(current.clone(), &legacy, &install_dir).unwrap();
        assert!(cache.is_file());
        assert_eq!(store.settings().unwrap().options.max_concurrent, 3);
        assert!(current.join("downloads/file").is_file());
        assert!(legacy.join("backups/file").is_file());
        let roots = store.snapshot().unwrap().1;
        assert_eq!(roots[0], install_dir.join("download"));
        assert!(roots.contains(&current.join("downloads")));
        let custom_dir = temp.path().join("Custom");
        store.set_directory(Some(custom_dir.clone())).unwrap();
        let roots = store.snapshot().unwrap().1;
        assert_eq!(roots[0], custom_dir.join("TrainerDock"));
        assert!(roots.contains(&install_dir.join("download")));
        store.set_directory(None).unwrap();
        let roots = store.snapshot().unwrap().1;
        assert_eq!(roots[0], install_dir.join("download"));
        assert!(roots[0].is_dir());
        assert!(roots.contains(&custom_dir.join("TrainerDock")));
        store.set_options(Options::default()).unwrap();
        let restarted = Store::load(current, &legacy, &install_dir).unwrap();
        assert_eq!(restarted.settings().unwrap().options.max_concurrent, 2);
        assert_eq!(
            std::fs::read(legacy.join("settings.json")).unwrap(),
            original
        );
    }

    #[test]
    fn validates_proxy_and_version_keys() {
        assert!(validate_proxy("socks5h://127.0.0.1:7890").is_ok());
        assert!(validate_proxy("http://[::1]:7890").is_ok());
        for invalid in [
            "127.0.0.1:7890",
            "file:///C:/",
            "http://user:password@host:123",
            "http://host/a",
        ] {
            assert!(validate_proxy(invalid).is_err());
        }
        assert!(valid_version_key(&"0abcdef1".repeat(8)));
        assert!(!valid_version_key("../download"));
    }

    #[cfg(windows)]
    #[test]
    fn reloads_overlay_position_for_each_game() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let legacy = temp.path().join("legacy");
        let install = temp.path().join("install");
        let store = Store::load(data.clone(), &legacy, &install).unwrap();
        let left = OverlayPosition {
            monitor: Some("left".into()),
            x: 0.1,
            y: 0.4,
        };
        let right = OverlayPosition {
            monitor: Some("right".into()),
            x: 0.9,
            y: 0.7,
        };
        assert!(store.overlay_position(1).is_none());
        store.save_overlay_position(1, left.clone()).unwrap();
        store.save_overlay_position(2, right.clone()).unwrap();
        drop(store);
        let restored = Store::load(data, &legacy, &install).unwrap();
        assert!(restored.overlay_position(1) == Some(left));
        assert!(restored.overlay_position(2) == Some(right));
    }

    #[test]
    fn clamps_options_and_reads_old_settings() {
        let options = Options {
            max_concurrent: 0,
            overlay_shortcut: "alt + ~".into(),
            ..Options::default()
        }
        .normalized();
        assert_eq!(options.max_concurrent, 1);
        assert_eq!(options.overlay_shortcut, "Alt+`");
        let fallback = Options {
            overlay_shortcut: "invalid-key".into(),
            ..Options::default()
        }
        .normalized();
        assert_eq!(fallback.overlay_shortcut, "Alt+`");
        let old: Settings = serde_json::from_str(r#"{"proxyMode":"direct"}"#).unwrap();
        assert_eq!(old.options.max_concurrent, 2);
        assert!(old.options.auto_extract);
        assert!(old.options.overlay_enabled);
        assert!(old.options.auto_show_overlay);
        assert_eq!(old.options.overlay_shortcut, "Alt+`");
        assert!(matches!(old.options.close_behavior, CloseBehavior::Ask));
    }
}
