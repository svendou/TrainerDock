use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    /// Stable identifier such as `steam:1245620`, used to link a trainer to a game.
    pub id: String,
    title: String,
    platform: &'static str,
    version: String,
    can_launch: bool,
    /// Launcher URI or executable path. Never sent to the UI.
    #[serde(skip)]
    pub launch: String,
}

impl Game {
    #[cfg_attr(not(windows), allow(dead_code))]
    fn new(
        id: String,
        title: String,
        platform: &'static str,
        version: String,
        launch: String,
    ) -> Self {
        Self {
            id,
            title,
            platform,
            version,
            can_launch: !launch.is_empty(),
            launch,
        }
    }
}

#[cfg(windows)]
pub fn scan() -> Vec<Game> {
    use std::{fs, path::PathBuf};
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        RegKey,
    };

    let mut games = Vec::new();
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE);
    if let Ok(key) = user.open_subkey(r"Software\Valve\Steam") {
        if let Ok(path) = key.get_value::<String, _>("SteamPath") {
            let root = PathBuf::from(path);
            let mut libraries = vec![root.clone()];
            if let Ok(data) = fs::read_to_string(root.join("steamapps/libraryfolders.vdf")) {
                libraries.extend(
                    data.lines()
                        .filter_map(|line| vdf_value(line, "path"))
                        .map(PathBuf::from),
                );
            }
            libraries.sort();
            libraries.dedup();
            for library in libraries {
                let steamapps = library.join("steamapps");
                let Ok(entries) = fs::read_dir(&steamapps) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Some(file) = path.file_name().and_then(|name| name.to_str()) else {
                        continue;
                    };
                    if !file.starts_with("appmanifest_") || !file.ends_with(".acf") {
                        continue;
                    }
                    let Ok(data) = fs::read_to_string(path) else {
                        continue;
                    };
                    let field = |key| data.lines().find_map(|line| vdf_value(line, key));
                    if let (Some(title), Some(folder)) = (field("name"), field("installdir")) {
                        if steamapps.join("common").join(folder).is_dir() {
                            let app = field("appid").unwrap_or_default();
                            let launch =
                                if app.bytes().all(|b| b.is_ascii_digit()) && !app.is_empty() {
                                    format!("steam://rungameid/{app}")
                                } else {
                                    String::new()
                                };
                            games.push(Game::new(
                                format!("steam:{app}"),
                                title,
                                "Steam",
                                field("buildid").unwrap_or_default(),
                                launch,
                            ));
                        }
                    }
                }
            }
        }
    }
    if let Some(program_data) = std::env::var_os("ProgramData") {
        let manifest =
            PathBuf::from(program_data).join("Epic/UnrealEngineLauncher/LauncherInstalled.dat");
        if let Ok(data) = fs::read(manifest) {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&data) {
                if let Some(entries) = json["InstallationList"].as_array() {
                    for entry in entries {
                        let Some(path) = entry["InstallLocation"].as_str().map(PathBuf::from)
                        else {
                            continue;
                        };
                        if path.is_dir() {
                            let title = entry["DisplayName"]
                                .as_str()
                                .or_else(|| path.file_name().and_then(|name| name.to_str()));
                            if let Some(title) = title {
                                let app = entry["AppName"].as_str().unwrap_or_default();
                                let safe = |value: &str| {
                                    value
                                        .chars()
                                        .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
                                };
                                let namespace = entry["NamespaceId"].as_str().unwrap_or_default();
                                let item = entry["ItemId"].as_str().unwrap_or_default();
                                let launch = if app.is_empty() || !safe(app) {
                                    String::new()
                                } else if !namespace.is_empty()
                                    && !item.is_empty()
                                    && safe(namespace)
                                    && safe(item)
                                {
                                    format!("com.epicgames.launcher://apps/{namespace}%3A{item}%3A{app}?action=launch&silent=true")
                                } else {
                                    format!("com.epicgames.launcher://apps/{app}?action=launch&silent=true")
                                };
                                games.push(Game::new(
                                    format!("epic:{app}"),
                                    title.into(),
                                    "Epic",
                                    entry["AppVersion"].as_str().unwrap_or_default().into(),
                                    launch,
                                ));
                            }
                        }
                    }
                }
            }
        }
    }
    for registry in [
        r"SOFTWARE\WOW6432Node\GOG.com\Games",
        r"SOFTWARE\GOG.com\Games",
    ] {
        if let Ok(entries) = machine.open_subkey(registry) {
            for id in entries.enum_keys().flatten() {
                let Ok(game) = entries.open_subkey(&id) else {
                    continue;
                };
                if let (Ok(title), Ok(path)) = (
                    game.get_value::<String, _>("gameName"),
                    game.get_value::<String, _>("path"),
                ) {
                    if PathBuf::from(path).is_dir() {
                        let exe = game
                            .get_value::<String, _>("exe")
                            .ok()
                            .filter(|exe| PathBuf::from(exe).is_file())
                            .unwrap_or_default();
                        games.push(Game::new(
                            format!("gog:{id}"),
                            title,
                            "GOG",
                            game.get_value("ver").unwrap_or_default(),
                            exe,
                        ));
                    }
                }
            }
        }
    }
    games.sort_by(|a, b| {
        a.title
            .cmp(&b.title)
            .then_with(|| a.platform.cmp(b.platform))
    });
    games.dedup_by(|a, b| a.title == b.title && a.platform == b.platform);
    games
}

#[cfg(any(windows, test))]
fn vdf_value(line: &str, key: &str) -> Option<String> {
    let mut fields = line.trim().split('"');
    if fields.next()? != "" || fields.next()? != key {
        return None;
    }
    fields.next()?;
    let value = fields.next()?.replace("\\\\", "\\");
    (!value.is_empty()).then_some(value)
}

#[cfg(not(windows))]
pub fn scan() -> Vec<Game> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_steam_field_without_matching_prefixes() {
        assert_eq!(
            vdf_value(r#"   "path"   "D:\\SteamLibrary""#, "path").as_deref(),
            Some(r"D:\SteamLibrary")
        );
        assert_eq!(vdf_value(r#""name_extra" "Demo""#, "name"), None);
    }
}
