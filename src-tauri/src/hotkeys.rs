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

/// Parses a user shortcut such as `"F8"`, `"Alt+1"`, or `"Ctrl+Shift+H"` into
/// `(win32_modifiers, win32_vk, canonical_display)`.
pub fn parse_global_shortcut(raw: &str) -> Result<(u32, u32, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err("请输入有效的快捷键组合，例如 F8 或 Alt+1。".into());
    }
    let parts: Vec<&str> = trimmed.split('+').map(str::trim).collect();
    let Some((&base_raw, mod_parts)) = parts.split_last() else {
        return Err("请输入有效的快捷键组合。".into());
    };
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    for part in mod_parts {
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" if !ctrl => ctrl = true,
            "alt" if !alt => alt = true,
            "shift" if !shift => shift = true,
            _ => return Err("修饰键仅支持 Ctrl、Alt、Shift（不支持 Win 键）。".into()),
        }
    }
    let has_modifier = ctrl || alt || shift;
    let upper = base_raw.to_ascii_uppercase();
    let (vk, key_label, standalone_allowed): (u32, String, bool) =
        if let Some(num) = upper.strip_prefix('F').and_then(|s| s.parse::<u32>().ok()) {
            if !(1..=12).contains(&num) {
                return Err("功能键仅支持 F1 至 F12。".into());
            }
            (112 + (num - 1), format!("F{num}"), true)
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
                _ => return Err("不支持该按键，请使用 F1~F12 或 Ctrl/Alt/Shift 组合键。".into()),
            }
        };

    if !standalone_allowed && !has_modifier {
        return Err("普通字母、数字与符号键请搭配 Ctrl、Alt 或 Shift 使用（如 Alt+1），避免影响正常游戏操作。".into());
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

#[cfg(windows)]
mod imp {
    use std::sync::{mpsc, Arc, Mutex};

    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::{
        System::Threading::GetCurrentThreadId,
        UI::{
            Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey},
            WindowsAndMessaging::{GetMessageW, PostThreadMessageW, MSG, WM_HOTKEY, WM_QUIT},
        },
    };

    use super::{parse_global_shortcut, HotkeyBinding};

    const WM_RELOAD: u32 = 0x0400 + 42;

    #[derive(Clone)]
    struct Entry {
        mods: u32,
        vk: u32,
        trainer_id: u64,
        key: String,
        label: String,
    }

    #[derive(Default)]
    struct Inner {
        thread_id: Option<u32>,
        desired: Vec<Entry>,
    }

    #[derive(Default)]
    pub struct GlobalHotkeys(Arc<Mutex<Inner>>);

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
                    let _ = unsafe { PostThreadMessageW(tid, WM_RELOAD, 0, 0) };
                    let _ = tx.send(tid);
                    let mut active: Vec<(i32, Entry)> = Vec::new();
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
                            for (id, _) in active.drain(..) {
                                unsafe {
                                    UnregisterHotKey(std::ptr::null_mut(), id);
                                }
                            }
                            let next = shared.lock().map(|g| g.desired.clone()).unwrap_or_default();
                            for (idx, entry) in next.into_iter().enumerate() {
                                let hot_id = (idx as i32) + 1;
                                let ok = unsafe {
                                    RegisterHotKey(
                                        std::ptr::null_mut(),
                                        hot_id,
                                        entry.mods,
                                        entry.vk,
                                    )
                                };
                                if ok != 0 {
                                    active.push((hot_id, entry));
                                }
                            }
                        } else if msg.message == WM_HOTKEY {
                            let hot_id = msg.wParam as i32;
                            if let Some((_, entry)) =
                                active.iter().find(|(id, _)| *id == hot_id).cloned()
                            {
                                let _ = app.state::<crate::panel::Panel>().trigger_bound_control(
                                    entry.trainer_id,
                                    &entry.key,
                                    &entry.label,
                                );
                            }
                        }
                    }
                })
                .ok()?;
            let tid = rx.recv().ok()?;
            guard.thread_id = Some(tid);
            Some(tid)
        }

        pub fn sync(&self, app: &AppHandle, trainer_id: Option<u64>, bindings: &[HotkeyBinding]) {
            let entries: Vec<Entry> = match trainer_id {
                Some(id) => bindings
                    .iter()
                    .filter_map(|b| {
                        let (mods, vk, _) = parse_global_shortcut(&b.shortcut).ok()?;
                        Some(Entry {
                            mods,
                            vk,
                            trainer_id: id,
                            key: b.key.clone(),
                            label: b.label.clone(),
                        })
                    })
                    .collect(),
                None => Vec::new(),
            };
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
            let Some(tid) = self.ensure_thread(app) else {
                return;
            };
            if let Ok(mut guard) = self.0.lock() {
                guard.desired = entries;
                unsafe {
                    PostThreadMessageW(tid, WM_RELOAD, 0, 0);
                }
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
    use super::HotkeyBinding;
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct GlobalHotkeys;

    impl GlobalHotkeys {
        pub fn sync(&self, _: &AppHandle, _: Option<u64>, _: &[HotkeyBinding]) {}
        pub fn shutdown(&self) {}
    }
}

pub use imp::GlobalHotkeys;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_function_keys_and_modifier_combos_and_rejects_bare_letters() {
        let (mods, vk, text) = parse_global_shortcut("f8").unwrap();
        assert_eq!(mods, MOD_NOREPEAT_FLAG);
        assert_eq!(vk, 119);
        assert_eq!(text, "F8");

        let (mods, vk, text) = parse_global_shortcut("alt + 1").unwrap();
        assert_eq!(mods, MOD_NOREPEAT_FLAG | MOD_ALT_FLAG);
        assert_eq!(vk, u32::from(b'1'));
        assert_eq!(text, "Alt+1");

        assert!(parse_global_shortcut("w").is_err());
        assert!(parse_global_shortcut("1").is_err());
        assert!(parse_global_shortcut("Ctrl+Alt+Delete").is_err());
    }
}
