use serde::Serialize;

#[cfg(windows)]
#[path = "panel_controls.rs"]
mod controls;

pub const TRAINER_ID: u64 = 20607;
// The catalog key identifies the FLiNG attachment dated 2026-11-26.
pub const VERSION_KEY: &str = "4dcbc121de38ad19e58b6b42b96f0bedfe21c82f99923675fb859a97571f71e0";

#[derive(Clone, Copy)]
pub struct Profile {
    pub version_key: &'static str,
    pub title: &'static str,
    pub requires_admin: bool,
    pub shortcuts: &'static [ProfileShortcut],
    names: &'static [&'static str],
}

impl Profile {
    pub fn matches_file(self, file: &std::path::Path) -> bool {
        file.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                self.names
                    .iter()
                    .any(|known| name.eq_ignore_ascii_case(known))
            })
    }
}

pub fn profile(id: u64) -> Option<Profile> {
    match id {
        TRAINER_ID => Some(Profile {
            version_key: VERSION_KEY,
            title: "The Ascent · v1.0–v20261119",
            requires_admin: false,
            shortcuts: &SHORTCUTS,
            names: &[
                "The Ascent v1.0-v20261119 Plus 21 Trainer.exe",
                "The.Ascent.v1.0-v20261119.Plus.21.Trainer-FLiNG.exe",
            ],
        }),
        39826 => Some(Profile {
            version_key: "b02baba879eb778ce27b4e84663e86a1a48ad7e337e6773773a458d6917e4e6e",
            title: "黑神话：悟空 · v1.0–v1.0.20",
            requires_admin: true,
            shortcuts: &WUKONG_SHORTCUTS,
            names: &["Black Myth Wukong v1.0-v1.0.20 Plus 44 Trainer.exe"],
        }),
        _ => None,
    }
}

#[derive(Clone, Copy)]
pub struct ProfileShortcut {
    label: &'static str,
    key: u16,
}

