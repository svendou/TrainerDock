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
#[derive(Clone, Copy)]
pub enum WindowMaterial {
    Mica { light: bool },
    Acrylic,
}

#[cfg(windows)]
pub fn set_window_material(
    window: &tauri::WebviewWindow,
    material: Option<WindowMaterial>,
) -> bool {
    use windows_sys::Win32::{
        Graphics::Dwm::{
            DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMSBT_MAINWINDOW, DWMSBT_NONE,
            DWMSBT_TRANSIENTWINDOW, DWMWA_SYSTEMBACKDROP_TYPE, DWMWA_USE_IMMERSIVE_DARK_MODE,
        },
        UI::Controls::MARGINS,
    };

    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    let backdrop = match material {
        Some(WindowMaterial::Mica { .. }) => DWMSBT_MAINWINDOW,
        Some(WindowMaterial::Acrylic) => DWMSBT_TRANSIENTWINDOW,
        None => DWMSBT_NONE,
    };
    let set = |attribute: i32, value: i32| unsafe {
        DwmSetWindowAttribute(hwnd.0, attribute as u32, (&value as *const i32).cast(), 4) >= 0
    };
    if !set(DWMWA_SYSTEMBACKDROP_TYPE, backdrop) {
        return false;
    }
    if let Some(material) = material {
        let dark = !matches!(material, WindowMaterial::Mica { light: true });
        set(DWMWA_USE_IMMERSIVE_DARK_MODE, i32::from(dark));
    }

    let inset = if material.is_some() { -1 } else { 0 };
    let margins = MARGINS {
        cxLeftWidth: inset,
        cxRightWidth: inset,
        cyTopHeight: inset,
        cyBottomHeight: inset,
    };
    if unsafe { DwmExtendFrameIntoClientArea(hwnd.0, &margins) } < 0 {
        set(DWMWA_SYSTEMBACKDROP_TYPE, DWMSBT_NONE);
        return false;
    }
    material.is_some()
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
    use std::{
        os::windows::{
            ffi::OsStringExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        path::Path,
        process::Command,
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };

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
    fn elevated_exit_code(inner: &str) -> Result<Option<i32>, String> {
        let script = format!(
            "try {{ $p = Start-Process -FilePath (Join-Path $PSHOME powershell.exe) -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}' -ErrorAction Stop; exit $p.ExitCode }} catch {{ if ($_.Exception.NativeErrorCode -eq 1223) {{ exit 1223 }}; exit 1 }}",
            encode_script(inner)
        );
        Ok(powershell(&script)
            .map_err(|_| "无法启动 PowerShell。")?
            .status
            .code())
    }

    pub fn is_elevated() -> bool {
        unsafe { windows_sys::Win32::UI::Shell::IsUserAnAdmin() != 0 }
    }

    fn elevated(inner: &str) -> Result<(), String> {
        match elevated_exit_code(inner)? {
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

    pub fn launch_game_file(file: &Path) -> Result<(), String> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

        let dir = file.parent().ok_or("找不到游戏目录。")?;
        let wide = |p: &Path| {
            dunce::simplified(p)
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<_>>()
        };
        let exe = wide(file);
        let cwd = wide(dir);
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                exe.as_ptr(),
                std::ptr::null(),
                cwd.as_ptr(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err(format!(
                "Windows 无法启动游戏程序（错误 {}）。",
                result as isize
            ));
        }
        Ok(())
    }

    pub fn restart_self_elevated() -> Result<(), String> {
        if is_elevated() {
            return Ok(());
        }
        let exe = std::env::current_exe().map_err(|_| "无法取得 TrainerDock 的安装路径。")?;
        launch_elevated(&exe)
    }

    pub fn running_images() -> Vec<String> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Vec::new();
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut images = Vec::new();
        let mut available = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
        while available != 0 {
            let end = entry
                .szExeFile
                .iter()
                .position(|&letter| letter == 0)
                .unwrap_or(entry.szExeFile.len());
            images.push(
                std::ffi::OsString::from_wide(&entry.szExeFile[..end])
                    .to_string_lossy()
                    .to_lowercase(),
            );
            available = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
        }
        images.sort();
        images.dedup();
        images
    }

    pub fn stop_file(file: &Path) -> Result<(), String> {
        let file = dunce::simplified(file);
        let script = format!(
            r#"$target = {path}
               $retry = $false
               foreach ($p in [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($target))) {{
                   try {{
                       $path = $p.Path
                       if (!$path) {{ $retry = $retry -or !$p.HasExited; continue }}
                       if ($path -ne $target) {{ continue }}
                       $handle = $p.Handle
                       if (!$p.HasExited) {{
                           if (!$p.CloseMainWindow() -or !$p.WaitForExit(8000)) {{
                               if (!$p.HasExited) {{ exit 6 }}
                           }}
                       }}
                   }} catch {{
                       if (!$p.HasExited) {{ $retry = $true }}
                   }} finally {{
                       $p.Dispose()
                   }}
               }}
               if ($retry) {{ exit 5 }}
               exit 0"#,
            path = ps_quote(&file.to_string_lossy()),
        );
        let mut code = powershell(&script)
            .map_err(|_| "无法启动 Windows 进程管理。")?
            .status
            .code();
        if code == Some(5) && !is_elevated() {
            code = elevated_exit_code(&script)?;
        }
        match code {
            Some(0) => Ok(()),
            Some(6) => Err("修改器仍在运行，请在原窗口确认退出后再启动。".into()),
            Some(1223) => Err("已取消管理员授权，修改器仍在运行。".into()),
            _ => Err("Windows 无法关闭此修改器，请在原窗口中关闭。".into()),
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

    pub fn restart_self_elevated() -> Result<(), String> {
        Err("管理员启动仅适用于 Windows。".into())
    }

    pub fn running_images() -> Vec<String> {
        Vec::new()
    }

    pub fn is_elevated() -> bool {
        false
    }

    pub fn stop_file(_: &Path) -> Result<(), String> {
        Err("结束进程仅适用于 Windows。".into())
    }
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn does_not_force_kill_a_windowless_process_or_its_namesake() {
        use std::{os::windows::process::CommandExt, process::Command};

        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let name = format!("TrainerDockStopTest{}.exe", std::process::id());
        let requested = first.path().join(&name);
        let other = second.path().join(&name);
        let ping = Path::new(&std::env::var_os("SystemRoot").unwrap()).join("System32/ping.exe");
        std::fs::copy(&ping, &requested).unwrap();
        std::fs::copy(&ping, &other).unwrap();
        let start = |path: &Path| {
            Command::new(path)
                .args(["-t", "127.0.0.1"])
                .creation_flags(0x0800_0000)
                .spawn()
                .unwrap()
        };
        let mut requested_process = start(&requested);
        let mut other_process = start(&other);
        let result = stop_file(&requested);
        let stopped = requested_process.try_wait().unwrap().is_some();
        let other_running = other_process.try_wait().unwrap().is_none();
        let _ = requested_process.kill();
        let _ = other_process.kill();
        let _ = requested_process.wait();
        let _ = other_process.wait();
        assert!(result.is_err());
        assert!(!stopped && other_running);
    }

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
