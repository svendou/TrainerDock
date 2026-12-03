use std::{ffi::OsStr, io::Write, os::windows::ffi::OsStrExt, time::Duration};

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;
use windows_sys::Win32::{
    Foundation::ERROR_CANCELLED,
    UI::{
        Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW},
        WindowsAndMessaging::SW_SHOWNORMAL,
    },
};

#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Update>>);

#[derive(Serialize)]
pub struct AppUpdateInfo {
    version: String,
    notes: Option<String>,
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<AppUpdateInfo>, String> {
    let mut pending = pending.0.lock().await;
    let update = app
        .updater_builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| format!("更新服务配置有误：{error}"))?
        .check()
        .await
        .map_err(|error| format!("暂时无法检查应用更新：{error}"))?;
    *pending = update;
    let Some(update) = pending.as_ref() else {
        return Ok(None);
    };
    let notes = match &update.body {
        Some(notes) => Some(notes.clone()),
        None => fetch_release_notes(&update.version).await,
    };
    Ok(Some(AppUpdateInfo {
        version: update.version.clone(),
        notes,
    }))
}

async fn fetch_release_notes(version: &str) -> Option<String> {
    reqwest::Client::new()
        .get(format!(
            "https://raw.githubusercontent.com/svendou/TrainerDock/v{version}/release-notes/v{version}.md"
        ))
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .text()
        .await
        .ok()
}

#[derive(Clone, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum InstallProgress {
    Downloading { downloaded: u64, total: Option<u64> },
    Verifying,
    Installing,
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    version: String,
    progress: Channel<InstallProgress>,
    state: State<'_, PendingUpdate>,
) -> Result<(), String> {
    let pending = state.0.try_lock().map_err(|_| "正在检查或安装应用更新。")?;
    let mut update = pending
        .as_ref()
        .filter(|update| update.version == version)
        .ok_or("待安装的版本已变更，请重新打开更新提示。")?
        .clone();
    update.timeout = Some(Duration::from_secs(120));
    let mut downloaded = 0;
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress.send(InstallProgress::Downloading { downloaded, total });
            },
            || {
                let _ = progress.send(InstallProgress::Verifying);
            },
        )
        .await
        .map_err(|error| format!("下载或校验更新失败：{error}"))?;

    let _ = progress.send(InstallProgress::Installing);
    crate::blocking(move || {
        launch_installer(&bytes)?;
        app.exit(0);
        Ok(())
    })
    .await
}

fn launch_installer(bytes: &[u8]) -> Result<(), String> {
    let directory = tempfile::Builder::new()
        .prefix("TrainerDock-update-")
        .tempdir()
        .map_err(crate::download::disk_error)?;
    let path = directory.path().join("TrainerDock-update.exe");
    {
        let mut installer =
            std::fs::File::create_new(&path).map_err(crate::download::disk_error)?;
        installer
            .write_all(bytes)
            .map_err(crate::download::disk_error)?;
        installer.sync_all().map_err(crate::download::disk_error)?;
    }
    let wide = |text: &OsStr| text.encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let file = wide(dunce::simplified(&path).as_os_str());
    let verb = wide(OsStr::new("runas"));
    let args = wide(OsStr::new("/P /R /UPDATE"));
    let mut launch = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        lpParameters: args.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    if unsafe { ShellExecuteExW(&mut launch) } == 0 {
        let error = std::io::Error::last_os_error();
        return Err(if error.raw_os_error() == Some(ERROR_CANCELLED as i32) {
            "已取消 Windows 管理员授权。".into()
        } else {
            format!("无法打开更新安装程序：{error}")
        });
    }
    // The elevated installer may still need its executable after TrainerDock exits.
    let _ = directory.keep();
    Ok(())
}