#[derive(Clone, Serialize)]
pub struct Shortcut {
    label: String,
    key: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChordKey {
    Char(char),
    Function(u8),
    Insert,
    Delete,
    Home,
    End,
    PageUp,
    PageDown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Chord {
    ctrl: bool,
    alt: bool,
    shift: bool,
    numpad: bool,
    key: ChordKey,
}

impl Chord {
    fn safe_in_number_field(self) -> bool {
        matches!(self.key, ChordKey::Function(_))
            || (self.ctrl
                && !self.alt
                && !self.shift
                && matches!(self.key, ChordKey::Char('0'..='9')))
    }
}

fn parse_chord(raw_key: &str) -> Option<Chord> {
    let normalized = raw_key.replace("数字键", "Num").replace("數字鍵", "Num");
    let mut chord = Chord {
        ctrl: false,
        alt: false,
        shift: false,
        numpad: false,
        key: ChordKey::Char(' '),
    };
    let mut suffix = normalized.trim();
    while !suffix.starts_with("Num ") {
        let Some((modifier, rest)) = suffix.split_once('+') else {
            break;
        };
        match modifier.trim() {
            "Ctrl" if !chord.ctrl => chord.ctrl = true,
            "Alt" if !chord.alt => chord.alt = true,
            "Shift" if !chord.shift => chord.shift = true,
            _ => return None,
        }
        suffix = rest.trim_start();
    }
    if let Some(numpad_key) = suffix.strip_prefix("Num ") {
        chord.numpad = true;
        suffix = numpad_key.trim();
    }
    let upper = suffix.to_ascii_uppercase();
    if !chord.numpad {
        if let Some(num) = upper.strip_prefix('F').and_then(|s| s.parse::<u8>().ok()) {
            if (1..=12).contains(&num) {
                chord.key = ChordKey::Function(num);
                return Some(chord);
            }
            return None;
        }
        match upper.as_str() {
            "INSERT" | "INS" => {
                chord.key = ChordKey::Insert;
                return Some(chord);
            }
            "DELETE" | "DEL" => {
                if chord.ctrl && chord.alt {
                    return None;
                }
                chord.key = ChordKey::Delete;
                return Some(chord);
            }
            "HOME" => {
                chord.key = ChordKey::Home;
                return Some(chord);
            }
            "END" => {
                chord.key = ChordKey::End;
                return Some(chord);
            }
            "PAGEUP" | "PGUP" | "PAGE UP" => {
                chord.key = ChordKey::PageUp;
                return Some(chord);
            }
            "PAGEDOWN" | "PGDN" | "PAGE DOWN" => {
                chord.key = ChordKey::PageDown;
                return Some(chord);
            }
            _ => {}
        }
    }
    let mut chars = suffix.chars();
    let key = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    if key.is_ascii_digit()
        || (chord.numpad && matches!(key, '.' | '+' | '-' | '–' | '−' | '*' | '/'))
    {
        chord.key = ChordKey::Char(if matches!(key, '–' | '−') {
            '-'
        } else {
            key
        });
        return Some(chord);
    }
    if !chord.numpad && key.is_ascii_alphabetic() && (chord.ctrl || chord.alt || chord.shift) {
        chord.key = ChordKey::Char(key.to_ascii_uppercase());
        return Some(chord);
    }
    None
}

pub fn shortcuts(
    options: Vec<crate::catalog::TrainerOption>,
    profile: Option<Profile>,
) -> Vec<Shortcut> {
    let mut chords = Vec::new();
    let mut shortcuts = Vec::new();
    for option in options {
        let Some(chord) = parse_chord(&option.key) else {
            continue;
        };
        if chords.contains(&chord) {
            continue;
        }
        chords.push(chord);
        shortcuts.push(Shortcut {
            label: option.label,
            key: option.key,
        });
    }
    if shortcuts.is_empty() {
        if let Some(profile) = profile {
            shortcuts.extend(profile.shortcuts.iter().map(|shortcut| Shortcut {
                label: shortcut.label.to_owned(),
                key: format!("Num {}", shortcut.key),
            }));
        }
    }
    shortcuts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_numpad_and_number_row_shortcuts() {
        let numpad = parse_chord("Ctrl+Num /").unwrap();
        assert!(numpad.ctrl && numpad.numpad);
        assert_eq!(numpad.key, ChordKey::Char('/'));
        let number_row = parse_chord("Alt+1").unwrap();
        assert!(number_row.alt && !number_row.numpad);
        assert_eq!(number_row.key, ChordKey::Char('1'));
        assert_eq!(parse_chord("Alt+Num –"), parse_chord("Alt+Num -"));
        assert_eq!(parse_chord("Num +").unwrap().key, ChordKey::Char('+'));
        assert_eq!(parse_chord("F1").unwrap().key, ChordKey::Function(1));
        assert_eq!(parse_chord("Ctrl+F12").unwrap().key, ChordKey::Function(12));
        assert!(parse_chord("Ctrl+Alt+Delete").is_none());
        assert!(parse_chord("Alt+Alt+1").is_none());
    }

    #[test]
    fn distinguishes_shortcuts_that_can_edit_a_focused_number() {
        for key in ["Ctrl+Num 4", "Ctrl+4", "F8"] {
            assert!(parse_chord(key).unwrap().safe_in_number_field());
        }
        for key in ["Num 4", "Num +", "Alt+Num 4", "Ctrl+Delete", "Ctrl+V"] {
            assert!(!parse_chord(key).unwrap().safe_in_number_field());
        }
    }
}

pub const SHORTCUTS: [ProfileShortcut; 8] = [
    ProfileShortcut {
        label: "无限生命",
        key: 1,
    },
    ProfileShortcut {
        label: "无限能量",
        key: 2,
    },
    ProfileShortcut {
        label: "无限战术充能",
        key: 3,
    },
    ProfileShortcut {
        label: "无限体力与闪避",
        key: 4,
    },
    ProfileShortcut {
        label: "无限弹药与无需换弹",
        key: 5,
    },
    ProfileShortcut {
        label: "超级精准",
        key: 6,
    },
    ProfileShortcut {
        label: "快速射击",
        key: 7,
    },
    ProfileShortcut {
        label: "立即装填",
        key: 8,
    },
];

const WUKONG_SHORTCUTS: [ProfileShortcut; 10] = [
    ProfileShortcut {
        label: "无敌模式／无视伤害判定",
        key: 1,
    },
    ProfileShortcut {
        label: "无限生命",
        key: 2,
    },
    ProfileShortcut {
        label: "无限法力",
        key: 3,
    },
    ProfileShortcut {
        label: "无限气力",
        key: 4,
    },
    ProfileShortcut {
        label: "无限棍势",
        key: 5,
    },
    ProfileShortcut {
        label: "无限葫芦使用次数",
        key: 6,
    },
    ProfileShortcut {
        label: "法术瞬间冷却",
        key: 7,
    },
    ProfileShortcut {
        label: "变身瞬间冷却",
        key: 8,
    },
    ProfileShortcut {
        label: "无限变身时间",
        key: 9,
    },
    ProfileShortcut {
        label: "无限化身技元气",
        key: 0,
    },
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    file_name: String,
    instance_id: u32,
    root_id: String,
    key: String,
    ready: bool,
    game_connection: GameConnection,
    background: bool,
    shortcuts: Vec<Shortcut>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSession {
    pub file_name: String,
    pub id: u64,
    pub instance_id: u32,
    pub root_id: String,
    pub key: String,
    pub ready: bool,
    pub game_connection: GameConnection,
    pub background: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GameConnection {
    WaitingForGame,
    WaitingForTrainer,
    Connected,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Control {
    key: String,
    label: String,
    enabled: bool,
    checked: Option<bool>,
    value: Option<String>,
    switchable: bool,
}

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Dispatch {
    #[default]
    NotSent,
    Uncertain,
    Sent,
}

#[derive(Default, Serialize)]
pub struct ActionTrace {
    pub value: Option<&'static str>,
    pub dispatch: Dispatch,
}

#[derive(Serialize)]
pub struct ActionReport {
    #[serde(flatten)]
    pub result: ControlResult,
    pub trace: ActionTrace,
    pub error: Option<String>,
}

impl ActionTrace {
    pub fn report(
        self,
        result: Result<ControlResult, String>,
        detailed: bool,
    ) -> Result<ActionReport, String> {
        match result {
            Ok(result) => Ok(ActionReport {
                result,
                trace: self,
                error: None,
            }),
            Err(error) if detailed => Ok(ActionReport {
                result: ControlResult::default(),
                trace: self,
                error: Some(error),
            }),
            Err(error) => Err(error),
        }
    }
}

#[derive(Default, Serialize)]
pub struct ControlResult {
    pub pending: bool,
    checked: Option<bool>,
    value: Option<String>,
}

#[cfg(windows)]
mod windows {
    use super::*;
    use ::windows::Win32::UI::Accessibility::IUIAutomationElement;
    use std::{
        os::windows::{
            ffi::{OsStrExt, OsStringExt},
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicBool, AtomicIsize, Ordering},
            Arc, Mutex, MutexGuard,
        },
        time::Duration,
    };
    use windows_sys::Win32::{
        Foundation::{
            ERROR_ELEVATION_REQUIRED, HWND, INVALID_HANDLE_VALUE, LPARAM, RECT, WAIT_OBJECT_0,
            WAIT_TIMEOUT,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                CreateProcessW, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
                CREATE_NO_WINDOW, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SYNCHRONIZE, STARTF_USESHOWWINDOW, STARTUPINFOW,
            },
        },
        UI::{
            Input::KeyboardAndMouse::{
                GetAsyncKeyState, GetKeyState, MapVirtualKeyW, SendInput, INPUT, INPUT_KEYBOARD,
                KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, VK_ADD,
                VK_CONTROL, VK_DECIMAL, VK_DELETE, VK_DIVIDE, VK_END, VK_F1, VK_HOME, VK_INSERT,
                VK_LWIN, VK_MENU, VK_MULTIPLY, VK_NEXT, VK_NUMLOCK, VK_NUMPAD0, VK_PRIOR, VK_RWIN,
                VK_SHIFT, VK_SUBTRACT,
            },
            WindowsAndMessaging::{
                EnumWindows, GetForegroundWindow, GetWindow, GetWindowRect, GetWindowTextLengthW,
                GetWindowThreadProcessId, IsWindowVisible, PostMessageW, SetForegroundWindow,
                ShowWindowAsync, GW_OWNER, SW_HIDE, SW_RESTORE, SW_SHOWNA, WM_CLOSE,
            },
        },
    };

    #[derive(Default)]
    struct Lifecycle {
        was_connected: bool,
        disconnected_at: Option<std::time::Instant>,
    }

    struct AttachedGame {
        pid: u32,
        handle: OwnedHandle,
        window: isize,
        checked_at: std::time::Instant,
    }

    struct Process {
        file_name: String,
        handle: OwnedHandle,
        pid: u32,
        id: u64,
        key: String,
        root_id: String,
        shortcuts: Vec<Shortcut>,
        started_at: std::time::Instant,
        background: Mutex<Background>,
        lifecycle: Mutex<Lifecycle>,
        attached_game: Mutex<Option<AttachedGame>>,
        control_window: AtomicIsize,
        has_process_label: AtomicBool,
    }

    struct Background {
        enabled: bool,
        hidden: Vec<isize>,
    }

    impl Background {
        fn hide(&mut self, windows: Vec<HWND>) {
            for hwnd in windows {
                if unsafe { ShowWindowAsync(hwnd, SW_HIDE) } != 0
                    && !self.hidden.contains(&(hwnd as isize))
                {
                    self.hidden.push(hwnd as isize);
                }
            }
        }

        fn show_auxiliary(&mut self, pid: u32, main: HWND) {
            for hwnd in self.hidden.drain(..).map(|hwnd| hwnd as HWND) {
                let mut owner = 0;
                unsafe {
                    GetWindowThreadProcessId(hwnd, &mut owner);
                    if owner == pid && hwnd != main {
                        ShowWindowAsync(hwnd, SW_SHOWNA);
                    }
                }
            }
        }
    }

    struct TrainerWindows {
        pid: u32,
        main: HWND,
        main_rank: (bool, bool),
        preferred: isize,
        visible: Vec<HWND>,
    }

    fn live_process(pid: u32, access: u32) -> Option<OwnedHandle> {
        let handle = unsafe { OpenProcess(access | PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        (unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_TIMEOUT)
            .then_some(handle)
    }

    fn process_image(pid: u32) -> Option<PathBuf> {
        let handle = live_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(handle.as_raw_handle(), 0, buffer.as_mut_ptr(), &mut size)
        } == 0
        {
            return None;
        }
        Some(PathBuf::from(std::ffi::OsString::from_wide(
            &buffer[..size as usize],
        )))
    }

    pub fn game_image_is_running(path: &Path) -> bool {
        let path = dunce::simplified(path);
        let Some(name) = path.file_name() else {
            return false;
        };
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return false;
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut available = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
        while available != 0 {
            let end = entry
                .szExeFile
                .iter()
                .position(|&letter| letter == 0)
                .unwrap_or(entry.szExeFile.len());
            let candidate = std::ffi::OsString::from_wide(&entry.szExeFile[..end]);
            if candidate.eq_ignore_ascii_case(name)
                && process_image(entry.th32ProcessID)
                    .is_some_and(|image| image.as_os_str().eq_ignore_ascii_case(path.as_os_str()))
            {
                return true;
            }
            available = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
        }
        false
    }

    #[cfg(test)]
    #[test]
    fn detects_the_executable_path_and_rejects_a_same_named_file() {
        let app = std::env::current_exe().unwrap();
        let other = tempfile::tempdir().unwrap();
        let same_name = other.path().join(app.file_name().unwrap());
        std::fs::write(&same_name, b"not running").unwrap();
        assert!(game_image_is_running(&app));
        assert!(!game_image_is_running(&same_name));
    }

    enum Attachment {
        Connected(u32),
        Unattached,
        MissingLabel,
        Unavailable,
    }

    pub fn num_lock_enabled() -> bool {
        unsafe { GetKeyState(i32::from(VK_NUMLOCK)) & 1 != 0 }
    }

    pub fn ensure_num_lock() -> bool {
        unsafe {
            if GetKeyState(i32::from(VK_NUMLOCK)) & 1 != 0 {
                return true;
            }
            let scan = MapVirtualKeyW(u32::from(VK_NUMLOCK), MAPVK_VK_TO_VSC) as u16;
            let make = |flags| {
                let mut ev = INPUT {
                    r#type: INPUT_KEYBOARD,
                    ..Default::default()
                };
                ev.Anonymous.ki = KEYBDINPUT {
                    wVk: VK_NUMLOCK,
                    wScan: scan,
                    dwFlags: flags | KEYEVENTF_EXTENDEDKEY,
                    ..Default::default()
                };
                ev
            };
            let events = [make(0), make(KEYEVENTF_KEYUP)];
            let size = std::mem::size_of::<INPUT>() as i32;
            let _ = SendInput(events.len() as u32, events.as_ptr(), size);
            std::thread::sleep(Duration::from_millis(25));
            GetKeyState(i32::from(VK_NUMLOCK)) & 1 != 0
        }
    }

    fn synthesize_chord(
        chord: Chord,
        wait_modifiers_release: bool,
        dispatch: &mut Dispatch,
    ) -> Result<(), String> {
        unsafe {
            if chord.numpad && !ensure_num_lock() {
                return Err("请先打开键盘 Num Lock。".into());
            }
            let any_modifier_down = || {
                [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN]
                    .into_iter()
                    .any(|modifier| GetAsyncKeyState(i32::from(modifier)) < 0)
            };
            if wait_modifiers_release {
                for _ in 0..10 {
                    if !any_modifier_down() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(30));
                }
            } else if any_modifier_down() {
                return Err("请松开 Ctrl、Shift、Alt 或 Windows 键后重试。".into());
            }
            let vk = match chord.key {
                ChordKey::Char('.') => VK_DECIMAL,
                ChordKey::Char('+') => VK_ADD,
                ChordKey::Char('-') => VK_SUBTRACT,
                ChordKey::Char('*') => VK_MULTIPLY,
                ChordKey::Char('/') => VK_DIVIDE,
                ChordKey::Char(digit) if chord.numpad => {
                    VK_NUMPAD0 + (digit as u16 - u16::from(b'0'))
                }
                ChordKey::Char(ch) => ch as u16,
                ChordKey::Function(n) => VK_F1 + u16::from(n - 1),
                ChordKey::Insert => VK_INSERT,
                ChordKey::Delete => VK_DELETE,
                ChordKey::Home => VK_HOME,
                ChordKey::End => VK_END,
                ChordKey::PageUp => VK_PRIOR,
                ChordKey::PageDown => VK_NEXT,
            };
            let keys: Vec<u16> = [
                chord.ctrl.then_some(VK_CONTROL),
                chord.alt.then_some(VK_MENU),
                chord.shift.then_some(VK_SHIFT),
                Some(vk),
            ]
            .into_iter()
            .flatten()
            .collect();
            let input = |vk: u16, flags: u32| {
                let scan = MapVirtualKeyW(u32::from(vk), MAPVK_VK_TO_VSC) as u16;
                let extended = matches!(
                    vk,
                    VK_DIVIDE | VK_INSERT | VK_DELETE | VK_HOME | VK_END | VK_PRIOR | VK_NEXT
                );
                let mut event = INPUT {
                    r#type: INPUT_KEYBOARD,
                    ..Default::default()
                };
                event.Anonymous.ki = KEYBDINPUT {
                    wVk: vk,
                    wScan: scan,
                    dwFlags: flags | if extended { KEYEVENTF_EXTENDEDKEY } else { 0 },
                    ..Default::default()
                };
                event
            };
            let downs: Vec<_> = keys.iter().map(|&k| input(k, 0)).collect();
            let ups: Vec<_> = keys
                .iter()
                .rev()
                .map(|&k| input(k, KEYEVENTF_KEYUP))
                .collect();
            let event_size = std::mem::size_of::<INPUT>() as i32;
            let sent = SendInput(downs.len() as u32, downs.as_ptr(), event_size) as usize;
            if sent == 0 {
                return Err(
                    "Windows 拦截了按键发送（若游戏以管理员运行，请以管理员身份重启 TrainerDock）。"
                        .into(),
                );
            }
            *dispatch = Dispatch::Uncertain;
            // Hold the chord long enough (~70ms) for FLiNG's GetAsyncKeyState polling loop.
            std::thread::sleep(Duration::from_millis(70));
            let released = SendInput(ups.len() as u32, ups.as_ptr(), event_size) as usize;
            if sent != downs.len() || released != ups.len() {
                return Err("Windows 未能完整发送快捷键，请尝试以管理员身份重启。".into());
            }
            *dispatch = Dispatch::Sent;
            Ok(())
        }
    }

    enum ShortcutFocus {
        Ready,
        Changing,
        Unrelated,
    }

    fn wait_for_shortcut_focus(mut inspect: impl FnMut() -> ShortcutFocus) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_millis(300);
        loop {
            match inspect() {
                ShortcutFocus::Ready => return true,
                ShortcutFocus::Changing if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                _ => return false,
            }
        }
    }

    #[cfg(test)]
    #[test]
    fn waits_for_delayed_focus_and_stops_if_the_user_switches_apps() {
        use ShortcutFocus::*;
        let mut delayed = [Changing, Changing, Ready].into_iter();
        assert!(wait_for_shortcut_focus(|| delayed.next().unwrap()));
        let mut switched = [Changing, Unrelated, Ready].into_iter();
        assert!(!wait_for_shortcut_focus(|| switched.next().unwrap()));
        assert!(matches!(switched.next(), Some(Ready)));
        assert!(!wait_for_shortcut_focus(|| Changing));
    }

    impl Process {
        fn accepts_panel_input(
            &self,
            foreground: HWND,
            host: HWND,
            store: &crate::settings::Store,
        ) -> bool {
            if foreground.is_null() {
                return false;
            }
            if foreground == host {
                return true;
            }
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(foreground, &mut pid) };
            pid == self.pid
                || pid == std::process::id()
                || matches!(
                    self.attachment(self.windows().main),
                    Attachment::Connected(game_pid) if game_pid == pid
                )
                || store.game_executable(self.id).is_some_and(|game| {
                    process_image(pid)
                        .is_some_and(|path| path.as_os_str().eq_ignore_ascii_case(game.as_os_str()))
                })
        }

        fn send_panel_key(
            &self,
            host: HWND,
            previous_foreground: HWND,
            store: &crate::settings::Store,
            chord: Chord,
            button: Option<&IUIAutomationElement>,
            dispatch: &mut Dispatch,
        ) -> Result<(), String> {
            if store
                .hotkey_bindings_for(self.id)
                .iter()
                .any(|binding| parse_chord(&binding.shortcut) == Some(chord))
            {
                return Err("原快捷键与自定义热键冲突，请先更改绑定。".into());
            }
            // UIA value writes can focus the trainer's number field. Windows may finish
            // restoring the foreground after SetForegroundWindow has already returned.
            let foreground = unsafe { GetForegroundWindow() };
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(foreground, &mut pid) };
            if pid == self.pid && !chord.safe_in_number_field() {
                if let Some(button) = button {
                    let button_focused = || {
                        unsafe { button.CurrentHasKeyboardFocus() }
                            .is_ok_and(|focused| focused.as_bool())
                    };
                    if !button_focused() {
                        let _ = unsafe { button.SetFocus() };
                    }
                    if !button_focused() && unsafe { GetForegroundWindow() } == foreground {
                        let target = if previous_foreground != foreground
                            && unsafe { IsWindowVisible(previous_foreground) } != 0
                            && self.accepts_panel_input(previous_foreground, host, store)
                        {
                            previous_foreground
                        } else {
                            host
                        };
                        unsafe { SetForegroundWindow(target) };
                    }
                    let ready = wait_for_shortcut_focus(|| {
                        let current = unsafe { GetForegroundWindow() };
                        if current.is_null() {
                            return ShortcutFocus::Changing;
                        }
                        let mut current_pid = 0;
                        unsafe { GetWindowThreadProcessId(current, &mut current_pid) };
                        if current_pid == self.pid {
                            if button_focused() {
                                ShortcutFocus::Ready
                            } else {
                                ShortcutFocus::Changing
                            }
                        } else if self.accepts_panel_input(current, host, store) {
                            ShortcutFocus::Ready
                        } else {
                            ShortcutFocus::Unrelated
                        }
                    });
                    if !ready {
                        return Err("快捷键未发送，请回到游戏或面板后重试。".into());
                    }
                }
            }
            if !self.accepts_panel_input(unsafe { GetForegroundWindow() }, host, store) {
                return Err("请先切回 TrainerDock，再执行这项功能。".into());
            }
            synthesize_chord(chord, false, dispatch)
        }

        fn attachment(&self, hwnd: HWND) -> Attachment {
            if hwnd.is_null() {
                return Attachment::Unattached;
            }
            let Ok(mut cached) = self.attached_game.lock() else {
                return Attachment::Unavailable;
            };
            let live = cached.as_ref().filter(|game| {
                game.window == hwnd as isize
                    && unsafe { WaitForSingleObject(game.handle.as_raw_handle(), 0) }
                        == WAIT_TIMEOUT
            });
            if let Some(game) = live.filter(|g| g.checked_at.elapsed() < Duration::from_millis(350))
            {
                return Attachment::Connected(game.pid);
            }

            let mut probe = controls::game_process_id(hwnd, self.pid);
            if live.is_some() && !matches!(probe, Ok(controls::ProcessIdProbe::Attached(_))) {
                // A provider rebuilding its UI can briefly lose even the PID label.
                std::thread::sleep(Duration::from_millis(90));
                probe = controls::game_process_id(hwnd, self.pid);
            }
            if matches!(
                probe,
                Ok(controls::ProcessIdProbe::Attached(_) | controls::ProcessIdProbe::Unattached)
            ) {
                self.has_process_label.store(true, Ordering::Relaxed);
            }
            match probe {
                Ok(controls::ProcessIdProbe::Attached(pid))
                    if pid != self.pid && pid != std::process::id() =>
                {
                    if let Some(handle) = live_process(pid, 0) {
                        self.control_window.store(hwnd as isize, Ordering::Relaxed);
                        *cached = Some(AttachedGame {
                            pid,
                            handle,
                            window: hwnd as isize,
                            checked_at: std::time::Instant::now(),
                        });
                        return Attachment::Connected(pid);
                    }
                }
                Ok(controls::ProcessIdProbe::MissingLabel) | Err(_) => {
                    if let Some(game) = live.filter(|g| {
                        g.checked_at.elapsed() < Duration::from_secs(2)
                            && unsafe { WaitForSingleObject(g.handle.as_raw_handle(), 0) }
                                == WAIT_TIMEOUT
                    }) {
                        return Attachment::Connected(game.pid);
                    }
                    *cached = None;
                    return if probe.is_ok()
                        && self.started_at.elapsed() >= Duration::from_millis(1500)
                    {
                        Attachment::MissingLabel
                    } else {
                        Attachment::Unavailable
                    };
                }
                _ => {}
            }
            *cached = None;
            Attachment::Unattached
        }

        fn game_connection(
            &self,
            hwnd: HWND,
            store: &crate::settings::Store,
        ) -> (GameConnection, bool) {
            let attachment = self.attachment(hwnd);
            if let Attachment::Connected(pid) = attachment {
                if let Some(path) = process_image(pid) {
                    store.remember_game_executable(self.id, path);
                }
                return (GameConnection::Connected, true);
            }
            let known_exe = store.game_executable(self.id);
            let known_running = known_exe.as_deref().is_some_and(game_image_is_running);
            match attachment {
                Attachment::MissingLabel if self.has_process_label.load(Ordering::Relaxed) => (
                    if known_running {
                        GameConnection::WaitingForTrainer
                    } else {
                        GameConnection::WaitingForGame
                    },
                    false,
                ),
                Attachment::MissingLabel if known_running => (GameConnection::Connected, true),
                // Classic windows without native controls already support the shortcut panel.
                Attachment::MissingLabel
                    if known_exe.is_none()
                        && controls::read(hwnd, self.pid, self.id)
                            .is_ok_and(|rows| rows.is_empty()) =>
                {
                    (GameConnection::Connected, false)
                }
                Attachment::Unattached | Attachment::Unavailable if known_running => {
                    (GameConnection::WaitingForTrainer, false)
                }
                _ => (GameConnection::WaitingForGame, false),
            }
        }

        fn is_operable(&self, hwnd: HWND, store: &crate::settings::Store) -> bool {
            self.game_connection(hwnd, store).0 == GameConnection::Connected
        }

        fn is_running(&self) -> bool {
            unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) != WAIT_OBJECT_0 }
        }

        fn windows(&self) -> TrainerWindows {
            let mut windows = TrainerWindows {
                pid: self.pid,
                main: std::ptr::null_mut(),
                main_rank: (false, false),
                preferred: self.control_window.load(Ordering::Relaxed),
                visible: Vec::new(),
            };
            if self.is_running() {
                // EnumWindows invokes the callback synchronously on this stack.
                unsafe {
                    EnumWindows(
                        Some(find_window),
                        (&mut windows as *mut TrainerWindows) as LPARAM,
                    )
                };
            }
            windows
        }

        fn hide_windows(&self) {
            if let Ok(mut background) = self.background.lock() {
                if background.enabled {
                    background.hide(self.windows().visible);
                }
            }
        }

        fn request_exit(&self) -> Result<(), String> {
            if !self.is_running() {
                return Ok(());
            }
            // Let the trainer finish its own shutdown and display any exit confirmation.
            let mut background = self.background.lock().map_err(|_| "后台窗口暂时不可用。")?;
            background.enabled = false;
            let hwnd = self.windows().main;
            if !hwnd.is_null() {
                background.show_auxiliary(self.pid, hwnd);
                unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) };
            }
            drop(background);
            if unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 8000) } == WAIT_OBJECT_0 {
                return Ok(());
            }
            let hwnd = self.windows().main;
            if !hwnd.is_null() {
                unsafe { ShowWindowAsync(hwnd, SW_RESTORE) };
            }
            Err("修改器仍在运行，请在原窗口确认退出后再启动。".into())
        }

        fn evaluate(&self, store: &crate::settings::Store) -> Option<ActiveSession> {
            if !self.is_running() {
                return None;
            }
            let windows = self.windows();
            let (game_connection, confirmed_live_game) = self.game_connection(windows.main, store);
            if let Ok(mut life) = self.lifecycle.lock() {
                if confirmed_live_game {
                    life.was_connected = true;
                    life.disconnected_at = None;
                } else if game_connection == GameConnection::WaitingForGame && life.was_connected {
                    let auto_stop = store
                        .settings()
                        .map(|s| s.options.auto_stop_trainer)
                        .unwrap_or(true);
                    if auto_stop {
                        let since = *life
                            .disconnected_at
                            .get_or_insert_with(std::time::Instant::now);
                        if since.elapsed() >= Duration::from_secs(12) {
                            life.was_connected = false;
                            life.disconnected_at = None;
                            drop(life);
                            if self.request_exit().is_ok() {
                                return None;
                            }
                        }
                    } else {
                        life.disconnected_at = None;
                    }
                } else {
                    life.disconnected_at = None;
                }
            }
            Some(ActiveSession {
                file_name: self.file_name.clone(),
                id: self.id,
                instance_id: self.pid,
                root_id: self.root_id.clone(),
                key: self.key.clone(),
                ready: !windows.main.is_null(),
                game_connection,
                background: windows.visible.is_empty(),
            })
        }
    }

    unsafe extern "system" fn find_window(hwnd: HWND, param: LPARAM) -> i32 {
        let windows = unsafe { &mut *(param as *mut TrainerWindows) };
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == windows.pid {
                let visible = IsWindowVisible(hwnd) != 0;
                if visible {
                    windows.visible.push(hwnd);
                }
                // Keep using the verified control window when z-order changes.
                if hwnd as isize == windows.preferred {
                    windows.main = hwnd;
                    return 1;
                }
                if !windows.main.is_null() && windows.main as isize == windows.preferred {
                    return 1;
                }
                let titled = GetWindowTextLengthW(hwnd) > 0;
                let owner = GetWindow(hwnd, GW_OWNER);
                let rank = (titled, owner.is_null());
                // A hidden owner can be a framework window for a trainer without a taskbar entry.
                let replaces_main = windows.main.is_null()
                    || (owner == windows.main && IsWindowVisible(owner) == 0)
                    || (rank > windows.main_rank
                        && (visible || GetWindow(windows.main, GW_OWNER) != hwnd));
                let mut rect = RECT::default();
                if (titled || visible && owner.is_null())
                    && replaces_main
                    && GetWindowRect(hwnd, &mut rect) != 0
                    && rect.right > rect.left
                    && rect.bottom > rect.top
                {
                    windows.main = hwnd;
                    windows.main_rank = rank;
                }
            }
        }
        1
    }

    fn shell_path(path: &Path) -> Vec<u16> {
        let path = dunce::simplified(path);
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    #[derive(Default)]
    pub struct Panel(Mutex<Option<Arc<Process>>>);

    impl Panel {
        pub fn active_id(&self) -> Option<u64> {
            self.active().ok()?.as_ref().map(|p| p.id)
        }

        pub fn is_active_for(&self, id: u64) -> Result<bool, String> {
            Ok(self.active()?.as_ref().is_some_and(|p| p.id == id))
        }

        fn active(&self) -> Result<MutexGuard<'_, Option<Arc<Process>>>, String> {
            let mut active = self.0.lock().map_err(|_| "控制面板暂时不可用。")?;
            if active.as_ref().is_some_and(|process| !process.is_running()) {
                *active = None;
            }
            Ok(active)
        }

        pub fn start(
            &self,
            app: &tauri::AppHandle,
            file: &Path,
            root_id: String,
            id: u64,
            key: String,
            shortcuts: Vec<Shortcut>,
        ) -> Result<(), String> {
            let mut active = self.active()?;
            if active.is_some() {
                return Err("已有修改器在控制面板中运行。".into());
            }
            if crate::system::running_images().contains(&crate::file_name(file).to_lowercase()) {
                return Err("此版本已在运行，请先停止修改器。".into());
            }
            let directory = shell_path(file.parent().ok_or("无法定位修改器目录。")?);
            let path = shell_path(file);
            let startup = STARTUPINFOW {
                cb: std::mem::size_of::<STARTUPINFOW>() as u32,
                dwFlags: STARTF_USESHOWWINDOW,
                wShowWindow: SW_HIDE as u16,
                ..Default::default()
            };
            let mut launched = PROCESS_INFORMATION::default();
            let created = unsafe {
                CreateProcessW(
                    path.as_ptr(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    CREATE_NO_WINDOW,
                    std::ptr::null(),
                    directory.as_ptr(),
                    &startup,
                    &mut launched,
                )
            };
            if created == 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() == Some(ERROR_ELEVATION_REQUIRED as i32) {
                    return Err(
                        "这个修改器需要管理员权限。请以管理员身份重新打开 TrainerDock，再点启动。"
                            .into(),
                    );
                }
                return Err(format!("无法在后台启动修改器：{error}"));
            }
            let _thread = unsafe { OwnedHandle::from_raw_handle(launched.hThread) };
            let process = Arc::new(Process {
                file_name: crate::file_name(file),
                handle: unsafe { OwnedHandle::from_raw_handle(launched.hProcess) },
                pid: launched.dwProcessId,
                id,
                key,
                root_id,
                shortcuts,
                started_at: std::time::Instant::now(),
                background: Mutex::new(Background {
                    enabled: true,
                    hidden: Vec::new(),
                }),
                lifecycle: Mutex::new(Lifecycle::default()),
                attached_game: Mutex::default(),
                control_window: AtomicIsize::default(),
                has_process_label: AtomicBool::default(),
            });
            let watched = Arc::downgrade(&process);
            let watcher_app = app.clone();
            if let Err(error) = std::thread::Builder::new().spawn(move || {
                use tauri::Manager;
                let mut tick = 0u32;
                let mut auto_shown_overlay = false;
                while let Some(process) = watched.upgrade().filter(|process| process.is_running()) {
                    process.hide_windows();
                    tick = tick.wrapping_add(1);
                    if tick == 8 || tick % 25 == 0 {
                        let store = watcher_app.state::<crate::settings::Store>();
                        let Some(summary) = process.evaluate(&store) else {
                            drop(process);
                            break;
                        };
                        if !auto_shown_overlay
                            && summary.game_connection == GameConnection::Connected
                        {
                            auto_shown_overlay = true;
                            if store
                                .settings()
                                .map(|s| s.options.overlay_enabled && s.options.auto_show_overlay)
                                .unwrap_or(true)
                            {
                                crate::overlay::auto_present_on_connect(&watcher_app);
                            }
                        }
                    }
                    drop(process);
                    std::thread::sleep(Duration::from_millis(60));
                }
                // A new session can already own the tray and hotkeys by the time this watcher exits.
                let operations = watcher_app.state::<crate::TrainerOperations>();
                let _operation = operations.0.blocking_lock();
                if watcher_app
                    .state::<Panel>()
                    .active()
                    .is_ok_and(|active| active.is_none())
                {
                    watcher_app
                        .state::<crate::hotkeys::GlobalHotkeys>()
                        .refresh(&watcher_app);
                    crate::tray::refresh(&watcher_app, None);
                    crate::overlay::notify_session_ended(&watcher_app);
                }
            }) {
                *active = Some(process);
                return Err(format!(
                    "后台窗口管理无法启动，请在控制面板停止修改器：{error}"
                ));
            }
            *active = Some(process);
            Ok(())
        }

        pub fn active_session(
            &self,
            store: &crate::settings::Store,
        ) -> Result<Option<ActiveSession>, String> {
            let mut active = self.active()?;
            let Some(process) = active.clone() else {
                return Ok(None);
            };
            let evaluated = process.evaluate(store);
            if evaluated.is_none() {
                *active = None;
            }
            Ok(evaluated)
        }

        pub fn session(
            &self,
            id: u64,
            store: &crate::settings::Store,
        ) -> Result<Option<Session>, String> {
            let mut active = self.active()?;
            let Some(process) = active.as_ref().filter(|process| process.id == id).cloned() else {
                return Ok(None);
            };
            let Some(summary) = process.evaluate(store) else {
                *active = None;
                return Ok(None);
            };
            Ok(Some(Session {
                file_name: summary.file_name,
                instance_id: summary.instance_id,
                root_id: summary.root_id,
                key: summary.key,
                ready: summary.ready,
                game_connection: summary.game_connection,
                background: summary.background,
                shortcuts: process.shortcuts.clone(),
            }))
        }

        pub fn set_background(&self, id: u64, background: bool) -> Result<(), String> {
            let active = self.active()?;
            let process = active
                .as_ref()
                .filter(|process| process.id == id)
                .ok_or("修改器已退出。")?;
            let mut keep_hidden = process
                .background
                .lock()
                .map_err(|_| "后台窗口暂时不可用。")?;
            let windows = process.windows();
            if windows.main.is_null() {
                return Err("还未找到修改器窗口。".into());
            }
            keep_hidden.enabled = background;
            if background {
                keep_hidden.hide(windows.visible);
            } else if unsafe { ShowWindowAsync(windows.main, SW_RESTORE) } != 0 {
                keep_hidden.show_auxiliary(process.pid, windows.main);
                unsafe { SetForegroundWindow(windows.main) };
            } else {
                return Err("Windows 无法显示原窗口。".into());
            }
            Ok(())
        }

        pub fn controls(&self, id: u64) -> Result<Vec<Control>, String> {
            let active = self.active()?;
            let Some(process) = active.as_ref().filter(|process| process.id == id) else {
                return Ok(Vec::new());
            };
            let hwnd = process.windows().main;
            if hwnd.is_null() {
                return Ok(Vec::new());
            }
            let rows =
                controls::read(hwnd, process.pid, id).map_err(|_| "暂时无法读取修改器控件。")?;
            if !rows.is_empty() {
                process
                    .control_window
                    .store(hwnd as isize, Ordering::Relaxed);
            } else {
                let _ = process.control_window.compare_exchange(
                    hwnd as isize,
                    0,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                );
            }
            Ok(rows)
        }

        pub fn apply_control(
            &self,
            host: &tauri::WebviewWindow,
            store: &crate::settings::Store,
            id: u64,
            key: &str,
            label: &str,
            checked: Option<bool>,
            value: Option<&str>,
            instance_id: Option<u32>,
            trace: &mut ActionTrace,
        ) -> Result<ControlResult, String> {
            let active = self.active()?;
            let process = active
                .as_ref()
                .filter(|process| {
                    process.id == id && instance_id.is_none_or(|pid| pid == process.pid)
                })
                .ok_or("修改器已退出。")?;
            let hwnd = process.windows().main;
            if hwnd.is_null() {
                return Err("还未找到修改器窗口。".into());
            }
            if !process.is_operable(hwnd, store) {
                return Err("等待游戏启动并连接修改器。".into());
            }
            let host = host.hwnd().map_err(|_| "找不到 TrainerDock 主窗口。")?.0;
            let previous_foreground = unsafe { GetForegroundWindow() };
            if !process.accepts_panel_input(previous_foreground, host, store) {
                return Err("请切回 TrainerDock 或关联游戏，再执行这项功能。".into());
            }
            let shortcut = parse_chord(key).map(|chord| {
                move |button: &IUIAutomationElement, dispatch: &mut Dispatch| {
                    process.send_panel_key(
                        host,
                        previous_foreground,
                        store,
                        chord,
                        Some(button),
                        dispatch,
                    )
                }
            });
            let result = controls::apply(
                hwnd,
                process.pid,
                id,
                key,
                label,
                checked,
                value,
                shortcut,
                trace,
            )?;
            let pid = process.pid;
            drop(active);
            if !result.pending || instance_id.is_none() {
                return Ok(result);
            }
            // A delayed state read must never resend the shortcut or attach to a new trainer.
            let deadline = std::time::Instant::now() + Duration::from_secs(8);
            while std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(650));
                let active = self.active()?;
                let process = active
                    .as_ref()
                    .filter(|p| p.pid == pid && p.id == id)
                    .ok_or("修改器已退出。")?;
                let hwnd = process.windows().main;
                if !hwnd.is_null()
                    && controls::read(hwnd, pid, id).is_ok_and(|rows| {
                        rows.iter()
                            .any(|r| r.key == key && r.label == label && r.checked == checked)
                    })
                {
                    return Ok(ControlResult {
                        pending: false,
                        checked,
                        ..result
                    });
                }
            }
            Ok(result)
        }

        pub fn trigger_bound_control(
            &self,
            store: &crate::settings::Store,
            id: u64,
            key: &str,
            label: &str,
        ) -> Result<ControlResult, String> {
            let active = self.active()?;
            let process = active
                .as_ref()
                .filter(|process| process.id == id)
                .cloned()
                .ok_or("修改器已退出。")?;
            drop(active);
            let hwnd = process.windows().main;
            if hwnd.is_null() {
                return Err("还未找到修改器窗口。".into());
            }
            if !process.is_operable(hwnd, store) {
                return Err("等待游戏启动并连接修改器。".into());
            }
            match controls::toggle_or_trigger(hwnd, process.pid, id, key, label) {
                Ok(res) => Ok(res),
                Err(err) => {
                    if let Some(chord) = parse_chord(key) {
                        synthesize_chord(chord, true, &mut Dispatch::default())?;
                        Ok(ControlResult::default())
                    } else {
                        Err(err)
                    }
                }
            }
        }

        pub fn restore_on_exit(&self) {
            let id = self
                .active()
                .ok()
                .and_then(|active| active.as_ref().map(|process| process.id));
            if let Some(id) = id {
                let _ = self.set_background(id, false);
            }
        }

        pub fn stop_active(&self) -> Result<bool, String> {
            let mut active = self.active()?;
            let Some(process) = active.as_ref() else {
                return Ok(false);
            };
            process.request_exit()?;
            *active = None;
            Ok(true)
        }

        pub fn stop(&self, id: u64, root_id: &str, key: &str) -> Result<bool, String> {
            let mut active = self.active()?;
            let Some(process) = active
                .as_ref()
                .filter(|process| {
                    process.id == id && process.root_id == root_id && process.key == key
                })
                .cloned()
            else {
                return Ok(false);
            };
            process.request_exit()?;
            *active = None;
            Ok(true)
        }

        pub fn trigger(
            &self,
            host: &tauri::WebviewWindow,
            store: &crate::settings::Store,
            id: u64,
            key: &str,
            instance_id: Option<u32>,
            dispatch: &mut Dispatch,
        ) -> Result<(), String> {
            let active = self.active()?;
            let process = active
                .as_ref()
                .filter(|process| {
                    process.id == id && instance_id.is_none_or(|pid| pid == process.pid)
                })
                .cloned()
                .ok_or("修改器已退出。")?;
            drop(active);
            let chord = process
                .shortcuts
                .iter()
                .find(|shortcut| shortcut.key == key)
                .and_then(|shortcut| parse_chord(&shortcut.key))
                .ok_or("这个快捷键尚未适配。")?;
            let windows = process.windows();
            if windows.main.is_null() {
                return Err("还未找到修改器窗口。".into());
            }
            if !process.is_operable(windows.main, store) {
                return Err("等待游戏启动并连接修改器。".into());
            }
            let host = host.hwnd().map_err(|_| "找不到 TrainerDock 主窗口。")?.0;
            process.send_panel_key(
                host,
                unsafe { GetForegroundWindow() },
                store,
                chord,
                None,
                dispatch,
            )
        }
    }
}

