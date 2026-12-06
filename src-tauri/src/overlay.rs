//! Always-on-top in-game mini floating overlay window (`overlay.html`).
//! Hovering the compact orb expands the controls without taking keyboard focus.

use serde::Serialize;
use tauri::AppHandle;

pub const OVERLAY_LABEL: &str = "overlay";

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    pub visible: bool,
    pub collapsed: bool,
    pub orb_offset: (f64, f64),
}

#[cfg(windows)]
mod imp {
    use std::sync::Mutex;

    use tauri::{AppHandle, Emitter, Manager};

    use crate::settings::{OverlayPosition, Store};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                GetForegroundWindow, GetWindowThreadProcessId, IsWindowVisible,
                SetForegroundWindow, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, WM_DISPLAYCHANGE,
                WM_EXITSIZEMOVE, WM_NCDESTROY,
            },
        },
    };

    use super::{OverlayStatus, OVERLAY_LABEL};

    const EXPANDED_WIDTH: f64 = 344.0;
    const MAX_HEIGHT: u32 = 512;
    const ORB_SIZE: f64 = 48.0;

    #[derive(Default)]
    struct Inner {
        last_external_hwnd: Option<isize>,
        collapsed: bool,
        auto_presented: bool,
        positioned: bool,
        game_id: Option<u64>,
        content_height: Option<u32>,
        // Position of the orb within the expanded panel in logical pixels.
        orb_offset: (f64, f64),
    }

    #[derive(Default)]
    pub struct OverlayState(Mutex<Inner>);

    fn position_fraction(position: i32, origin: i32, travel: i32) -> f64 {
        (f64::from(position - origin) / f64::from(travel.max(1))).clamp(0.0, 1.0)
    }

    fn position_coordinate(fraction: f64, origin: i32, travel: i32) -> i32 {
        origin + (fraction.clamp(0.0, 1.0) * f64::from(travel)).round() as i32
    }

    fn save_position(app: &AppHandle) -> Result<(), String> {
        let (game, offset) = {
            let state = app.state::<OverlayState>();
            let inner = state.0.lock().map_err(|_| "悬浮窗状态暂时不可用。")?;
            (
                inner.game_id,
                if inner.collapsed {
                    (0.0, 0.0)
                } else {
                    inner.orb_offset
                },
            )
        };
        let Some(id) = game else { return Ok(()) };
        let window = app
            .get_webview_window(OVERLAY_LABEL)
            .ok_or("悬浮窗未初始化。")?;
        let position = window.outer_position().map_err(|e| e.to_string())?;
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        let x = position.x + (offset.0 * scale).round() as i32;
        let y = position.y + (offset.1 * scale).round() as i32;
        let monitor = window
            .monitor_from_point(f64::from(x), f64::from(y))
            .ok()
            .flatten()
            .or_else(|| window.current_monitor().ok().flatten())
            .ok_or("无法获取显示器工作区。")?;
        let work = monitor.work_area();
        let orb = (ORB_SIZE * monitor.scale_factor()).round() as i32;
        app.state::<Store>().save_overlay_position(
            id,
            OverlayPosition {
                monitor: monitor.name().cloned(),
                x: position_fraction(x, work.position.x, work.size.width as i32 - orb),
                y: position_fraction(y, work.position.y, work.size.height as i32 - orb),
            },
        )
    }

    unsafe extern "system" fn window_messages(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        id: usize,
        data: usize,
    ) -> LRESULT {
        let app = data as *mut AppHandle;
        if msg == WM_NCDESTROY {
            unsafe {
                RemoveWindowSubclass(hwnd, Some(window_messages), id);
                drop(Box::from_raw(app));
            }
        } else if matches!(msg, WM_EXITSIZEMOVE | WM_DISPLAYCHANGE) {
            let handle = unsafe { (*app).clone() };
            let thread_handle = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                if msg == WM_EXITSIZEMOVE {
                    if let Err(error) = save_position(&thread_handle) {
                        eprintln!("{error}");
                    }
                } else {
                    restore_position(&thread_handle);
                }
            });
        }
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    pub fn watch_position(app: &AppHandle) -> Result<(), String> {
        let window = app
            .get_webview_window(OVERLAY_LABEL)
            .ok_or("悬浮窗未初始化。")?;
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0;
        let handle = Box::into_raw(Box::new(app.clone()));
        if unsafe { SetWindowSubclass(hwnd, Some(window_messages), 1, handle as usize) } == 0 {
            unsafe {
                drop(Box::from_raw(handle));
            }
            return Err("无法监听悬浮窗移动。".into());
        }
        Ok(())
    }

    fn restore_position(app: &AppHandle) {
        let current = status(app);
        if let Ok(mut inner) = app.state::<OverlayState>().0.lock() {
            inner.positioned = false;
        }
        if current.visible {
            let _ = present(app, current.collapsed, false, false);
        }
    }

    pub fn track_game(app: &AppHandle, id: u64) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Ok(mut inner) = handle.state::<OverlayState>().0.lock() {
                if inner.game_id == Some(id) {
                    return;
                }
                inner.game_id = Some(id);
            }
            restore_position(&handle);
            let _ = handle.emit("panel:updated", id);
        });
    }

    #[cfg(test)]
    #[test]
    fn positions_follow_monitor_work_area_even_with_negative_origins() {
        let west = position_fraction(-1800, -1920, 1860);
        assert_eq!(position_coordinate(west, -1920, 1860), -1800);
        // A removed display uses the same relative anchor on the remaining screen.
        assert_eq!(position_coordinate(west, 0, 1240), 80);
        assert_eq!(
            position_coordinate(position_fraction(2000, 0, 1240), 0, 1240),
            1240
        );
    }

    fn external_foreground_hwnd() -> Option<isize> {
        let fg = unsafe { GetForegroundWindow() };
        if fg.is_null() || unsafe { IsWindowVisible(fg) } == 0 {
            return None;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(fg, &mut pid);
        }
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        Some(fg as isize)
    }

    fn restore_hwnd(raw: Option<isize>) {
        let Some(raw) = raw else {
            return;
        };
        let hwnd = raw as HWND;
        if unsafe { IsWindowVisible(hwnd) } != 0 {
            unsafe {
                SetForegroundWindow(hwnd);
            }
        }
    }

    pub fn status(app: &AppHandle) -> OverlayStatus {
        let visible = app
            .get_webview_window(OVERLAY_LABEL)
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let (collapsed, orb_offset) = app
            .state::<OverlayState>()
            .0
            .lock()
            .map(|g| (g.collapsed, g.orb_offset))
            .unwrap_or_default();
        OverlayStatus {
            visible,
            collapsed,
            orb_offset,
        }
    }

    pub fn present(
        app: &AppHandle,
        collapsed: bool,
        focus: bool,
        auto_presented: bool,
    ) -> Result<OverlayStatus, String> {
        if !app.state::<Store>().settings()?.options.overlay_enabled {
            return Err("悬浮小窗已关闭，可在设置中开启。".into());
        }
        let ext_fg = external_foreground_hwnd();
        let window = app
            .get_webview_window(OVERLAY_LABEL)
            .ok_or("悬浮控制舱尚未初始化。")?;
        let saved = {
            let state = app.state::<OverlayState>();
            let inner = state.0.lock().map_err(|_| "悬浮窗状态暂时不可用。")?;
            if inner.positioned {
                None
            } else {
                inner.game_id
            }
        }
        .and_then(|id| app.state::<Store>().overlay_position(id));
        let monitor = saved
            .as_ref()
            .and_then(|position| {
                let name = position.monitor.as_ref()?;
                window
                    .available_monitors()
                    .ok()?
                    .into_iter()
                    .find(|m| m.name() == Some(name))
            })
            .or_else(|| window.current_monitor().ok().flatten())
            .or_else(|| window.primary_monitor().ok().flatten())
            .ok_or("无法获取显示器工作区。")?;
        let work = monitor.work_area();
        let scale = monitor.scale_factor();
        let px = |dip: f64| (dip * scale).round() as i32;
        let width =
            px(if collapsed { ORB_SIZE } else { EXPANDED_WIDTH }).min(work.size.width as i32);
        let origin = work.position;
        let right = origin.x + work.size.width as i32;
        let bottom = origin.y + work.size.height as i32;
        let pos = window.outer_position().map_err(|e| e.to_string())?;
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0;
        let visible = unsafe { IsWindowVisible(hwnd) } != 0;
        // Window queries can dispatch to the UI thread. Never hold the state lock across them.
        let (x, y, height, orb_offset) = {
            let state = app.state::<OverlayState>();
            let mut inner = state.0.lock().map_err(|_| "悬浮窗状态暂时不可用。")?;
            let height = px(if collapsed {
                ORB_SIZE
            } else {
                f64::from(inner.content_height.unwrap_or(MAX_HEIGHT))
            })
            .min(work.size.height as i32);
            if let Some(hwnd) = ext_fg {
                inner.last_external_hwnd = Some(hwnd);
            }
            if !visible {
                inner.auto_presented = auto_presented;
            }
            let orb_width = px(ORB_SIZE).min(work.size.width as i32);
            let orb_height = px(ORB_SIZE).min(work.size.height as i32);
            let (orb_x, orb_y) = if !inner.positioned {
                saved.as_ref().map_or(
                    (right - px(ORB_SIZE + 20.0), origin.y + px(72.0)),
                    |position| {
                        (
                            position_coordinate(
                                position.x,
                                origin.x,
                                work.size.width as i32 - orb_width,
                            ),
                            position_coordinate(
                                position.y,
                                origin.y,
                                work.size.height as i32 - orb_height,
                            ),
                        )
                    },
                )
            } else if inner.collapsed {
                (pos.x, pos.y)
            } else {
                (
                    pos.x + px(inner.orb_offset.0),
                    pos.y + px(inner.orb_offset.1),
                )
            };
            let orb_x = orb_x.clamp(origin.x, right - orb_width);
            let orb_y = orb_y.clamp(origin.y, bottom - orb_height);
            let (left, top) = if collapsed {
                (orb_x, orb_y)
            } else if inner.positioned && !inner.collapsed {
                // Keep the top edge still when filters or row counts change.
                // Only move far enough to keep the orb inside the smaller panel.
                (pos.x, pos.y.max(orb_y + px(ORB_SIZE).min(height) - height))
            } else {
                (orb_x + px(ORB_SIZE) - width, orb_y)
            };
            let x = left.clamp(origin.x, right - width);
            let y = top.clamp(origin.y, bottom - height);
            if !collapsed {
                inner.orb_offset = (f64::from(orb_x - x) / scale, f64::from(orb_y - y) / scale);
            }
            inner.positioned = true;
            inner.collapsed = collapsed;
            (x, y, height, inner.orb_offset)
        };
        let flags = if focus { 0 } else { SWP_NOACTIVATE };
        if unsafe { SetWindowPos(hwnd, HWND_TOPMOST, x, y, width, height, flags) } == 0 {
            return Err("Windows 无法调整悬浮窗。".into());
        }
        if !visible {
            window.show().map_err(|e| e.to_string())?;
        }
        if focus {
            let _ = window.set_focus();
        } else if !visible && unsafe { GetForegroundWindow() } == hwnd {
            restore_hwnd(ext_fg);
        }

        let out = OverlayStatus {
            visible: true,
            collapsed,
            orb_offset,
        };
        let _ = app.emit("overlay:state", out);
        Ok(out)
    }

    pub fn dismiss(app: &AppHandle, restore_focus: bool) -> OverlayStatus {
        let target_hwnd = app.state::<OverlayState>().0.lock().ok().and_then(|mut g| {
            g.auto_presented = false;
            g.last_external_hwnd
        });
        if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
            let _ = window.hide();
        }
        if restore_focus {
            restore_hwnd(target_hwnd);
        }
        let out = OverlayStatus {
            visible: false,
            ..Default::default()
        };
        let _ = app.emit("overlay:state", out);
        out
    }

    pub fn toggle(app: &AppHandle, focus: bool) -> Result<OverlayStatus, String> {
        let cur = status(app);
        if !cur.visible {
            present(app, !focus, focus, false)
        } else if cur.collapsed {
            present(app, false, focus, false)
        } else {
            app.emit_to(OVERLAY_LABEL, "overlay:collapse", focus)
                .map_err(|e| e.to_string())?;
            Ok(cur)
        }
    }

    pub fn set_collapsed(
        app: &AppHandle,
        collapsed: bool,
        restore_focus: bool,
    ) -> Result<OverlayStatus, String> {
        let cur = status(app);
        if !cur.visible || cur.collapsed == collapsed {
            return Ok(cur);
        }
        let res = present(app, collapsed, false, false)?;
        // Avoid taking focus back from a window the user has already activated.
        if collapsed
            && restore_focus
            && app
                .get_webview_window(OVERLAY_LABEL)
                .and_then(|window| window.hwnd().ok())
                .is_some_and(|hwnd| unsafe { GetForegroundWindow() } == hwnd.0)
        {
            let target = app
                .state::<OverlayState>()
                .0
                .lock()
                .ok()
                .and_then(|g| g.last_external_hwnd);
            restore_hwnd(target);
        }
        Ok(res)
    }

    pub fn fit_content(app: &AppHandle, height: u32) -> Result<(), String> {
        let cur = status(app);
        if !cur.visible || cur.collapsed {
            return Ok(());
        }
        let height = height.clamp(ORB_SIZE as u32, MAX_HEIGHT);
        {
            let state = app.state::<OverlayState>();
            let mut inner = state.0.lock().map_err(|_| "悬浮窗状态暂时不可用。")?;
            if inner.content_height == Some(height) {
                return Ok(());
            }
            inner.content_height = Some(height);
        }
        present(app, false, false, false).map(|_| ())
    }

    pub fn auto_present_on_connect(app: &AppHandle) {
        let _ = app.emit("panel:updated", 0u64);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !status(&handle).visible {
                let _ = present(&handle, true, false, true);
            }
        });
    }

    pub fn notify_session_ended(app: &AppHandle) {
        let _ = app.emit("overlay:session-ended", ());
        let _ = app.emit("panel:updated", 0u64);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let should_dismiss = handle
                .state::<OverlayState>()
                .0
                .lock()
                .map(|mut g| {
                    g.game_id = None;
                    g.auto_presented && g.collapsed
                })
                .unwrap_or(false);
            if should_dismiss {
                dismiss(&handle, false);
            }
        });
    }
}

