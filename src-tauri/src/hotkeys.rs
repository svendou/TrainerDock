//! Global hotkey remapping for players without a physical numpad (laptops, TKL/60%
//! keyboards, handhelds). Hotkeys are registered with Windows only while a
//! trainer session is active in the control panel and unregistered on stop.

use crate::settings::HotkeyBinding;

#[cfg(any(windows, test))]
const MOD_ALT_FLAG: u32 = 1;
#[cfg(any(windows, test))]
const MOD_CONTROL_FLAG: u32 = 2;
#[cfg(any(windows, test))]
const MOD_SHIFT_FLAG: u32 = 4;
#[cfg(any(windows, test))]
const MOD_NOREPEAT_FLAG: u32 = 16384;

/// Parses a user shortcut such as `"F8"`, `"Alt+1"`, `"Num 1"`, or `"Ctrl+Shift+H"` into
/// `(win32_modifiers, win32_vk, canonical_display)`.
pub fn parse_global_shortcut(raw: &str) -> Result<(u32, u32, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 36 {
        return Err("请输入有效的快捷键组合，例如 F8 或 Alt+1。".into());
    }
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut rest = trimmed;
    loop {
        let lower = rest.to_ascii_lowercase();
        if let Some(after) = lower
            .strip_prefix("ctrl+")
            .or_else(|| lower.strip_prefix("control+"))
        {
            if ctrl {
                return Err("修饰键重复。".into());
            }
            ctrl = true;
            rest = rest[rest.len() - after.len()..].trim_start();
            continue;
        }
        if let Some(after) = lower.strip_prefix("ctrl +") {
            if ctrl {
                return Err("修饰键重复。".into());
            }
            ctrl = true;
            rest = rest[rest.len() - after.len()..].trim_start();
            continue;
        }
        if let Some(after) = lower
            .strip_prefix("alt+")
            .or_else(|| lower.strip_prefix("alt +"))
        {
            if alt {
                return Err("修饰键重复。".into());
            }
            alt = true;
            rest = rest[rest.len() - after.len()..].trim_start();
            continue;
        }
        if let Some(after) = lower
            .strip_prefix("shift+")
            .or_else(|| lower.strip_prefix("shift +"))
        {
            if shift {
                return Err("修饰键重复。".into());
            }
            shift = true;
            rest = rest[rest.len() - after.len()..].trim_start();
            continue;
        }
        break;
    }

    let base_raw = rest.trim();
    if base_raw.is_empty() {
        return Err("请输入有效的快捷键组合。".into());
    }
    let has_modifier = ctrl || alt || shift;
    let upper = base_raw.to_ascii_uppercase();
    let (vk, key_label, standalone_allowed): (u32, String, bool) =
        if let Some(num) = upper.strip_prefix('F').and_then(|s| s.parse::<u32>().ok()) {
            if !(1..=12).contains(&num) {
                return Err("功能键仅支持 F1 至 F12。".into());
            }
            (112 + (num - 1), format!("F{num}"), true)
        } else if let Some(numpad) = upper
            .strip_prefix("NUM ")
            .or_else(|| upper.strip_prefix("NUMPAD "))
            .or_else(|| upper.strip_prefix("NUMPAD"))
            .map(str::trim)
        {
            match numpad {
                d if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() => {
                    let digit = d.as_bytes()[0];
                    (
                        96 + u32::from(digit - b'0'),
                        format!("Num {}", digit as char),
                        true,
                    )
                }
                "." | "DECIMAL" => (110, "Num .".into(), true),
                "+" | "ADD" => (107, "Num +".into(), true),
                "-" | "–" | "−" | "SUBTRACT" => (109, "Num -".into(), true),
                "*" | "MULTIPLY" => (106, "Num *".into(), true),
                "/" | "DIVIDE" => (111, "Num /".into(), true),
                _ => return Err("不支持该小键盘按键。".into()),
            }
        } else {
            match upper.as_str() {
                "INSERT" | "INS" => (0x2D, "Insert".into(), true),
                "DELETE" | "DEL" => (0x2E, "Delete".into(), true),
                "HOME" => (0x24, "Home".into(), true),
                "END" => (0x23, "End".into(), true),
                "PAGEUP" | "PGUP" | "PAGE UP" => (0x21, "PageUp".into(), true),
                "PAGEDOWN" | "PGDN" | "PAGE DOWN" => (0x22, "PageDown".into(), true),
                "-" | "MINUS" => (0xBD, "-".into(), false),
                "=" | "EQUAL" => (0xBB, "=".into(), false),
                "[" => (0xDB, "[".into(), false),
                "]" => (0xDD, "]".into(), false),
                "\\" => (0xDC, "\\".into(), false),
                ";" => (0xBA, ";".into(), false),
                "'" => (0xDE, "'".into(), false),
                "," => (0xBC, ",".into(), false),
                "." => (0xBE, ".".into(), false),
                "/" => (0xBF, "/".into(), false),
                "`" | "~" => (0xC0, "`".into(), false),
                single if single.len() == 1 => {
                    let byte = single.as_bytes()[0];
                    if byte.is_ascii_digit() || byte.is_ascii_uppercase() {
                        (u32::from(byte), (byte as char).to_string(), false)
                    } else {
                        return Err("不支持该按键，请使用 F1~F12、字母、数字或方向功能键。".into());
                    }
                }
                _ => {
                    if upper.contains("WIN") || upper.contains("META") {
                        return Err("修饰键仅支持 Ctrl、Alt、Shift（不支持 Win 键）。".into());
                    }
                    return Err("不支持该按键，请使用 F1~F12 或 Ctrl/Alt/Shift 组合键。".into());
                }
            }
        };

    if !standalone_allowed && !has_modifier {
        return Err(
            "普通字母、数字与符号键请搭配 Ctrl、Alt 或 Shift 使用（如 Alt+1），避免影响正常游戏操作。"
                .into(),
        );
    }
    if ctrl && alt && vk == 0x2E {
        return Err("不能使用系统保留组合键 Ctrl+Alt+Delete。".into());
    }

    #[cfg(any(windows, test))]
    let mods = MOD_NOREPEAT_FLAG
        | if ctrl { MOD_CONTROL_FLAG } else { 0 }
        | if alt { MOD_ALT_FLAG } else { 0 }
        | if shift { MOD_SHIFT_FLAG } else { 0 };
    #[cfg(not(any(windows, test)))]
    let mods = u32::from(ctrl) | u32::from(alt) | u32::from(shift);

    let mut canonical = Vec::new();
    if ctrl {
        canonical.push("Ctrl".to_owned());
    }
    if alt {
        canonical.push("Alt".to_owned());
    }
    if shift {
        canonical.push("Shift".to_owned());
    }
    canonical.push(key_label);
    Ok((mods, vk, canonical.join("+")))
}