#[cfg(windows)]
pub use windows::{ensure_num_lock, game_image_is_running, num_lock_enabled, Panel};

#[cfg(not(windows))]
pub fn num_lock_enabled() -> bool {
    true
}

#[cfg(not(windows))]
pub fn ensure_num_lock() -> bool {
    false
}

#[cfg(not(windows))]
#[derive(Default)]
pub struct Panel;

#[cfg(not(windows))]
impl Panel {
    pub fn active_id(&self) -> Option<u64> {
        None
    }
    pub fn start(
        &self,
        _: &tauri::AppHandle,
        _: &std::path::Path,
        _: String,
        _: u64,
        _: String,
        _: Vec<Shortcut>,
    ) -> Result<(), String> {
        Err("控制面板适用于 Windows。".into())
    }
    pub fn active_session(
        &self,
        _: &crate::settings::Store,
    ) -> Result<Option<ActiveSession>, String> {
        Ok(None)
    }
    pub fn session(&self, _: u64, _: &crate::settings::Store) -> Result<Option<Session>, String> {
        Ok(None)
    }
    pub fn set_background(&self, _: u64, _: bool) -> Result<(), String> {
        Err("控制面板适用于 Windows。".into())
    }
    pub fn trigger_bound_control(
        &self,
        _: &crate::settings::Store,
        _: u64,
        _: &str,
        _: &str,
    ) -> Result<ControlResult, String> {
        Err("控制面板适用于 Windows。".into())
    }
    pub fn restore_on_exit(&self) {}
    pub fn stop_active(&self) -> Result<bool, String> {
        Ok(false)
    }
    pub fn stop(&self, _: u64, _: &str, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    pub fn trigger(
        &self,
        _: &tauri::WebviewWindow,
        _: &crate::settings::Store,
        _: u64,
        _: &str,
        _: Option<u32>,
        _: &mut Dispatch,
    ) -> Result<(), String> {
        Err("控制面板适用于 Windows。".into())
    }
}