#[cfg(not(windows))]
mod imp {
    use super::OverlayStatus;
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct OverlayState;

    pub fn status(_: &AppHandle) -> OverlayStatus {
        OverlayStatus::default()
    }
    pub fn present(_: &AppHandle, _: bool, _: bool, _: bool) -> Result<OverlayStatus, String> {
        Err("悬浮窗仅适用于 Windows。".into())
    }
    pub fn dismiss(_: &AppHandle, _: bool) -> OverlayStatus {
        OverlayStatus::default()
    }
    pub fn toggle(_: &AppHandle, _: bool) -> Result<OverlayStatus, String> {
        Err("悬浮窗仅适用于 Windows。".into())
    }
    pub fn set_collapsed(_: &AppHandle, _: bool, _: bool) -> Result<OverlayStatus, String> {
        Err("悬浮窗仅适用于 Windows。".into())
    }
}

pub use imp::OverlayState;
#[cfg(windows)]
pub use imp::{
    auto_present_on_connect, dismiss, notify_session_ended, toggle, track_game, watch_position,
};

#[tauri::command]
pub fn overlay_status(app: AppHandle) -> OverlayStatus {
    imp::status(&app)
}

#[tauri::command]
pub fn toggle_overlay(app: AppHandle, focus: Option<bool>) -> Result<OverlayStatus, String> {
    imp::toggle(&app, focus.unwrap_or(true))
}