/// Generates compact numpad-free bindings (`Alt+1..0`, `Ctrl+Alt+1..0`, etc.)
/// for FLiNG options that originally require physical `Num 0..9` keys.
pub fn compact_bindings_for(items: &[(String, String)]) -> Vec<HotkeyBinding> {
    let mut used = Vec::<String>::new();
    let mut out = Vec::new();
    for (key, label) in items {
        let normalized = key.replace("数字键", "Num").replace("數字鍵", "Num");
        let mapped = if let Some(d) = normalized.strip_prefix("Num ").map(str::trim) {
            match d {
                digit if digit.len() == 1 && digit.as_bytes()[0].is_ascii_digit() => {
                    Some(format!("Alt+{digit}"))
                }
                "+" => Some("Alt+=".into()),
                "-" | "–" | "−" => Some("Alt+-".into()),
                "." => Some("Alt+.".into()),
                "/" => Some("Alt+/".into()),
                _ => None,
            }
        } else if let Some(d) = normalized.strip_prefix("Ctrl+Num ").map(str::trim) {
            if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() {
                Some(format!("Ctrl+Alt+{d}"))
            } else {
                None
            }
        } else if let Some(d) = normalized.strip_prefix("Alt+Num ").map(str::trim) {
            if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() {
                Some(format!("Alt+Shift+{d}"))
            } else {
                None
            }
        } else {
            None
        };
        let Some(candidate) = mapped else {
            continue;
        };
        let Ok((_, _, canonical)) = parse_global_shortcut(&candidate) else {
            continue;
        };
        if used
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&canonical))
        {
            continue;
        }
        used.push(canonical.clone());
        out.push(HotkeyBinding {
            key: key.clone(),
            label: label.clone(),
            shortcut: canonical,
        });
    }
    out
}

