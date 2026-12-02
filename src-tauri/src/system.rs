//! Windows integration: Windows Defender exclusions, elevated launches and
//! trainer process detection. Non-Windows builds return friendly errors so the
//! crate still compiles and tests on CI hosts.

use std::path::Path;

use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefenderStatus {
    /// Windows Defender cmdlets responded.
    pub available: bool,
    pub realtime: Option<bool>,
    /// `None` when exclusions can only be read with administrator rights.
    pub excluded: Option<bool>,
    pub directory: String,
    pub command: String,
}

/// Quotes a value for a single-quoted PowerShell string literal.
pub fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

pub fn exclusion_command(directory: &Path) -> String {
    format!(
        "Add-MpPreference -ExclusionPath {}",
        ps_quote(&directory.to_string_lossy())
    )
}

/// Encodes a script for `powershell -EncodedCommand`, avoiding any command
/// line quoting issues with user paths.
fn encode_script(script: &str) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    STANDARD.encode(bytes)
}

fn is_covered(directory: &Path, exclusions: &[String]) -> bool {
    let target = directory
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_lowercase();
    exclusions.iter().any(|entry| {
        let entry = entry.trim().trim_end_matches(['\\', '/']).to_lowercase();
        !entry.is_empty()
            && (target == entry
                || target
                    .strip_prefix(&entry)
                    .is_some_and(|rest| rest.starts_with(['\\', '/'])))
    })
}

#[cfg(windows)]
pub fn set_caption_color(window: &tauri::WebviewWindow, rgb: Option<u32>) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_COLOR_DEFAULT,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let color = rgb.map_or(DWMWA_COLOR_DEFAULT, |rgb| (rgb << 8).swap_bytes());
    // Older Windows versions keep the native theme if they reject this attribute.
    unsafe {
        DwmSetWindowAttribute(
            hwnd.0,
            DWMWA_CAPTION_COLOR as u32,
            (&color as *const u32).cast(),
            std::mem::size_of_val(&color) as u32,
        );
    }
}

#[cfg(windows)]
mod imp {
    use std::{os::windows::process::CommandExt, path::Path, process::Command};

    use super::*;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn powershell(script: &str) -> std::io::Result<std::process::Output> {
        Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-EncodedCommand",
                &encode_script(script),
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
    }

    /// Runs `inner` in an elevated PowerShell (UAC prompt) and waits for it.
    fn elevated(inner: &str) -> Result<(), String> {
        let script = format!(
            "try {{ $p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}'; exit $p.ExitCode }} catch {{ exit 1223 }}",
            encode_script(inner)
        );
        let output = powershell(&script).map_err(|_| "无法启动 PowerShell。")?;
        match output.status.code() {
            Some(0) => Ok(()),
            Some(1223) => Err("已取消管理员授权。".into()),
            _ => {
                Err("Windows Defender 拒绝了此操作，请确认未被组织策略或其他杀毒软件管理。".into())
            }
        }
    }

    pub fn defender_status(directory: &Path) -> DefenderStatus {
        let script = "$ErrorActionPreference='Stop'; $s = Get-MpComputerStatus; $p = Get-MpPreference; [pscustomobject]@{ rt = [bool]$s.RealTimeProtectionEnabled; ex = @($p.ExclusionPath | Where-Object { $_ }) } | ConvertTo-Json -Compress";
        let mut status = DefenderStatus {
            available: false,
            realtime: None,
            excluded: None,
            directory: directory.to_string_lossy().into_owned(),
            command: exclusion_command(directory),
        };
        let Ok(output) = powershell(script) else {
            return status;
        };
        let text = String::from_utf8_lossy(&output.stdout);
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text.trim()) else {
            return status;
        };
        status.available = true;
        status.realtime = value["rt"].as_bool();
        let exclusions: Vec<String> = match &value["ex"] {
            serde_json::Value::Array(items) => items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect(),
            serde_json::Value::String(item) => vec![item.clone()],
            _ => Vec::new(),
        };
        // Standard users only see a placeholder such as "N/A: Must be an administrator…".
        if !exclusions.iter().any(|entry| entry.starts_with("N/A")) {
            status.excluded = Some(is_covered(directory, &exclusions));
        }
        status
    }

    pub fn add_exclusion(directory: &Path) -> Result<(), String> {
        std::fs::create_dir_all(directory).map_err(crate::download::disk_error)?;
        elevated(&exclusion_command(directory))
    }

    pub fn launch_elevated(file: &Path) -> Result<(), String> {
        let folder = file.parent().unwrap_or(file);
        let script = format!(
            "try {{ Start-Process -FilePath {} -WorkingDirectory {} -Verb RunAs; exit 0 }} catch {{ exit 1223 }}",
            ps_quote(&file.to_string_lossy()),
            ps_quote(&folder.to_string_lossy())
        );
        let output = powershell(&script).map_err(|_| "无法启动 PowerShell。")?;
        match output.status.code() {
            Some(0) => Ok(()),
            Some(1223) => Err("已取消管理员授权，修改器未启动。".into()),
            _ => Err("无法以管理员身份启动修改器。".into()),
        }
    }

    pub fn running_images() -> Vec<String> {
        let Ok(output) = Command::new("tasklist.exe")
            .args(["/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return Vec::new();
        };
        let text = String::from_utf8_lossy(&output.stdout);
        let mut images: Vec<String> = text
            .lines()
            .filter_map(|line| line.strip_prefix('"')?.split('"').next())
            .map(str::to_lowercase)
            .collect();
        images.sort();
        images.dedup();
        images
    }

    pub fn stop_image(name: &str) -> Result<(), String> {
        let output = Command::new("taskkill.exe")
            .args(["/F", "/IM", name])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|_| "无法结束修改器进程。")?;
        if output.status.success() {
            Ok(())
        } else {
            Err("无法结束修改器。若修改器以管理员身份运行，请在修改器窗口中关闭它。".into())
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::path::Path;

    use super::*;

    pub fn defender_status(directory: &Path) -> DefenderStatus {
        DefenderStatus {
            available: false,
            realtime: None,
            excluded: None,
            directory: directory.to_string_lossy().into_owned(),
            command: exclusion_command(directory),
        }
    }

    pub fn add_exclusion(_: &Path) -> Result<(), String> {
        Err("Windows Defender 设置仅适用于 Windows。".into())
    }

    pub fn launch_elevated(_: &Path) -> Result<(), String> {
        Err("管理员启动仅适用于 Windows。".into())
    }

    pub fn running_images() -> Vec<String> {
        Vec::new()
    }

    pub fn stop_image(_: &str) -> Result<(), String> {
        Err("结束进程仅适用于 Windows。".into())
    }
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_and_matches_exclusions() {
        assert_eq!(ps_quote("C:\\Bob's"), "'C:\\Bob''s'");
        let dir = Path::new("D:\\Games\\TrainerDock");
        assert!(is_covered(dir, &["d:\\games".into()]));
        assert!(is_covered(dir, &["D:\\Games\\TrainerDock\\".into()]));
        assert!(!is_covered(dir, &["D:\\Gam".into()]));
        assert!(!is_covered(dir, &["".into()]));
        assert_eq!(encode_script("a"), "YQA=");
    }
}
