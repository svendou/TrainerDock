use super::{ActionTrace, Control, ControlResult, Dispatch};
use windows::{
    core::{Interface, Result, BSTR},
    Win32::{
        Foundation::HWND,
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED,
            },
            Variant::VARIANT,
        },
        UI::Accessibility::*,
    },
};

struct Apartment {
    uninit: bool,
}

impl Apartment {
    fn enter() -> Result<Self> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            Ok(Self { uninit: true })
        } else if hr.0 == -2147417850_i32 {
            // RPC_E_CHANGED_MODE (0x80010106): thread already initialized as STA; reuse it.
            Ok(Self { uninit: false })
        } else {
            hr.ok()?;
            Ok(Self { uninit: false })
        }
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        if self.uninit {
            unsafe { CoUninitialize() };
        }
    }
}

#[derive(Default)]
struct Row {
    key: String,
    label: String,
    toggle: Option<IUIAutomationTogglePattern>,
    button: Option<IUIAutomationElement>,
    number: Option<IUIAutomationValuePattern>,
    enabled: bool,
    adjustable: bool,
}

impl Row {
    fn switchable(&self, trainer_id: u64) -> bool {
        self.number.is_none()
            || self.adjustable
            || known_numeric_switch(trainer_id, &self.key, &self.label)
    }
}

// FLiNG's 44-option Wukong trainer exposes these persistent editors through
// a plain textbox instead of the custom editor used by its multiplier switches.
fn known_numeric_switch(trainer_id: u64, key: &str, label: &str) -> bool {
    if trainer_id != 39826 {
        return false;
    }
    let key = key
        .split_whitespace()
        .collect::<String>()
        .to_ascii_uppercase();
    let Some(index) = key
        .strip_prefix("SHIFT+F")
        .and_then(|number| number.parse::<usize>().ok())
        .and_then(|number| number.checked_sub(1))
    else {
        return false;
    };
    let labels = [
        ("Edit Max Health", "编辑生命上限"),
        ("Edit Max Mana", "编辑法力上限"),
        ("Edit Max Stamina", "编辑气力上限"),
        ("Edit Attack", "编辑攻击"),
        ("Edit Defense", "编辑防御"),
        ("Edit Stamina Recovery Rate", "编辑气力恢复"),
        ("Edit Critical Hit Chance", "编辑暴击率"),
        ("Increase Critical Hit Damage", "增加暴击伤害"),
        ("Edit Damage Bonus", "编辑伤害加成"),
        ("Edit Damage Reduction", "编辑伤害减免"),
    ];
    labels.get(index).is_some_and(|(english, chinese)| {
        label.trim().eq_ignore_ascii_case(english) || label.trim() == *chinese
    })
}

fn automation_for_process(
    hwnd: *mut std::ffi::c_void,
    pid: u32,
) -> Result<Option<(IUIAutomation, IUIAutomationElement)>> {
    unsafe {
        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        if let Ok(settings) = automation.cast::<IUIAutomation2>() {
            settings.SetConnectionTimeout(1000)?;
            settings.SetTransactionTimeout(1500)?;
        }
        let root = automation.ElementFromHandle(HWND(hwnd))?;
        Ok((root.CurrentProcessId()? as u32 == pid).then_some((automation, root)))
    }
}

