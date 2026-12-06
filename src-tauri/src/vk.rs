use crate::credential_vault;
use serde_json::{json, Value};
use std::time::Duration;

const CREDENTIAL: &str = "MusicAggregator.VK.Token";
const API_VERSION: &str = "5.199";

async fn request(method: &str, token: &str, params: &[(&str, String)]) -> Result<Value, String> {
    let mut form = vec![("access_token", token), ("v", API_VERSION)];
    form.extend(params.iter().map(|(key, value)| (*key, value.as_str())));
    let client = reqwest::Client::builder()
        .user_agent(concat!("MusicAggregator/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "VK: не удалось создать HTTP-клиент.".to_string())?;
    let response = client
        .post(format!("https://api.vk.com/method/{method}"))
        .form(&form)
        .send()
        .await
        .map_err(|_| format!("VK {method}: не удалось связаться с API."))?;
    let status = response.status();
    let body = response.json::<Value>().await;
    if let Ok(Some(message)) = body.as_ref().map(|body| api_error(method, body, token)) {
        return Err(message);
    }
    if !status.is_success() {
        return Err(format!("VK {method}: HTTP {}", status.as_u16()));
    }
    let body = body.map_err(|_| format!("VK {method}: неожиданный ответ API."))?;
    body.get("response")
        .cloned()
        .ok_or_else(|| format!("VK {method}: API не вернул данные."))
}

fn api_error(method: &str, body: &Value, token: &str) -> Option<String> {
    let error = body.get("error").filter(|error| !error.is_null())?;
    let code = error["error_code"].as_i64();
    let detail = error["error_msg"]
        .as_str()
        .map(|message| message.replace(token, "[скрыто]"))
        .map(|message| message.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| "VK не вернул описание ошибки.".to_string());
    let prefix = match code {
        Some(3 | 7 | 15 | 20 | 23 | 200 | 201) if method.starts_with("audio.") => {
            "VK_AUDIO_LIMITED: "
        }
        _ => "",
    };
    let code = code
        .map(|code| format!(" (код {code})"))
        .unwrap_or_default();
    Some(format!("{prefix}VK {method}{code}: {detail}"))
}

fn audio_page(method: &str, response: Value, offset: u32) -> Result<Value, String> {
    let (items, count) = match &response {
        Value::Array(values) => match values.first().and_then(Value::as_u64) {
            Some(count) => (&values[1..], Some(count)),
            None => (&values[..], None),
        },
        Value::Object(object) => {
            let items = object.get("items").and_then(Value::as_array)
                .ok_or_else(|| format!("VK {method}: в ответе нет массива items."))?;
            let count = object.get("count").and_then(Value::as_u64);
            (&items[..], count)
        }
        _ => return Err(format!("VK {method}: неожиданный формат списка.")),
    };
    if items.iter().any(|item| !item.is_object()) {
        return Err(format!("VK {method}: неожиданный элемент списка."));
    }
    Ok(json!({ "items": items, "count": count.unwrap_or(offset as u64 + items.len() as u64) }))
}

async fn account(token: &str) -> Result<Value, String> {
    let users = request("users.get", token, &[]).await?;
    users
        .get(0)
        .filter(|user| user["id"].as_i64().is_some())
        .cloned()
        .ok_or_else(|| "VK: API не вернул аккаунт.".to_string())
}

#[tauri::command]
pub async fn vk_connect(token: String) -> Result<Value, String> {
    let token = token.trim();
    if !(10..=2048).contains(&token.len())
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return Err("Введите действительный access_token VK.".to_string());
    }
    let user = account(token).await?;
    credential_vault::store(CREDENTIAL, token)?;
    Ok(user)
}

#[tauri::command]
pub async fn vk_restore() -> Result<Option<Value>, String> {
    match credential_vault::read(CREDENTIAL)? {
        Some(token) => account(&token).await.map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
pub fn vk_disconnect() -> Result<(), String> {
    credential_vault::delete(CREDENTIAL)
}

#[tauri::command]
pub async fn vk_audio(
    method: String,
    owner_id: Option<i64>,
    playlist_id: Option<i64>,
    access_key: Option<String>,
    query: Option<String>,
    offset: Option<u32>,
) -> Result<Value, String> {
    let mut params = vec![(
        "count",
        if method == "audio.get" { "100" } else { "50" }.to_string(),
    )];
    match method.as_str() {
        "audio.get" | "audio.getPlaylists" => {
            if let Some(owner) = owner_id {
                params.push(("owner_id", owner.to_string()));
            }
            if method == "audio.get" {
                if let Some(id) = playlist_id {
                    params.push(("album_id", id.to_string()));
                }
                if let Some(key) = access_key {
                    params.push(("access_key", key));
                }
            }
            params.push(("offset", offset.unwrap_or_default().to_string()));
        }
        "audio.search" => params.push((
            "q",
            query
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "Введите поисковый запрос.".to_string())?,
        )),
        _ => return Err("VK: неизвестный аудиометод.".to_string()),
    }
    let token = credential_vault::read(CREDENTIAL)?.ok_or_else(|| "Подключите VK.".to_string())?;
    let response = request(&method, &token, &params).await?;
    audio_page(&method, response, offset.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_audio_page_shapes() {
        let track = json!({ "id": 4 });
        for response in [
            json!({ "count": 1, "items": [track] }),
            json!([track]),
            json!([1, track]),
        ] {
            assert_eq!(audio_page("audio.get", response, 0).unwrap(),
                json!({ "count": 1, "items": [track] }));
        }
        assert!(audio_page("audio.get", json!({ "count": 5 }), 0).is_err());
    }

    #[test]
    fn retains_vk_diagnostic_without_credentials() {
        let response = json!({ "error": { "error_code": 15, "error_msg": "Access denied: secret" } });
        let message = api_error("audio.get", &response, "secret").unwrap();
        assert_eq!(message, "VK_AUDIO_LIMITED: VK audio.get (код 15): Access denied: [скрыто]");
    }
}
