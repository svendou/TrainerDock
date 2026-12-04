use std::time::Duration;

use serde::Deserialize;
use tauri::State;

use crate::settings::{self, Store};

const MAX_BATCH_BYTES: usize = 450;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Translation {
    response_status: u16,
    response_data: ResponseData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResponseData {
    translated_text: String,
}

pub fn builtin_translation(label: &str) -> Option<String> {
    let trimmed = label.trim();
    let lower = trimmed.to_ascii_lowercase();
    let exact = match lower.as_str() {
        "god mode/ignore hits" | "god mode / ignore hits" => Some("无敌模式／无视伤害判定"),
        "god mode" => Some("无敌模式"),
        "infinite health" | "unlimited health" => Some("无限生命"),
        "infinite mana" | "infinite mp" => Some("无限法力"),
        "infinite stamina" | "unlimited stamina" => Some("无限体力"),
        "infinite energy" => Some("无限能量"),
        "infinite focus" => Some("无限专注／棍势"),
        "infinite shield" | "infinite armor" => Some("无限护盾／护甲"),
        "infinite oxygen" | "infinite breath" => Some("无限氧气"),
        "infinite ammo" | "unlimited ammo" => Some("无限弹药"),
        "no reload" => Some("无需装填"),
        "infinite ammo & no reload" | "infinite ammo/no reload" => Some("无限弹药与无需装填"),
        "no recoil" => Some("无后坐力"),
        "super accuracy" => Some("超级精准"),
        "rapid fire" => Some("快速射击"),
        "infinite grenades" | "infinite throwables" => Some("无限投掷物"),
        "infinite items" | "unlimited items" => Some("无限物品"),
        "infinite consumables" => Some("无限消耗品"),
        "infinite durability" | "infinite weapon durability" => Some("无限耐久度"),
        "infinite money" | "infinite gold" | "infinite credits" | "infinite cash"
        | "infinite coins" => Some("无限金钱"),
        "money multiplier" | "gold multiplier" => Some("金钱倍率"),
        "infinite exp" | "max exp" | "infinite xp" => Some("无限经验"),
        "exp multiplier" | "xp multiplier" => Some("经验倍率"),
        "infinite skill points" => Some("无限技能点"),
        "super damage/one hit kills"
        | "super damage / one hit kills"
        | "one hit kill"
        | "one-hit kills"
        | "one hit kills" => Some("超级伤害／一击必杀"),
        "damage multiplier" => Some("伤害倍率"),
        "defense multiplier" => Some("防御倍率"),
        "healing multiplier" => Some("治疗倍率"),
        "stealth mode" | "invisible" | "undetected" => Some("隐身／潜行模式"),
        "set game speed" => Some("设置游戏速度"),
        "set player speed" => Some("设置角色速度"),
        "set movement speed" => Some("设置移动速度"),
        "set run speed" => Some("设置奔跑速度"),
        "set jump height" => Some("设置跳跃高度"),
        "infinite jumps" | "multi jump" => Some("无限跳跃"),
        "zero weight" | "no weight" | "infinite weight" | "infinite carry weight" => {
            Some("无负重限制")
        }
        "100% drop rate" | "max drop rate" => Some("100% 掉落率"),
        "100% critical rate" | "max critical hit chance" | "100% critical chance" => {
            Some("100% 暴击率")
        }
        "instant skill cooldown" | "no skill cooldown" | "instant cooldown" => Some("技能瞬间冷却"),
        "instant spell cooldown" => Some("法术瞬间冷却"),
        "freeze daytime" | "freeze time" | "freeze time of day" => Some("锁定昼夜时间"),
        "freeze timer" | "freeze mission timer" => Some("锁定倒计时"),
        "ignore crafting requirements" | "easy craft" | "free crafting" => Some("无视制作材料需求"),
        "teleport to waypoint" => Some("传送至标记点"),
        _ => None,
    };
    exact.map(str::to_owned)
}

#[tauri::command]
pub async fn translate_options(
    labels: Vec<String>,
    state: State<'_, Store>,
) -> Result<Vec<Option<String>>, String> {
    let limit = labels.len().min(150);
    let mut translations = vec![None; limit];
    let mut pending = Vec::new();
    for (index, label) in labels.into_iter().take(limit).enumerate() {
        if let Some(local) = builtin_translation(&label) {
            translations[index] = Some(local);
        } else if !label.is_empty()
            && label.len() <= MAX_BATCH_BYTES
            && !label.contains(['\n', '\r'])
        {
            pending.push((index, label));
        }
    }
    if pending.is_empty() {
        return Ok(translations);
    }
    let client = state
        .settings()
        .and_then(|cfg| settings::translation_client(&cfg))
        .unwrap_or_else(|_| reqwest::Client::new());
    let mut iter = pending.into_iter().peekable();
    while let Some((first_index, first_label)) = iter.next() {
        let mut indices = vec![first_index];
        let mut query = first_label;
        while let Some((_, next_label)) = iter.peek() {
            if query.len() + 1 + next_label.len() > MAX_BATCH_BYTES {
                break;
            }
            let (next_idx, next_label) = iter.next().unwrap();
            query.push('\n');
            query.push_str(&next_label);
            indices.push(next_idx);
        }
        let Some(result) = translate_batch(&client, &query, indices.len()).await else {
            break;
        };
        for (idx, translated) in indices.into_iter().zip(result) {
            translations[idx] = Some(translated);
        }
    }
    Ok(translations)
}

async fn translate_batch(
    client: &reqwest::Client,
    query: &str,
    count: usize,
) -> Option<Vec<String>> {
    let response: Translation = client
        .get("https://api.mymemory.translated.net/get")
        .query(&[("langpair", "en|zh-CN"), ("q", query)])
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()?;
    if response.response_status != 200 {
        return None;
    }
    let lines: Vec<_> = response
        .response_data
        .translated_text
        .lines()
        .map(|line| line.trim().to_owned())
        .collect();
    (lines.len() == count && lines.iter().all(|line| !line.is_empty())).then_some(lines)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_common_fling_labels_offline() {
        assert_eq!(
            builtin_translation("Infinite Health").as_deref(),
            Some("无限生命")
        );
        assert_eq!(
            builtin_translation("Super Damage/One Hit Kills").as_deref(),
            Some("超级伤害／一击必杀")
        );
        assert!(builtin_translation("Some Custom Boss Mechanic").is_none());
    }
}
