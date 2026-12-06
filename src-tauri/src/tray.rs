use tauri::{
    menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, WebviewWindow,
};

const TRAY_ID: &str = "trainerdock-tray";

fn build_menu<M: Manager<tauri::Wry>>(
    manager: &M,
    running: Option<(String, bool)>,
) -> tauri::Result<Menu<tauri::Wry>> {
    let overlay = MenuItem::with_id(
        manager,
        "tray-overlay",
        "游戏内悬浮小窗",
        true,
        None::<&str>,
    )?;
    let open = MenuItem::with_id(manager, "tray-open", "打开 TrainerDock", true, None::<&str>)?;
    let quit = MenuItem::with_id(manager, "tray-quit", "退出程序", true, None::<&str>)?;
    if let Some((title, in_background)) = running {
        let status = MenuItem::with_id(
            manager,
            "tray-status",
            format!("运行中：{title}"),
            false,
            None::<&str>,
        )?;
        let toggle = MenuItem::with_id(
            manager,
            "tray-toggle-trainer",
            if in_background {
                "显示修改器原窗口"
            } else {
                "转入后台运行"
            },
            true,
            None::<&str>,
        )?;
        let stop = MenuItem::with_id(
            manager,
            "tray-stop-trainer",
            "停止当前修改器",
            true,
            None::<&str>,
        )?;
        let sep = PredefinedMenuItem::separator(manager)?;
        let items: [&dyn IsMenuItem<tauri::Wry>; 7] =
            [&status, &overlay, &toggle, &stop, &sep, &open, &quit];
        Menu::with_items(manager, &items)
    } else {
        let items: [&dyn IsMenuItem<tauri::Wry>; 3] = [&overlay, &open, &quit];
        Menu::with_items(manager, &items)
    }
}

pub fn refresh(app: &AppHandle, running: Option<(String, bool)>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_menu(app, running) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

pub fn setup(app: &App) -> tauri::Result<()> {
    let menu = build_menu(app, None)?;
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
            "tray-overlay" => {
                if app
                    .state::<crate::settings::Store>()
                    .settings()
                    .is_ok_and(|s| !s.options.overlay_enabled)
                {
                    use tauri::Emitter;
                    restore(app);
                    let _ = app.emit_to("main", "main:open-overlay-settings", ());
                } else {
                    let _ = crate::overlay::toggle(app, false);
                }
            }
            "tray-toggle-trainer" => {
                let store = app.state::<crate::settings::Store>();
                if let Ok(Some(active)) = app.state::<crate::panel::Panel>().active_session(&store)
                {
                    let _ = app
                        .state::<crate::panel::Panel>()
                        .set_background(active.id, !active.background);
                }
            }
            "tray-stop-trainer" => {
                use tauri_plugin_dialog::DialogExt;
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let operations = app.state::<crate::TrainerOperations>();
                    let Ok(_operation) = operations.begin() else {
                        return;
                    };
                    match app.state::<crate::panel::Panel>().stop_active() {
                        Ok(true) => {
                            app.state::<crate::hotkeys::GlobalHotkeys>().refresh(&app);
                            refresh(&app, None);
                            crate::overlay::notify_session_ended(&app);
                        }
                        Err(error) => app.dialog().message(error).title("停止修改器").show(|_| {}),
                        Ok(false) => {}
                    }
                });
            }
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

pub fn hide_icon(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
    }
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
        hide_icon(app);
    }
}
