//! Always-on-top in-game mini floating overlay window (`overlay.html`).
//! Supports two visual states: a compact edge capsule (`264×48`) that never
//! steals game focus when auto-shown, and an expanded control pod (`344×H`)
//! that restores foreground focus to the game window upon dismissal.

use serde::Serialize;
use tauri::AppHandle;

pub const OVERLAY_LABEL: &str = "overlay";

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    pub visible: bool,
    pub collapsed: bool,
}

#[cfg(windows)]
mod imp {
    use std::sync::Mutex;

    use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow};
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId, IsWindowVisible, SetForegroundWindow,
            SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
        },
    };

    use super::{OverlayStatus, OVERLAY_LABEL};

    const EXPANDED_WIDTH: f64 = 344.0;
    const DEFAULT_EXPANDED_HEIGHT: f64 = 432.0;
    const MIN_EXPANDED_HEIGHT: f64 = 188.0;
    const MAX_EXPANDED_HEIGHT: f64 = 560.0;
    const COLLAPSED_WIDTH: f64 = 264.0;
    const COLLAPSED_HEIGHT: f64 = 48.0;
    const EDGE_MARGIN: f64 = 20.0;
    const TOP_OFFSET: f64 = 72.0;

    struct Inner {
        last_external_hwnd: Option<isize>,
        collapsed: bool,
        auto_presented: bool,
        positioned: bool,
        expanded_height: f64,
    }

    impl Default for Inner {
        fn default() -> Self {
            Self {
                last_external_hwnd: None,
                collapsed: false,
                auto_presented: false,
                positioned: false,
                expanded_height: DEFAULT_EXPANDED_HEIGHT,
            }
        }
    }

    #[derive(Default)]
    pub struct OverlayState(Mutex<Inner>);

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

    fn apply_geometry(window: &WebviewWindow, inner: &mut Inner, collapsed: bool) {
        let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
        let monitor = window
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| window.primary_monitor().ok().flatten());
        let (target_w, target_h) = if collapsed {
            (COLLAPSED_WIDTH, COLLAPSED_HEIGHT)
        } else {
            (EXPANDED_WIDTH, inner.expanded_height)
        };
        let phys_w = (target_w * scale).round() as i32;
        let phys_h = (target_h * scale).round() as i32;

        if !inner.positioned {
            if let Some(mon) = &monitor {
                let work = mon.work_area();
                let right = work.position.x + work.size.width as i32;
                let x = right - phys_w - (EDGE_MARGIN * scale).round() as i32;
                let y = work.position.y + (TOP_OFFSET * scale).round() as i32;
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
            inner.positioned = true;
        } else if inner.collapsed != collapsed {
            let prev_w = if inner.collapsed {
                COLLAPSED_WIDTH
            } else {
                EXPANDED_WIDTH
            };
            let prev_phys_w = (prev_w * scale).round() as i32;
            if let Ok(pos) = window.outer_position() {
                let mut next_x = pos.x + prev_phys_w - phys_w;
                let mut next_y = pos.y;
                if let Some(mon) = &monitor {
                    let work = mon.work_area();
                    let min_x = work.position.x + 8;
                    let max_x = (work.position.x + work.size.width as i32 - phys_w - 8).max(min_x);
                    let min_y = work.position.y + 8;
                    let max_y = (work.position.y + work.size.height as i32 - phys_h - 8).max(min_y);
                    next_x = next_x.clamp(min_x, max_x);
                    next_y = next_y.clamp(min_y, max_y);
                }
                let _ = window.set_position(PhysicalPosition::new(next_x, next_y));
            }
        }

        inner.collapsed = collapsed;
        let _ = window.set_size(LogicalSize::new(target_w, target_h));
    }

    pub fn status(app: &AppHandle) -> OverlayStatus {
        let visible = app
            .get_webview_window(OVERLAY_LABEL)
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let collapsed = app
            .state::<OverlayState>()
            .0
            .lock()
            .map(|g| g.collapsed)
            .unwrap_or(false);
        OverlayStatus { visible, collapsed }
    }

    pub fn present(
        app: &AppHandle,
        collapsed: bool,
        focus: bool,
        auto_presented: bool,
    ) -> Result<OverlayStatus, String> {
        let ext_fg = external_foreground_hwnd();
        let window = app
            .get_webview_window(OVERLAY_LABEL)
            .ok_or("悬浮控制舱尚未初始化。")?;
        {
            let state = app.state::<OverlayState>();
            let mut inner = state.0.lock().map_err(|_| "悬浮窗状态暂时不可用。")?;
            if let Some(hwnd) = ext_fg {
                inner.last_external_hwnd = Some(hwnd);
            }
            inner.auto_presented = auto_presented;
            apply_geometry(&window, &mut inner, collapsed);
        }

        let _ = window.show();
        if let Ok(hwnd) = window.hwnd() {
            let flags =
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | if focus { 0 } else { SWP_NOACTIVATE };
            unsafe {
                SetWindowPos(hwnd.0, HWND_TOPMOST, 0, 0, 0, 0, flags);
                if focus {
                    SetForegroundWindow(hwnd.0);
                }
            }
        }
        if focus {
            let _ = window.set_focus();
        } else {
            restore_hwnd(ext_fg);
        }

        let out = OverlayStatus {
            visible: true,
            collapsed,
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
            collapsed: false,
        };
        let _ = app.emit("overlay:state", out);
        out
    }

    pub fn toggle(app: &AppHandle, focus: bool) -> Result<OverlayStatus, String> {
        let cur = status(app);
        if !cur.visible || cur.collapsed {
            present(app, false, focus, false)
        } else {
            Ok(dismiss(app, true))
        }
    }

    pub fn set_collapsed(
        app: &AppHandle,
        collapsed: bool,
        restore_focus: bool,
    ) -> Result<OverlayStatus, String> {
        let target_hwnd = external_foreground_hwnd().or_else(|| {
            app.state::<OverlayState>()
                .0
                .lock()
                .ok()
                .and_then(|g| g.last_external_hwnd)
        });
        let res = present(app, collapsed, !collapsed, false)?;
        if collapsed && restore_focus {
            restore_hwnd(target_hwnd);
        }
        Ok(res)
    }

    pub fn resize_expanded(app: &AppHandle, height: f64) -> Result<(), String> {
        if !height.is_finite() {
            return Ok(());
        }
        let clamped = height.clamp(MIN_EXPANDED_HEIGHT, MAX_EXPANDED_HEIGHT);
        let window = app
            .get_webview_window(OVERLAY_LABEL)
            .ok_or("悬浮控制舱尚未初始化。")?;
        let should_apply = {
            let state = app.state::<OverlayState>();
            let mut inner = state.0.lock().map_err(|_| "悬浮窗状态暂时不可用。")?;
            if (inner.expanded_height - clamped).abs() < 1.0 {
                return Ok(());
            }
            inner.expanded_height = clamped;
            !inner.collapsed
        };
        if should_apply {
            let _ = window.set_size(LogicalSize::new(EXPANDED_WIDTH, clamped));
            if let Ok(pos) = window.outer_position() {
                let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
                let phys_h = (clamped * scale).round() as i32;
                if let Some(mon) = window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .or_else(|| window.primary_monitor().ok().flatten())
                {
                    let work = mon.work_area();
                    let max_y = (work.position.y + work.size.height as i32 - phys_h - 8)
                        .max(work.position.y + 8);
                    if pos.y > max_y {
                        let _ = window.set_position(PhysicalPosition::new(pos.x, max_y));
                    }
                }
            }
        }
        Ok(())
    }

    pub fn auto_present_on_connect(app: &AppHandle) {
        let _ = app.emit("panel:updated", 0u64);
        let cur = status(app);
        if !cur.visible {
            let _ = present(app, true, false, true);
        }
    }

    pub fn notify_session_ended(app: &AppHandle) {
        let _ = app.emit("panel:updated", 0u64);
        let should_dismiss = app
            .state::<OverlayState>()
            .0
            .lock()
            .map(|g| g.auto_presented && g.collapsed)
            .unwrap_or(false);
        if should_dismiss {
            dismiss(app, false);
        }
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
    pub fn resize_expanded(_: &AppHandle, _: f64) -> Result<(), String> {
        Ok(())
    }
}

pub use imp::OverlayState;
#[cfg(windows)]
pub use imp::{auto_present_on_connect, dismiss, notify_session_ended, toggle};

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

#[tauri::command]
pub fn set_overlay_collapsed(
    app: AppHandle,
    collapsed: bool,
    restore_focus: Option<bool>,
) -> Result<OverlayStatus, String> {
    imp::set_collapsed(&app, collapsed, restore_focus.unwrap_or(true))
}

#[tauri::command]
pub fn resize_overlay(app: AppHandle, height: f64) -> Result<(), String> {
    imp::resize_expanded(&app, height)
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