fn process_id_from_label(text: &str) -> Option<u32> {
    let value = text
        .split_once([':', '：'])
        .map_or(text, |(_, value)| value)
        .trim()
        .parse::<u32>()
        .ok()?;
    (value != 0).then_some(value)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ProcessIdProbe {
    Attached(u32),
    Unattached,
    MissingLabel,
}

pub(super) fn game_process_id(hwnd: *mut std::ffi::c_void, pid: u32) -> Result<ProcessIdProbe> {
    let _apartment = Apartment::enter()?;
    let Some((automation, root)) = automation_for_process(hwnd, pid)? else {
        return Ok(ProcessIdProbe::Unattached);
    };
    unsafe {
        let condition = automation.CreatePropertyCondition(
            UIA_AutomationIdPropertyId,
            &VARIANT::from(BSTR::from("m_label_processid")),
        )?;
        let labels = root.FindAll(TreeScope_Descendants, &condition)?;
        if labels.Length()? == 0 {
            return Ok(ProcessIdProbe::MissingLabel);
        }
        let label = labels.GetElement(0)?;
        Ok(
            match process_id_from_label(&label.CurrentName()?.to_string()) {
                Some(found) => ProcessIdProbe::Attached(found),
                None => ProcessIdProbe::Unattached,
            },
        )
    }
}

fn rows(hwnd: *mut std::ffi::c_void, pid: u32) -> Result<Vec<Row>> {
    // Only repeat discovery. A click or a value write must never be replayed.
    match read_rows(hwnd, pid) {
        Ok(rows) if !rows.is_empty() => Ok(rows),
        _ => {
            std::thread::sleep(std::time::Duration::from_millis(90));
            read_rows(hwnd, pid)
        }
    }
}

fn read_rows(hwnd: *mut std::ffi::c_void, pid: u32) -> Result<Vec<Row>> {
    unsafe {
        let Some((automation, root)) = automation_for_process(hwnd, pid)? else {
            return Ok(Vec::new());
        };
        let request = automation.CreateCacheRequest()?;
        for property in [
            UIA_AutomationIdPropertyId,
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_ToggleToggleStatePropertyId,
            UIA_ValueValuePropertyId,
            UIA_ValueIsReadOnlyPropertyId,
        ] {
            request.AddProperty(property)?;
        }
        request.AddPattern(UIA_TogglePatternId)?;
        request.AddPattern(UIA_ValuePatternId)?;
        let ids = [
            "m_label_hotkey",
            "m_label_option_name",
            "m_toggle_button",
            "m_input",
            "m_textbox",
        ];
        let conditions = ids
            .iter()
            .map(|id| {
                automation
                    .CreatePropertyCondition(
                        UIA_AutomationIdPropertyId,
                        &VARIANT::from(BSTR::from(*id)),
                    )
                    .map(Some)
            })
            .collect::<Result<Vec<_>>>()?;
        let condition = automation.CreateOrConditionFromNativeArray(&conditions)?;
        let elements = root.FindAllBuildCache(TreeScope_Descendants, &condition, &request)?;
        let mut list: Vec<Row> = Vec::new();
        for index in 0..elements.Length()? {
            let node = elements.GetElement(index)?;
            let id = node.CachedAutomationId()?.to_string();
            if id == "m_label_hotkey" {
                let key = node
                    .CachedName()?
                    .to_string()
                    .replace("数字键", "Num")
                    .replace("數字鍵", "Num");
                list.push(Row {
                    key,
                    ..Row::default()
                });
                continue;
            }
            let Some(row) = list.last_mut() else { continue };
            match id.as_str() {
                "m_label_option_name" if row.label.is_empty() => {
                    row.label = node.CachedName()?.to_string()
                }
                "m_toggle_button" if row.toggle.is_none() => {
                    row.enabled = node.CachedIsEnabled()?.as_bool();
                    row.toggle = node.GetCachedPatternAs(UIA_TogglePatternId).ok();
                    row.button = Some(node);
                }
                "m_input" if node.CachedControlType()? == UIA_CustomControlTypeId => {
                    row.adjustable = true
                }
                "m_textbox"
                    if row.number.is_none()
                        && node.CachedControlType()? == UIA_EditControlTypeId =>
                {
                    row.number = node
                        .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                        .ok()
                        .filter(|pattern| {
                            pattern
                                .CachedIsReadOnly()
                                .is_ok_and(|readonly| !readonly.as_bool())
                        });
                }
                _ => {}
            }
        }
        list.retain(|row| !row.label.is_empty() && row.toggle.is_some());
        Ok(list)
    }
}

#[cfg(test)]
mod tests {
    use super::{known_numeric_switch, process_id_from_label};

    #[test]
    fn recognizes_wukong_numeric_switches_without_changing_one_shot_actions() {
        assert!(known_numeric_switch(39826, "Shift+F1", "编辑生命上限"));
        assert!(known_numeric_switch(
            39826,
            "Shift+F10",
            "Edit Damage Reduction"
        ));
        assert!(!known_numeric_switch(39826, "Shift+F1", "编辑点击物品数量"));
        assert!(!known_numeric_switch(1, "Shift+F1", "Edit Max Health"));
    }

    #[test]
    fn reads_only_a_reported_process_id() {
        assert_eq!(process_id_from_label("进程ID："), None);
        assert_eq!(process_id_from_label("Process ID: 0"), None);
        assert_eq!(process_id_from_label("进程ID：1234"), Some(1234));
        assert_eq!(process_id_from_label("Process ID: 4321 "), Some(4321));
        assert_eq!(process_id_from_label("1234"), Some(1234));
        assert_eq!(process_id_from_label("Process ID: not attached"), None);
    }
}

pub(super) fn read(hwnd: *mut std::ffi::c_void, pid: u32, trainer_id: u64) -> Result<Vec<Control>> {
    let _apartment = Apartment::enter()?;
    rows(hwnd, pid).map(|rows| {
        rows.into_iter()
            .map(|row| {
                let switchable = row.switchable(trainer_id);
                let checked = if switchable {
                    row.toggle
                        .as_ref()
                        .and_then(|toggle| unsafe { toggle.CachedToggleState().ok() })
                        .filter(|state| *state != ToggleState_Indeterminate)
                        .map(|state| state == ToggleState_On)
                } else {
                    None
                };
                Control {
                    key: row.key,
                    label: row.label,
                    enabled: row.enabled,
                    switchable,
                    checked,
                    value: row
                        .number
                        .and_then(|number| unsafe { number.CachedValue().ok() })
                        .map(|value| value.to_string()),
                }
            })
            .collect()
    })
}

pub(super) fn apply(
    hwnd: *mut std::ffi::c_void,
    pid: u32,
    trainer_id: u64,
    key: &str,
    label: &str,
    checked: Option<bool>,
    value: Option<&str>,
    shortcut: Option<
        impl FnOnce(&IUIAutomationElement, &mut Dispatch) -> std::result::Result<(), String>,
    >,
    trace: &mut ActionTrace,
) -> std::result::Result<ControlResult, String> {
    let value = if let Some(value) = value {
        let value = value.trim();
        if value.len() > 24
            || !value.parse::<f64>().is_ok_and(f64::is_finite)
            || !value
                .chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+'))
        {
            return Err("请输入有效数值。".into());
        }
        Some(value)
    } else {
        None
    };
    let _apartment = Apartment::enter().map_err(|_| "无法连接修改器控件。")?;
    let list = rows(hwnd, pid).map_err(|_| "暂时无法读取修改器控件。")?;
    let mut matches = list
        .into_iter()
        .filter(|row| row.key == key && row.label == label);
    let row = matches.next().ok_or("找不到对应的修改器功能。")?;
    if matches.next().is_some() || !row.enabled {
        return Err("该功能当前无法操作。".into());
    }
    let switchable = row.switchable(trainer_id);
    if checked.is_some() && !switchable {
        return Err("请选择数值后点应用。".into());
    }
    let toggle = row.toggle.ok_or("该功能当前无法操作。")?;
    // Some WPF toggle peers change IsChecked without raising the trainer's Click event.
    let activate = |dispatch: &mut Dispatch| match shortcut {
        Some(send) => send(row.button.as_ref().ok_or("找不到原修改器按钮。")?, dispatch),
        None => {
            *dispatch = Dispatch::Uncertain;
            unsafe { toggle.Toggle() }.map_err(|_| "原修改器未能执行该功能。".to_owned())?;
            *dispatch = Dispatch::Sent;
            Ok(())
        }
    };
    let mut result = ControlResult::default();
    unsafe {
        if let Some(value) = value {
            let number = row.number.as_ref().ok_or("该功能没有可编辑的数值。")?;
            // Writing even an unchanged value can focus the trainer's editor.
            let requested = value.parse::<f64>().ok();
            let existing = number
                .CurrentValue()
                .ok()
                .and_then(|v| v.to_string().parse::<f64>().ok());
            if existing != requested {
                trace.value = Some("已尝试写入");
                number
                    .SetValue(&BSTR::from(value))
                    .map_err(|_| "原修改器无法写入该数值。")?;
            }
            let actual = number
                .CurrentValue()
                .map_err(|_| "无法确认修改器写入的数值。")?;
            let actual = actual.to_string();
            if actual.parse::<f64>().ok() != requested {
                return Err("原修改器拒绝了该数值。".into());
            }
            trace.value = Some("已读回请求数值");
            result.value = Some(actual);
            if !switchable {
                // A provider with an Invoke pattern can apply the edit without keyboard focus.
                let apply_button = row.button.as_ref().and_then(|button| {
                    button
                        .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                        .ok()
                });
                if let Some(apply_button) = apply_button {
                    trace.dispatch = Dispatch::Uncertain;
                    apply_button
                        .Invoke()
                        .map_err(|_| "无法确认应用结果，请查看原修改器。")?;
                    trace.dispatch = Dispatch::Sent;
                    return Ok(result);
                }
                activate(&mut trace.dispatch)?;
                return Ok(result);
            }
        }
        if let Some(checked) = checked {
            let state = toggle
                .CurrentToggleState()
                .map_err(|_| "无法读取开关状态。")?;
            if (state == ToggleState_On) != checked {
                activate(&mut trace.dispatch)?;
            }
            let expected = if checked {
                ToggleState_On
            } else {
                ToggleState_Off
            };
            let mut state = toggle
                .CurrentToggleState()
                .map_err(|_| "无法确认开关状态。")?;
            for _ in 0..20 {
                if state == expected {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(45));
                state = toggle
                    .CurrentToggleState()
                    .map_err(|_| "无法确认开关状态。")?;
            }
            if state != expected {
                result.pending = true;
                return Ok(result);
            }
            result.checked = Some(checked);
        } else if value.is_none() {
            return Err("缺少要应用的状态或数值。".into());
        }
    }
    Ok(result)
}

pub(super) fn toggle_or_trigger(
    hwnd: *mut std::ffi::c_void,
    pid: u32,
    trainer_id: u64,
    key: &str,
    label: &str,
) -> std::result::Result<ControlResult, String> {
    let _apartment = Apartment::enter().map_err(|_| "无法连接修改器控件。")?;
    let list = rows(hwnd, pid).map_err(|_| "暂时无法读取修改器控件。")?;
    let mut matches = list
        .into_iter()
        .filter(|row| row.key == key && row.label == label);
    let row = matches.next().ok_or("找不到对应的修改器功能。")?;
    if matches.next().is_some() || !row.enabled {
        return Err("该功能当前无法操作。".into());
    }
    let switchable = row.switchable(trainer_id);
    let toggle = row.toggle.ok_or("该功能当前无法操作。")?;
    unsafe {
        let before = toggle.CurrentToggleState().ok();
        toggle.Toggle().map_err(|_| "原修改器未能操作该功能。")?;
        let checked = if switchable {
            let mut current = toggle.CurrentToggleState().ok();
            if before.is_some() && current == before {
                for _ in 0..6 {
                    std::thread::sleep(std::time::Duration::from_millis(45));
                    current = toggle.CurrentToggleState().ok();
                    if current != before {
                        break;
                    }
                }
            }
            current
                .filter(|state| *state != ToggleState_Indeterminate)
                .map(|state| state == ToggleState_On)
        } else {
            None
        };
        let value = row
            .number
            .and_then(|number| number.CurrentValue().ok())
            .map(|v| v.to_string());
        Ok(ControlResult {
            checked,
            value,
            pending: false,
        })
    }
}
