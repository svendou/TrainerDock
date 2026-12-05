use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    title: String,
    platform: &'static str,
    version: String,
}

impl Game {
    #[cfg_attr(not(windows), allow(dead_code))]
    fn new(title: String, platform: &'static str, version: String) -> Self {
        Self {
            title,
            platform,
            version,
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
                            games.push(Game::new(
                                title,
                                "Steam",
                                field("buildid").unwrap_or_default(),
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
                                games.push(Game::new(
                                    title.into(),
                                    "Epic",
                                    entry["AppVersion"].as_str().unwrap_or_default().into(),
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
                        games.push(Game::new(
                            title,
                            "GOG",
                            game.get_value("ver").unwrap_or_default(),
                        ));
                    }
                }
            }
        }
    }
    for letter in b'C'..=b'Z' {
        let drive = PathBuf::from(format!("{}:\\", letter as char));
        if !drive.is_dir() {
            continue;
        }
        let mut xbox_roots = vec![drive.join("XboxGames")];
        if let Ok(bytes) = fs::read(drive.join(".GamingRoot")) {
            if let Some(rel) = parse_gaming_root(&bytes) {
                xbox_roots.push(drive.join(rel));
            }
        }
        xbox_roots.sort();
        xbox_roots.dedup();
        for root in xbox_roots {
            let Ok(entries) = fs::read_dir(&root) else {
                continue;
            };
            for entry in entries.flatten() {
                let folder = entry.path();
                if !folder.is_dir() {
                    continue;
                }
                for base in [folder.join("Content"), folder] {
                    let Ok(xml) = fs::read_to_string(base.join("MicrosoftGame.config")) else {
                        continue;
                    };
                    if let Some((title, version)) = parse_xbox_config(&xml) {
                        games.push(Game::new(title, "Xbox", version));
                        break;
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

fn vdf_value(line: &str, key: &str) -> Option<String> {
    let mut fields = line.trim().split('"');
    if fields.next()? != "" || fields.next()? != key {
        return None;
    }
    fields.next()?;
    let value = fields.next()?.replace("\\\\", "\\");
    (!value.is_empty()).then_some(value)
}

/// Resolve a selected game executable, including executables in Binaries/Win64,
/// to the installed Steam app that owns its directory.
pub fn steam_app_id(exe: &std::path::Path) -> Option<u32> {
    let game = exe.ancestors().skip(1).find(|dir| {
        let Some(common) = dir.parent() else {
            return false;
        };
        common
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("common"))
            && common
                .parent()
                .and_then(|p| p.file_name())
                .is_some_and(|name| name.eq_ignore_ascii_case("steamapps"))
    })?;
    let folder = game.file_name()?;
    let steamapps = game.parent()?.parent()?;
    for entry in std::fs::read_dir(steamapps).ok()?.flatten() {
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|n| n.strip_prefix("appmanifest_"))
            .and_then(|n| n.strip_suffix(".acf"))
            .and_then(|n| n.parse::<u32>().ok())
            .filter(|id| *id > 0)
        else {
            continue;
        };
        let Ok(data) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        let field = |key| data.lines().find_map(|line| vdf_value(line, key));
        if field("appid").and_then(|v| v.parse::<u32>().ok()) == Some(id)
            && field("installdir")
                .is_some_and(|dir| folder.eq_ignore_ascii_case(std::ffi::OsStr::new(&dir)))
        {
            return Some(id);
        }
    }
    None
}

/// Checks whether a linked game executable sits inside an installation with
/// common kernel/online anti-cheat components so the UI can warn players.
pub fn detect_anti_cheat(exe: &std::path::Path) -> Option<&'static str> {
    for dir in exe.ancestors().skip(1).take(3) {
        for marker in [
            "EasyAntiCheat",
            "EasyAntiCheat_EOS",
            "start_protected_game.exe",
            "EasyAntiCheat_x64.dll",
        ] {
            if dir.join(marker).exists() {
                return Some("Easy Anti-Cheat");
            }
        }
        for marker in ["BattlEye", "BEService_x64.exe", "BELauncher.ini"] {
            if dir.join(marker).exists() {
                return Some("BattlEye");
            }
        }
    }
    None
}

#[cfg(any(windows, test))]
fn xml_attr<'a>(tag: &'a str, attr: &str) -> Option<&'a str> {
    let needle = format!("{attr}=\"");
    let rest = tag.split_once(&needle)?.1;
    let value = rest.split('"').next()?.trim();
    (!value.is_empty()).then_some(value)
}

#[cfg(any(windows, test))]
fn parse_xbox_config(xml: &str) -> Option<(String, String)> {
    let mut title = None;
    let mut version = String::new();
    for chunk in xml.split('<') {
        let tag = chunk.split('>').next().unwrap_or_default();
        if tag.starts_with("ShellVisuals") && title.is_none() {
            title = xml_attr(tag, "DefaultDisplayName").map(str::to_owned);
        } else if tag.starts_with("Identity ") && version.is_empty() {
            if let Some(ver) = xml_attr(tag, "Version") {
                version = ver.to_owned();
            }
        }
    }
    Some((title?, version))
}

#[cfg(any(windows, test))]
fn parse_gaming_root(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 8 || &bytes[..4] != b"RGBX" {
        return None;
    }
    let units: Vec<u16> = bytes[8..]
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .take_while(|&u| u != 0)
        .collect();
    let path = String::from_utf16(&units).ok()?;
    let trimmed = path.trim_matches(['\\', '/', ' ']);
    (!trimmed.is_empty() && !trimmed.contains("..")).then(|| trimmed.to_owned())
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

    #[test]
    fn resolves_only_the_manifest_for_the_selected_installation() {
        let lib = tempfile::tempdir().unwrap();
        let apps = lib.path().join("steamapps");
        std::fs::create_dir(&apps).unwrap();
        std::fs::write(
            apps.join("appmanifest_42.acf"),
            "\"appid\" \"42\"\n\"installdir\" \"Test Game\"",
        )
        .unwrap();
        assert_eq!(
            steam_app_id(&apps.join("common/Test Game/Binaries/Win64/game.exe")),
            Some(42)
        );
        assert_eq!(
            steam_app_id(&apps.join("common/Test Game Demo/game.exe")),
            None
        );
        assert_eq!(steam_app_id(&lib.path().join("Test Game/game.exe")), None);
    }

    #[test]
    fn detects_anti_cheat_markers_in_parent_directories() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("Game/Binaries/Win64");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = bin.join("Game-Win64-Shipping.exe");
        std::fs::write(&exe, b"").unwrap();
        assert_eq!(detect_anti_cheat(&exe), None);
        std::fs::create_dir(dir.path().join("Game/EasyAntiCheat")).unwrap();
        assert_eq!(detect_anti_cheat(&exe), Some("Easy Anti-Cheat"));
    }

    #[test]
    fn parses_xbox_game_config_and_gaming_root() {
        let xml = r#"<Game configVersion="1">
            <Identity Name="Studio.Demo" Version="1.2.3.0" />
            <ShellVisuals DefaultDisplayName="Demo Adventure" />
        </Game>"#;
        assert_eq!(
            parse_xbox_config(xml),
            Some(("Demo Adventure".into(), "1.2.3.0".into()))
        );
        let mut root = b"RGBX\x01\x00\x00\x00".to_vec();
        for ch in "XboxGames\0".encode_utf16() {
            root.extend_from_slice(&ch.to_le_bytes());
        }
        assert_eq!(parse_gaming_root(&root).as_deref(), Some("XboxGames"));
    }
}