#[cfg(windows)]
mod imp {
    use std::sync::{mpsc, Arc, Mutex};

    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::{
        System::Threading::GetCurrentThreadId,
        UI::{
            Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey},
            WindowsAndMessaging::{
                GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_HOTKEY,
                WM_QUIT, WM_USER,
            },
        },
    };

    use super::parse_global_shortcut;

    const WM_RELOAD: u32 = WM_USER + 42;

    #[derive(Clone)]
    enum EntryAction {
        ToggleOverlay,
        TriggerControl {
            trainer_id: u64,
            key: String,
            label: String,
        },
    }

    #[derive(Clone)]
    struct Entry {
        mods: u32,
        vk: u32,
        action: EntryAction,
    }

    #[derive(Default)]
    struct Inner {
        thread_id: Option<u32>,
        desired: Vec<Entry>,
    }

    #[derive(Default)]
    pub struct GlobalHotkeys(Arc<Mutex<Inner>>);

    fn reload_entries(shared: &Mutex<Inner>, active: &mut Vec<(i32, Entry)>) {
        for (id, _) in active.drain(..) {
            unsafe {
                UnregisterHotKey(std::ptr::null_mut(), id);
            }
        }
        let next = shared.lock().map(|g| g.desired.clone()).unwrap_or_default();
        for (idx, entry) in next.into_iter().enumerate() {
            let hot_id = (idx as i32) + 1;
            let ok = unsafe { RegisterHotKey(std::ptr::null_mut(), hot_id, entry.mods, entry.vk) };
            if ok != 0 {
                active.push((hot_id, entry));
            }
        }
    }

    impl GlobalHotkeys {
        fn ensure_thread(&self, app: &AppHandle) -> Option<u32> {
            let mut guard = self.0.lock().ok()?;
            if let Some(id) = guard.thread_id {
                return Some(id);
            }
            let shared = self.0.clone();
            let app = app.clone();
            let (tx, rx) = mpsc::sync_channel(1);
            std::thread::Builder::new()
                .name("trainerdock-hotkeys".into())
                .spawn(move || {
                    let tid = unsafe { GetCurrentThreadId() };
                    let mut msg: MSG = unsafe { std::mem::zeroed() };
                    // Force Windows to create the thread message queue BEFORE waking callers,
                    // otherwise PostThreadMessageW fails with ERROR_INVALID_THREAD_ID.
                    unsafe {
                        PeekMessageW(
                            &mut msg,
                            std::ptr::null_mut(),
                            WM_USER,
                            WM_USER,
                            PM_NOREMOVE,
                        );
                    }
                    let _ = tx.send(tid);
                    let mut active: Vec<(i32, Entry)> = Vec::new();
                    reload_entries(&shared, &mut active);
                    loop {
                        let ret = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
                        if ret <= 0 || msg.message == WM_QUIT {
                            for (id, _) in active.drain(..) {
                                unsafe {
                                    UnregisterHotKey(std::ptr::null_mut(), id);
                                }
                            }
                            break;
                        }
                        if msg.message == WM_RELOAD {
                            reload_entries(&shared, &mut active);
                        } else if msg.message == WM_HOTKEY {
                            let hot_id = msg.wParam as i32;
                            if let Some((_, entry)) =
                                active.iter().find(|(id, _)| *id == hot_id).cloned()
                            {
                                // Run UIA / SendInput on an MTA worker thread, never on the
                                // GUI message-loop thread where IME/TSF initializes STA COM.
                                let app_for_call = app.clone();
                                let _ = tauri::async_runtime::spawn_blocking(move || {
                                    match entry.action {
                                        EntryAction::ToggleOverlay => {
                                            let handle = app_for_call.clone();
                                            let _ = app_for_call.run_on_main_thread(move || {
                                                let _ = crate::overlay::toggle(&handle, true);
                                            });
                                        }
                                        EntryAction::TriggerControl {
                                            trainer_id,
                                            key,
                                            label,
                                        } => {
                                            if app_for_call
                                                .state::<crate::panel::Panel>()
                                                .trigger_bound_control(
                                                    app_for_call
                                                        .state::<crate::settings::Store>()
                                                        .inner(),
                                                    trainer_id,
                                                    &key,
                                                    &label,
                                                )
                                                .is_ok()
                                            {
                                                use tauri::Emitter;
                                                let _ =
                                                    app_for_call.emit("panel:updated", trainer_id);
                                            }
                                        }
                                    }
                                });
                            }
                        }
                    }
                })
                .ok()?;
            let tid = rx.recv().ok()?;
            guard.thread_id = Some(tid);
            Some(tid)
        }

        pub fn refresh(&self, app: &AppHandle) {
            let store = app.state::<crate::settings::Store>();
            let mut entries = Vec::<Entry>::new();
            if let Ok(settings) = store.settings() {
                if settings.options.overlay_enabled {
                    if let Ok((mods, vk, _)) =
                        parse_global_shortcut(&settings.options.overlay_shortcut)
                    {
                        entries.push(Entry {
                            mods,
                            vk,
                            action: EntryAction::ToggleOverlay,
                        });
                    }
                }
            }
            if let Some(id) = app.state::<crate::panel::Panel>().active_id() {
                for b in store.hotkey_bindings_for(id) {
                    let Ok((mods, vk, _)) = parse_global_shortcut(&b.shortcut) else {
                        continue;
                    };
                    if entries.iter().any(|e| e.mods == mods && e.vk == vk) {
                        continue;
                    }
                    entries.push(Entry {
                        mods,
                        vk,
                        action: EntryAction::TriggerControl {
                            trainer_id: id,
                            key: b.key,
                            label: b.label,
                        },
                    });
                }
            }
            if entries.is_empty() {
                if let Ok(mut guard) = self.0.lock() {
                    guard.desired.clear();
                    if let Some(tid) = guard.thread_id {
                        unsafe {
                            PostThreadMessageW(tid, WM_RELOAD, 0, 0);
                        }
                    }
                }
                return;
            }
            if let Ok(mut guard) = self.0.lock() {
                guard.desired = entries;
            }
            let Some(tid) = self.ensure_thread(app) else {
                return;
            };
            unsafe {
                PostThreadMessageW(tid, WM_RELOAD, 0, 0);
            }
        }

        pub fn shutdown(&self) {
            if let Ok(mut guard) = self.0.lock() {
                guard.desired.clear();
                if let Some(tid) = guard.thread_id.take() {
                    unsafe {
                        PostThreadMessageW(tid, WM_QUIT, 0, 0);
                    }
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct GlobalHotkeys;

    impl GlobalHotkeys {
        pub fn refresh(&self, _: &AppHandle) {}
        pub fn shutdown(&self) {}
    }
}

pub use imp::GlobalHotkeys;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_function_keys_numpad_and_modifier_combos_and_rejects_bare_letters() {
        let (mods, vk, text) = parse_global_shortcut("f8").unwrap();
        assert_eq!(mods, MOD_NOREPEAT_FLAG);
        assert_eq!(vk, 119);
        assert_eq!(text, "F8");

        let (mods, vk, text) = parse_global_shortcut("alt + 1").unwrap();
        assert_eq!(mods, MOD_NOREPEAT_FLAG | MOD_ALT_FLAG);
        assert_eq!(vk, u32::from(b'1'));
        assert_eq!(text, "Alt+1");

        let (mods, vk, text) = parse_global_shortcut("Num 1").unwrap();
        assert_eq!(mods, MOD_NOREPEAT_FLAG);
        assert_eq!(vk, 97);
        assert_eq!(text, "Num 1");

        assert!(parse_global_shortcut("w").is_err());
        assert!(parse_global_shortcut("1").is_err());
        assert!(parse_global_shortcut("Ctrl+Alt+Delete").is_err());
    }

    #[test]
    fn builds_compact_numpad_free_bindings() {
        let sample = vec![
            ("Num 1".to_owned(), "Infinite Health".to_owned()),
            ("Ctrl+Num 1".to_owned(), "Set Gold".to_owned()),
            ("F1".to_owned(), "Activate".to_owned()),
        ];
        let mapped = compact_bindings_for(&sample);
        assert_eq!(mapped.len(), 2);
        assert_eq!(mapped[0].shortcut, "Alt+1");
        assert_eq!(mapped[1].shortcut, "Ctrl+Alt+1");
    }
}
