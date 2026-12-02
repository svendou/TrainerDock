use serde::Serialize;

pub const TRAINER_ID: u64 = 20607;
// The catalog key identifies the FLiNG attachment dated 2026-11-26.
pub const VERSION_KEY: &str = "4dcbc121de38ad19e58b6b42b96f0bedfe21c82f99923675fb859a97571f71e0";

pub fn matches_file(file: &std::path::Path) -> bool {
    file.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("The Ascent v1.0-v20261119 Plus 21 Trainer.exe")
                || name.eq_ignore_ascii_case("The.Ascent.v1.0-v20261119.Plus.21.Trainer-FLiNG.exe")
        })
}

#[derive(Clone, Copy, Serialize)]
pub struct Shortcut {
    label: &'static str,
    key: u16,
}

pub const SHORTCUTS: [Shortcut; 8] = [
    Shortcut {
        label: "无限生命",
        key: 1,
    },
    Shortcut {
        label: "无限能量",
        key: 2,
    },
    Shortcut {
        label: "无限战术充能",
        key: 3,
    },
    Shortcut {
        label: "无限体力与闪避",
        key: 4,
    },
    Shortcut {
        label: "无限弹药与无需换弹",
        key: 5,
    },
    Shortcut {
        label: "超级精准",
        key: 6,
    },
    Shortcut {
        label: "快速射击",
        key: 7,
    },
    Shortcut {
        label: "立即装填",
        key: 8,
    },
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    root_id: String,
    ready: bool,
    minimized: bool,
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::Path,
        sync::{Mutex, MutexGuard},
    };
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, WAIT_TIMEOUT},
        System::{
            Com::{
                CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            },
            Threading::{GetProcessId, WaitForSingleObject},
        },
        UI::{
            Input::KeyboardAndMouse::{
                GetAsyncKeyState, GetKeyState, SendInput, INPUT, INPUT_KEYBOARD, KEYBDINPUT,
                KEYEVENTF_KEYUP, VK_CONTROL, VK_LWIN, VK_MENU, VK_NUMLOCK, VK_NUMPAD1, VK_RWIN,
                VK_SHIFT,
            },
            Shell::{
                ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
            },
            WindowsAndMessaging::{
                EnumWindows, GetForegroundWindow, GetWindow, GetWindowThreadProcessId, IsIconic,
                IsWindowVisible, PostMessageW, SetForegroundWindow, ShowWindowAsync, GW_OWNER,
                SW_RESTORE, SW_SHOWMINNOACTIVE, WM_CLOSE,
            },
        },
    };

    struct Process {
        handle: OwnedHandle,
        root_id: String,
        minimize_on_ready: bool,
    }

    impl Process {
        fn is_running(&self) -> bool {
            unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) == WAIT_TIMEOUT }
        }

        fn window(&self) -> Option<HWND> {
            let pid = unsafe { GetProcessId(self.handle.as_raw_handle()) };
            if pid == 0 || !self.is_running() {
                return None;
            }
            let mut search = (pid, std::ptr::null_mut::<std::ffi::c_void>());
            // EnumWindows invokes the callback synchronously while the search stays on this stack.
            unsafe {
                EnumWindows(
                    Some(find_window),
                    (&mut search as *mut (u32, HWND)) as LPARAM,
                )
            };
            (!search.1.is_null() && self.is_running()).then_some(search.1)
        }
    }

    unsafe extern "system" fn find_window(hwnd: HWND, param: LPARAM) -> i32 {
        let search = unsafe { &mut *(param as *mut (u32, HWND)) };
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == search.0 && IsWindowVisible(hwnd) != 0 && GetWindow(hwnd, GW_OWNER).is_null()
            {
                search.1 = hwnd;
                return 0;
            }
        }
        1
    }

    fn shell_path(path: &Path) -> Vec<u16> {
        let path = dunce::simplified(path);
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    struct ShellApartment;

    impl ShellApartment {
        fn initialize() -> Result<Self, String> {
            let flags = (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32;
            if unsafe { CoInitializeEx(std::ptr::null(), flags) } < 0 {
                return Err("无法初始化 Windows 启动服务。".into());
            }
            Ok(Self)
        }
    }

    impl Drop for ShellApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    #[derive(Default)]
    pub struct Panel(Mutex<Option<Process>>);

    impl Panel {
        fn active(&self) -> Result<MutexGuard<'_, Option<Process>>, String> {
            let mut active = self.0.lock().map_err(|_| "控制面板暂时不可用。")?;
            if active.as_ref().is_some_and(|process| !process.is_running()) {
                *active = None;
            }
            Ok(active)
        }

        pub fn start(&self, file: &Path, root_id: String) -> Result<(), String> {
            let mut active = self.active()?;
            if active.is_some() {
                return Err("已有修改器在控制面板中运行。".into());
            }
            let directory = file.parent().ok_or("无法定位修改器目录。")?;
            let path = shell_path(file);
            let directory = shell_path(directory);
            if crate::system::running_images().contains(&crate::file_name(file).to_lowercase()) {
                return Err("此版本已经在运行。关闭原窗口后再从面板启动。".into());
            }
            let _com = ShellApartment::initialize()?;
            let mut launch = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
                lpFile: path.as_ptr(),
                lpDirectory: directory.as_ptr(),
                nShow: SW_SHOWMINNOACTIVE,
                ..Default::default()
            };
            if unsafe { ShellExecuteExW(&mut launch) } == 0 {
                return Err(format!(
                    "无法启动修改器：{}",
                    std::io::Error::last_os_error()
                ));
            }
            if launch.hProcess.is_null() {
                return Err("Windows 未返回修改器进程，请从任务栏查看原窗口。".into());
            }
            *active = Some(Process {
                handle: unsafe { OwnedHandle::from_raw_handle(launch.hProcess) },
                root_id,
                minimize_on_ready: true,
            });
            Ok(())
        }

        pub fn session(&self) -> Result<Option<Session>, String> {
            let mut active = self.active()?;
            Ok(active.as_mut().map(|process| {
                let hwnd = process.window();
                if process.minimize_on_ready {
                    if let Some(hwnd) = hwnd {
                        unsafe { ShowWindowAsync(hwnd, SW_SHOWMINNOACTIVE) };
                        process.minimize_on_ready = false;
                    }
                }
                Session {
                    root_id: process.root_id.clone(),
                    ready: hwnd.is_some(),
                    minimized: hwnd.is_some_and(|hwnd| unsafe { IsIconic(hwnd) != 0 }),
                }
            }))
        }

        pub fn set_minimized(&self, minimized: bool) -> Result<(), String> {
            let mut active = self.active()?;
            let process = active.as_mut().ok_or("修改器已退出。")?;
            let hwnd = process.window().ok_or("还未找到修改器窗口。")?;
            process.minimize_on_ready = false;
            unsafe {
                let mode = if minimized {
                    SW_SHOWMINNOACTIVE
                } else {
                    SW_RESTORE
                };
                if ShowWindowAsync(hwnd, mode) == 0 {
                    return Err("无法切换原窗口，请使用任务栏。".into());
                }
                if !minimized {
                    SetForegroundWindow(hwnd);
                }
            }
            Ok(())
        }

        pub fn stop(&self, root_id: &str) -> Result<bool, String> {
            let active = self.active()?;
            let Some(process) = active.as_ref().filter(|process| process.root_id == root_id) else {
                return Ok(false);
            };
            let hwnd = process
                .window()
                .ok_or("还未找到修改器窗口，可从任务栏关闭。")?;
            if unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) } == 0 {
                return Err("无法关闭修改器，请使用原窗口关闭。".into());
            }
            Ok(true)
        }

        pub fn trigger(&self, host: &tauri::WebviewWindow, key: u16) -> Result<(), String> {
            let shortcut = SHORTCUTS
                .iter()
                .find(|shortcut| shortcut.key == key)
                .ok_or("这个快捷键尚未适配。")?;
            let active = self.active()?;
            let process = active.as_ref().ok_or("修改器已退出。")?;
            let hwnd = process.window().ok_or("还未找到修改器窗口。")?;
            let host_hwnd = host.hwnd().map_err(|_| "找不到 TrainerDock 主窗口。")?.0;
            unsafe {
                if GetForegroundWindow() != host_hwnd {
                    return Err("请先切回 TrainerDock，再触发快捷键。".into());
                }
                if IsIconic(hwnd) == 0 {
                    return Err("请先最小化原窗口，再从控制面板触发。".into());
                }
                if GetKeyState(i32::from(VK_NUMLOCK)) & 1 == 0 {
                    return Err("请先打开 Num Lock。".into());
                }
                if [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN]
                    .into_iter()
                    .any(|modifier| GetAsyncKeyState(i32::from(modifier)) < 0)
                {
                    return Err("请松开 Ctrl、Shift、Alt 或 Windows 键后重试。".into());
                }
                let mut events = [INPUT::default(); 2];
                for (event, flags) in events.iter_mut().zip([0, KEYEVENTF_KEYUP]) {
                    event.r#type = INPUT_KEYBOARD;
                    event.Anonymous.ki = KEYBDINPUT {
                        wVk: VK_NUMPAD1 + shortcut.key - 1,
                        dwFlags: flags,
                        ..Default::default()
                    };
                }
                let event_size = std::mem::size_of::<INPUT>() as i32;
                let sent = SendInput(2, events.as_ptr(), event_size);
                if sent == 1 {
                    SendInput(1, events[1..].as_ptr(), event_size);
                }
                if sent != 2 {
                    return Err("Windows 未能完整发送快捷键，请使用原窗口。".into());
                }
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
pub use windows::Panel;

#[cfg(not(windows))]
#[derive(Default)]
pub struct Panel;

#[cfg(not(windows))]
impl Panel {
    pub fn start(&self, _: &std::path::Path, _: String) -> Result<(), String> {
        Err("控制面板适用于 Windows。".into())
    }
    pub fn session(&self) -> Result<Option<Session>, String> {
        Ok(None)
    }
    pub fn set_minimized(&self, _: bool) -> Result<(), String> {
        Err("控制面板适用于 Windows。".into())
    }
    pub fn stop(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    pub fn trigger(&self, _: &tauri::WebviewWindow, _: u16) -> Result<(), String> {
        Err("控制面板适用于 Windows。".into())
    }
}