#[tauri::command]
pub fn show_overlay(
    app: AppHandle,
    collapsed: Option<bool>,
    focus: Option<bool>,
) -> Result<OverlayStatus, String> {
    imp::present(
        &app,
        collapsed.unwrap_or(false),
        focus.unwrap_or(true),
        false,
    )
}

#[tauri::command]
pub fn hide_overlay(app: AppHandle, restore_focus: Option<bool>) -> OverlayStatus {
    imp::dismiss(&app, restore_focus.unwrap_or(true))
}

#[cfg(windows)]
#[tauri::command]
pub fn fit_overlay_content(app: AppHandle, height: u32) -> Result<(), String> {
    imp::fit_content(&app, height)
}

#[tauri::command]
pub fn set_overlay_collapsed(
    app: AppHandle,
    collapsed: bool,
    restore_focus: Option<bool>,
) -> Result<OverlayStatus, String> {
    imp::set_collapsed(&app, collapsed, restore_focus.unwrap_or(true))
}

#[cfg(windows)]
#[tauri::command]
pub fn set_overlay_acrylic(window: tauri::WebviewWindow, enabled: bool) -> bool {
    use crate::system::{set_window_material, WindowMaterial};
    use tauri::Manager;

    if window.label() != OVERLAY_LABEL {
        return false;
    }
    let state = imp::status(window.app_handle());
    set_window_material(
        &window,
        (enabled && state.visible && !state.collapsed).then_some(WindowMaterial::Acrylic),
    )
}

#[tauri::command]
pub fn open_main_from_overlay(app: AppHandle, trainer_id: Option<u64>) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
        #[cfg(windows)]
        crate::tray::hide_icon(&app);
    }
    if let Some(id) = trainer_id {
        let _ = app.emit("main:open-trainer", id);
    }
    Ok(())
}
