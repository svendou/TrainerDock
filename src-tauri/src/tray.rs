use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, WebviewWindow,
};

const TRAY_ID: &str = "trainerdock-tray";

pub fn setup(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "tray-open", "打开 TrainerDock", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出程序", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let icon = app.default_window_icon().ok_or(tauri::Error::InvalidIcon(
        std::io::Error::other("缺少应用图标").into(),
    ))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon.clone())
        .tooltip("TrainerDock")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => restore(app),
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                restore(tray.app_handle());
            }
        })
        .build(app)?
        .set_visible(false)
}

#[tauri::command]
pub fn hide_to_tray(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let tray = app.tray_by_id(TRAY_ID).ok_or("系统托盘暂时不可用。")?;
    tray.set_visible(true).map_err(|error| error.to_string())?;
    if let Err(error) = window.hide() {
        let _ = tray.set_visible(false);
        return Err(format!("无法收起窗口：{error}"));
    }
    Ok(())
}

fn restore(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.show().is_ok() {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_visible(false);
        }
    }
}
