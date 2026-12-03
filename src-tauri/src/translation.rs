use std::time::Duration;

use serde::Deserialize;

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

#[tauri::command]
pub async fn translate_options(labels: Vec<String>) -> Vec<Option<String>> {
    let mut translations = vec![None; labels.len().min(150)];
    let client = reqwest::Client::new();
    let mut labels = labels
        .into_iter()
        .take(translations.len())
        .enumerate()
        .peekable();
    while let Some((index, label)) = labels.next() {
        if label.is_empty() || label.len() > MAX_BATCH_BYTES || label.contains(['\n', '\r']) {
            continue;
        }
        let mut query = label;
        let mut count = 1;
        while let Some((_, label)) = labels.peek() {
            if label.is_empty()
                || label.contains(['\n', '\r'])
                || query.len() + 1 + label.len() > MAX_BATCH_BYTES
            {
                break;
            }
            query.push('\n');
            query.push_str(label);
            labels.next();
            count += 1;
        }
        let Some(result) = translate_batch(&client, &query, count).await else {
            break;
        };
        for (offset, label) in result.into_iter().enumerate() {
            translations[index + offset] = Some(label);
        }
    }
    translations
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
