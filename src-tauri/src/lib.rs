use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::Emitter;

mod vk;
mod youtube;

const REDIRECT_URI: &str = "http://127.0.0.1:43821/callback";
const CALLBACK_HOST: &str = "127.0.0.1:43821";
const OAUTH_SCOPE: &str = "playlist-read-private playlist-read-collaborative playlist-modify-public playlist-modify-private user-library-read user-library-modify user-read-playback-state user-modify-playback-state user-read-email user-read-private streaming";

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let allowed = url.starts_with("https://open.spotify.com/")
        || url.starts_with("https://oauth.yandex.ru/authorize?")
        || url.starts_with("https://music.yandex.ru/")
        || url.starts_with("https://vk.com/")
        || url.starts_with("https://music.youtube.com/")
        || url.starts_with("https://www.youtube.com/playlist?")
        || url.starts_with("https://console.cloud.google.com/apis/library/youtube.googleapis.com")
        || url.starts_with("https://console.cloud.google.com/auth/clients")
        || url == "https://console.cloud.google.com/auth/audience"
        || url.starts_with("https://oauth.vk.ru/authorize?")
        || url.starts_with("https://oauth.vk.com/authorize?");
    if !allowed || url.contains('\r') || url.contains('\n') || url.contains('\0') {
        return Err("Разрешены ссылки Spotify, Яндекс Музыки и VK.".to_string());
    }
    open_system_browser(&url)
}

#[tauri::command]
fn youtube_has_key() -> Result<bool, String> {
    Ok(credential_vault::read("MusicAggregator.YouTube.ApiKey")?.is_some())
}

#[tauri::command]
fn youtube_set_key(api_key: Option<String>) -> Result<(), String> {
    let target = "MusicAggregator.YouTube.ApiKey";
    let Some(key) = api_key.as_deref().map(str::trim) else {
        return credential_vault::delete(target);
    };
    if !(20..=128).contains(&key.len())
        || !key.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
    {
        return Err("YouTube: проверьте API-ключ.".into());
    }
    credential_vault::store(target, key)
}

#[tauri::command]
async fn youtube_search(query: String) -> Result<serde_json::Value, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 200 {
        return Err("YouTube: введите запрос длиной до 200 символов.".into());
    }
    let key = credential_vault::read("MusicAggregator.YouTube.ApiKey")?;
    let request = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "YouTube: не удалось создать HTTP-клиент.".to_string())?
        .get("https://youtube.googleapis.com/youtube/v3/search")
        .query(&[("part", "snippet"), ("type", "video"), ("videoCategoryId", "10"), ("videoEmbeddable", "true"), ("videoSyndicated", "true"), ("maxResults", "15"), ("q", query)]);
    let (request, auth) = match (youtube::access_token().await, key) {
        (Ok(Some(token)), _) => (request.bearer_auth(token), "вход Google"),
        (_, Some(key)) => (request.header("X-Goog-Api-Key", key), "API-ключ"),
        (Err(error), None) => return Err(error),
        (Ok(None), None) => return Err("Войдите в Google или введите ключ YouTube Data API v3.".into()),
    };
    let result = request.send().await.map_err(|_| "YouTube: сервис поиска недоступен.".to_string())?;
    let status = result.status();
    if !status.is_success() {
        let body = result.json().await.unwrap_or_default();
        return Err(format!("{} ({auth})", youtube::api_error(status.as_u16(), &body)));
    }
    result.json().await.map_err(|_| "YouTube: неожиданный ответ поиска.".into())
}

#[tauri::command]
fn spotify_begin_oauth(
    app: tauri::AppHandle,
    client_id: String,
    code_challenge: String,
    state: String,
    force_consent: bool,
) -> Result<(), String> {
    validate_client_id(&client_id)?;
    validate_pkce_value(&code_challenge, "code challenge")?;
    validate_pkce_value(&state, "state")?;

    let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 43821);
    let listener = TcpListener::bind(address).map_err(|error| {
        format!("Не удалось открыть Spotify callback на {REDIRECT_URI}: {error}")
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("Не удалось подготовить OAuth callback: {error}"))?;

    let mut params = vec![
        ("client_id", client_id.as_str()),
        ("response_type", "code"),
        ("redirect_uri", REDIRECT_URI),
        ("scope", OAUTH_SCOPE),
        ("code_challenge_method", "S256"),
        ("code_challenge", code_challenge.as_str()),
        ("state", state.as_str()),
    ];
    if force_consent {
        params.push(("show_dialog", "true"));
    }
    let query = params
        .drain(..)
        .map(|(key, value)| format!("{key}={}", encode_query(value)))
        .collect::<Vec<_>>()
        .join("&");
    let authorization_url = format!("https://accounts.spotify.com/authorize?{query}");
    open_system_browser(&authorization_url)?;

    thread::spawn(move || serve_spotify_callback(listener, app, state));
    Ok(())
}

#[tauri::command]
fn spotify_store_refresh_token(client_id: String, refresh_token: String) -> Result<(), String> {
    validate_client_id(&client_id)?;
    if refresh_token.is_empty() || refresh_token.len() > 8192 {
        return Err("Spotify refresh token пустой или имеет неверный размер.".to_string());
    }
    let result = credential_vault::store(&credential_target(&client_id), &refresh_token);
    result
}

#[tauri::command]
fn spotify_get_refresh_token(client_id: String) -> Result<Option<String>, String> {
    validate_client_id(&client_id)?;
    credential_vault::read(&credential_target(&client_id))
}

#[tauri::command]
fn spotify_delete_refresh_token(client_id: String) -> Result<(), String> {
    validate_client_id(&client_id)?;
    credential_vault::delete(&credential_target(&client_id))
}

// ---------------------------------------------------------------------------
// Яндекс Музыка. Все запросы к api.music.yandex.net идут отсюда (reqwest), поэтому в WebView2
// нет CORS, а OAuth-токен хранится в Windows Credential Manager и никогда не попадает в интерфейс.
// API неофициальный: контракт может измениться независимо от приложения.
// ---------------------------------------------------------------------------

const YM_API: &str = "https://api.music.yandex.net";
const YM_CLIENT_HEADER: &str = "YandexMusicAndroid/24023621";
const YM_SIGN_SALT: &str = "XGRlBW9FXlekgbPrRHuSiA";
const YM_CRED_TARGET: &str = "MusicAggregator.YandexMusic.Token";

static YM_TOKEN: Mutex<Option<String>> = Mutex::new(None);

fn ym_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .user_agent(YM_CLIENT_HEADER)
        .build()
        .map_err(|error| format!("Яндекс Музыка: не удалось создать HTTP-клиент ({error})"))
}

fn ym_cached_token() -> Option<String> {
    YM_TOKEN.lock().ok().and_then(|guard| guard.clone())
}

fn ym_set_cached_token(token: Option<String>) {
    if let Ok(mut guard) = YM_TOKEN.lock() {
        *guard = token;
    }
}

fn ym_token() -> Result<String, String> {
    if let Some(token) = ym_cached_token() {
        return Ok(token);
    }
    match credential_vault::read(YM_CRED_TARGET)? {
        Some(token) if !token.is_empty() => {
            ym_set_cached_token(Some(token.clone()));
            Ok(token)
        }
        _ => Err("Яндекс Музыка не подключена. Введите OAuth-токен.".to_string()),
    }
}

fn ym_clean_token(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let without_prefix = trimmed.strip_prefix("OAuth ").unwrap_or(trimmed).trim();
    let valid = (10..=512).contains(&without_prefix.len())
        && without_prefix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.');
    if valid {
        Ok(without_prefix.to_string())
    } else {
        Err("OAuth-токен Яндекса пустой или содержит недопустимые символы.".to_string())
    }
}

async fn ym_send(
    method: &str,
    path: &str,
    token: &str,
    query: &[(String, String)],
    form: &[(String, String)],
) -> Result<serde_json::Value, String> {
    if !path.starts_with('/') || path.contains("://") || path.contains("..") || path.contains('\r') || path.contains('\n') {
        return Err("Недопустимый путь запроса к Яндекс Музыке.".to_string());
    }
    let client = ym_client()?;
    let url = format!("{}{}", YM_API, path);
    let builder = match method {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        _ => return Err("Недопустимый HTTP-метод для Яндекс Музыки.".to_string()),
    };
    let mut request = builder
        .header("X-Yandex-Music-Client", YM_CLIENT_HEADER)
        .header("Accept", "application/json");
    if !token.is_empty() {
        request = request.header("Authorization", format!("OAuth {token}"));
    }
    if !query.is_empty() {
        request = request.query(query);
    }
    if !form.is_empty() {
        request = request.form(form);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("Яндекс Музыка: сеть недоступна ({error})"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("Яндекс Музыка: не удалось прочитать ответ ({error})"))?;
    let json: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let detail = json["error"]["message"]
            .as_str()
            .or_else(|| json["error"]["name"].as_str())
            .or_else(|| json["result"].as_str())
            .map(|value| value.to_string())
            .unwrap_or_else(|| text.chars().take(160).collect());
        return Err(format!("Яндекс Музыка HTTP {}: {}", status.as_u16(), detail));
    }
    Ok(json)
}

#[tauri::command]
async fn ym_catalog_page(kind: String, id: String) -> Result<serde_json::Value, String> {
    if id.is_empty() || id.len() > 24 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Некорректный ID каталога".into());
    }
    let path = match kind.as_str() {
        "artist" => format!("/artists/{id}/brief-info"),
        "album" => format!("/albums/{id}/with-tracks"),
        _ => return Err("Неизвестный тип страницы".into()),
    };
    ym_send("GET", &path, &ym_cached_token().unwrap_or_default(), &[], &[]).await
}

#[tauri::command]
async fn ym_search(query: String) -> Result<serde_json::Value, String> {
    let text = query.trim();
    if text.is_empty() || text.chars().count() > 200 {
        return Err("Яндекс Музыка: введите запрос длиной до 200 символов.".into());
    }
    let params = [
        ("text".into(), text.into()),
        ("type".into(), "all".into()),
        ("page".into(), "0".into()),
    ];
    let token = ym_cached_token().unwrap_or_default();
    let response = match ym_send("GET", "/search", &token, &params, &[]).await {
        Err(error) if !token.is_empty() && (error.contains("HTTP 401") || error.contains("HTTP 403")) => {
            ym_send("GET", "/search", "", &params, &[]).await?
        }
        result => result?,
    };
    if !response["result"].is_object() {
        return Err("Яндекс Музыка вернула неожиданный ответ поиска.".into());
    }
    Ok(response)
}

#[tauri::command]
async fn ym_track_clips(track_id: String, clip_ids: Vec<String>, query: String) -> Result<Vec<serde_json::Value>, String> {
    let numeric_id = |id: &str| !id.is_empty() && id.len() <= 24 && id.bytes().all(|byte| byte.is_ascii_digit());
    if !numeric_id(&track_id) || clip_ids.len() > 25 || clip_ids.iter().any(|id| !numeric_id(id)) {
        return Err("Некорректный ID трека или клипа Яндекс Музыки.".into());
    }

    // Clip association and player IDs are public metadata. Never pass account credentials to the player.
    let clips = if clip_ids.is_empty() {
        let text: String = query.trim().chars().take(200).collect();
        if text.is_empty() {
            return Ok(vec![]);
        }
        let params = [("text".into(), text), ("type".into(), "clip".into()), ("page".into(), "0".into())];
        let response = ym_send("GET", "/search", "", &params, &[]).await?;
        response["result"]["clips"]["results"].as_array().cloned().unwrap_or_default()
    } else {
        let params = [("clipIds".into(), clip_ids.join(","))];
        let response = ym_send("GET", "/clips", "", &params, &[]).await?;
        response["result"].as_array().cloned().unwrap_or_default()
    };

    Ok(clips.into_iter().filter(|clip| {
        if !clip_ids.is_empty() {
            return clip["clipId"].as_u64().is_some_and(|id| clip_ids.contains(&id.to_string()))
                || clip["clipId"].as_str().is_some_and(|id| clip_ids.iter().any(|requested| requested == id));
        }
        clip["trackIds"].as_array().is_some_and(|ids| ids.iter().any(|id| {
            id.as_u64().is_some_and(|id| id.to_string() == track_id)
                || id.as_str().is_some_and(|id| id == track_id)
        }))
    }).collect())
}

fn ym_validate_account(status: &serde_json::Value) -> Result<(), String> {
    let account = &status["result"]["account"];
    let has_uid = account["uid"].is_u64() || account["uid"].is_i64() || account["uid"].is_string();
    if has_uid {
        Ok(())
    } else {
        Err("Яндекс не подтвердил аккаунт для Music API: токен недействителен или выдан без доступа к Яндекс Музыке.".to_string())
    }
}

/// Проверяет токен через /account/status, сохраняет его в Credential Manager и возвращает статус аккаунта.
#[tauri::command]
async fn ym_connect(token: String) -> Result<serde_json::Value, String> {
    let token = ym_clean_token(&token)?;
    let status = ym_send("GET", "/account/status", &token, &[], &[]).await?;
    ym_validate_account(&status)?;
    credential_vault::store(YM_CRED_TARGET, &token)?;
    ym_set_cached_token(Some(token));
    Ok(status)
}

/// Восстанавливает сессию из Credential Manager. None — токена нет.
#[tauri::command]
async fn ym_restore() -> Result<Option<serde_json::Value>, String> {
    let token = match credential_vault::read(YM_CRED_TARGET)? {
        Some(token) if !token.is_empty() => token,
        _ => return Ok(None),
    };
    let status = ym_send("GET", "/account/status", &token, &[], &[]).await?;
    ym_validate_account(&status)?;
    ym_set_cached_token(Some(token));
    Ok(Some(status))
}

#[tauri::command]
fn ym_disconnect() -> Result<(), String> {
    ym_set_cached_token(None);
    credential_vault::delete(YM_CRED_TARGET)
}

/// Узкий прокси к api.music.yandex.net: интерфейс передаёт только метод, путь и параметры, токен подставляет Rust.
#[tauri::command]
async fn ym_api(
    method: String,
    path: String,
    query: Option<Vec<(String, String)>>,
    form: Option<Vec<(String, String)>>,
) -> Result<serde_json::Value, String> {
    let token = ym_token()?;
    let query = query.unwrap_or_default();
    let form = form.unwrap_or_default();
    ym_send(&method, &path, &token, &query, &form).await
}

/// Возвращает временную прямую ссылку на mp3 (download-info + подпись md5). Ссылка нигде не сохраняется.
#[tauri::command]
async fn ym_stream_url(track_id: String) -> Result<String, String> {
    let valid_id = !track_id.is_empty()
        && track_id.len() <= 40
        && track_id.bytes().all(|byte| byte.is_ascii_digit() || byte == b':');
    if !valid_id {
        return Err("Недопустимый ID трека Яндекс Музыки.".to_string());
    }
    let token = ym_token()?;
    let info = ym_send("GET", &format!("/tracks/{}/download-info", track_id), &token, &[], &[]).await?;
    let variants = info["result"]
        .as_array()
        .ok_or_else(|| "Яндекс Музыка не вернула варианты загрузки трека.".to_string())?;
    let best = variants
        .iter()
        .filter(|item| item["codec"].as_str() == Some("mp3"))
        .max_by_key(|item| item["bitrateInKbps"].as_u64().unwrap_or(0))
        .or_else(|| variants.first())
        .ok_or_else(|| "Для трека нет доступных вариантов аудио (возможно, нужна подписка Плюс).".to_string())?;
    let mut info_url = best["downloadInfoUrl"]
        .as_str()
        .ok_or_else(|| "В ответе нет downloadInfoUrl.".to_string())?
        .to_string();
    if !info_url.starts_with("https://") || info_url.contains('\r') || info_url.contains('\n') {
        return Err("Яндекс вернул недопустимый downloadInfoUrl.".to_string());
    }
    info_url.push(if info_url.contains('?') { '&' } else { '?' });
    info_url.push_str("format=json");

    let client = ym_client()?;
    let response = client
        .get(&info_url)
        .send()
        .await
        .map_err(|error| format!("Яндекс Музыка: не удалось получить download-info ({error})"))?;
    if !response.status().is_success() {
        return Err(format!("Яндекс Музыка download-info HTTP {}", response.status().as_u16()));
    }
    let data: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("Яндекс Музыка: download-info не JSON ({error})"))?;
    let host = data["host"].as_str().unwrap_or_default();
    let path = data["path"].as_str().unwrap_or_default();
    let ts = data["ts"].as_str().unwrap_or_default();
    let salt = data["s"].as_str().unwrap_or_default();
    let host_ok = !host.is_empty() && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-');
    if !host_ok || !path.starts_with('/') || ts.is_empty() || salt.is_empty() {
        return Err("Яндекс вернул неполные данные для ссылки на аудио.".to_string());
    }
    let digest = md5::compute(format!("{}{}{}", YM_SIGN_SALT, path.trim_start_matches('/'), salt));
    Ok(format!("https://{}/get-mp3/{:x}/{}{}", host, digest, ts, path))
}

fn credential_target(client_id: &str) -> String {
    format!("MusicAggregator.Spotify.Refresh.{client_id}")
}

fn validate_client_id(value: &str) -> Result<(), String> {
    if (10..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        Ok(())
    } else {
        Err("Spotify Client ID содержит недопустимые символы или имеет неверную длину.".to_string())
    }
}

fn validate_pkce_value(value: &str, label: &str) -> Result<(), String> {
    if (43..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        Ok(())
    } else {
        Err(format!("OAuth {label} имеет неверный формат."))
    }
}

fn encode_query(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    encoded
}

fn decode_query(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                output.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let high = (bytes[index + 1] as char).to_digit(16)? as u8;
                let low = (bytes[index + 2] as char).to_digit(16)? as u8;
                output.push((high << 4) | low);
                index += 3;
            }
            b'%' => return None,
            byte => {
                output.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(output).ok()
}

fn serve_spotify_callback(listener: TcpListener, app: tauri::AppHandle, expected_state: String) {
    let deadline = Instant::now() + Duration::from_secs(180);
    while Instant::now() < deadline {
        match listener.accept() {
            Ok((mut stream, peer)) => {
                if peer.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST) {
                    let _ = write_callback_response(&mut stream, 403, "Запрос должен идти с этого компьютера.");
                    continue;
                }
                let Some((path, host)) = read_request_head(&mut stream) else {
                    let _ = write_callback_response(&mut stream, 400, "Не удалось прочитать OAuth callback.");
                    continue;
                };
                if path == "/favicon.ico" {
                    let _ = write_callback_response(&mut stream, 204, "");
                    continue;
                }
                if host.as_deref() != Some(CALLBACK_HOST) || !path.starts_with("/callback?") {
                    let _ = write_callback_response(&mut stream, 404, "Неверный адрес OAuth callback.");
                    continue;
                }

                let params = parse_query(path.split_once('?').map(|(_, query)| query).unwrap_or_default());
                let callback_state = params.get("state").map(String::as_str).unwrap_or_default();
                if callback_state != expected_state {
                    let _ = write_callback_response(&mut stream, 400, "OAuth state не совпал. Вернитесь в приложение и повторите вход.");
                    continue;
                }

                let code = params.get("code").cloned();
                let error = params.get("error").cloned();
                let (status, message) = if code.is_some() {
                    (200, "Spotify подключён. Можно закрыть эту вкладку и вернуться в Music Aggregator.")
                } else {
                    (400, "Spotify не выдал разрешение. Вернитесь в приложение.")
                };
                let _ = write_callback_response(&mut stream, status, message);
                let _ = app.emit(
                    "spotify-auth-callback",
                    serde_json::json!({
                        "state": callback_state,
                        "code": code,
                        "error": error,
                    }),
                );
                return;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(150));
            }
            Err(_) => return,
        }
    }
    let _ = app.emit(
        "spotify-auth-callback",
        serde_json::json!({ "state": expected_state, "error": "callback_timeout" }),
    );
}

fn read_request_head(stream: &mut TcpStream) -> Option<(String, Option<String>)> {
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .ok()?;
    let mut bytes = Vec::with_capacity(1024);
    let mut buffer = [0u8; 1024];
    while bytes.len() < 8192 {
        let count = stream.read(&mut buffer).ok()?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..count]);
        if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }
    let head = String::from_utf8_lossy(&bytes);
    let mut lines = head.lines();
    let request = lines.next()?.trim_end_matches('\r');
    let mut parts = request.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let path = parts.next()?.to_string();
    let host = lines.find_map(|line| {
        let (key, value) = line.trim_end_matches('\r').split_once(':')?;
        key.eq_ignore_ascii_case("host").then(|| value.trim().to_string())
    });
    Some((path, host))
}

fn parse_query(query: &str) -> std::collections::HashMap<String, String> {
    query
        .split('&')
        .filter_map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            Some((decode_query(key)?, decode_query(value)?))
        })
        .collect()
}

fn write_callback_response(stream: &mut TcpStream, status: u16, message: &str) -> std::io::Result<()> {
    let status_text = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        _ => "Not Found",
    };
    let body = if status == 204 {
        String::new()
    } else {
        format!(
            "<!doctype html><meta charset=\"utf-8\"><title>Music Aggregator</title><body style=\"background:#040604;color:#d3e6d8;font:16px monospace;padding:3rem\"><h1>{message}</h1></body>"
        )
    };
    write!(
        stream,
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n\r\n{body}",
        body.len()
    )?;
    stream.flush()
}

#[cfg(windows)]
fn open_system_browser(url: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    let url_wide = std::ffi::OsStr::new(url)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let operation = "open\0".encode_utf16().collect::<Vec<_>>();
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_command: i32,
        ) -> isize;
    }
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            url_wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result <= 32 {
        Err(format!("Не удалось открыть системный браузер (ShellExecuteW={result})."))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn open_system_browser(url: &str) -> Result<(), String> {
    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else {
        ("xdg-open", vec![url])
    };
    std::process::Command::new(program)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Не удалось открыть системный браузер: {error}"))
}

#[cfg(windows)]
mod credential_vault {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[repr(C)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    struct NativeCredential {
        flags: u32,
        credential_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;
    const ERROR_NOT_FOUND: u32 = 1168;

    #[link(name = "Advapi32")]
    extern "system" {
        fn CredWriteW(credential: *const NativeCredential, flags: u32) -> i32;
        fn CredReadW(target: *const u16, credential_type: u32, flags: u32, output: *mut *mut NativeCredential) -> i32;
        fn CredDeleteW(target: *const u16, credential_type: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut c_void);
    }

    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn store(target: &str, secret: &str) -> Result<(), String> {
        let target_wide = wide(target);
        let username = wide("Music Aggregator");
        let mut blob = secret.as_bytes().to_vec();
        let credential = NativeCredential {
            flags: 0,
            credential_type: CRED_TYPE_GENERIC,
            target_name: target_wide.as_ptr() as *mut u16,
            comment: ptr::null_mut(),
            last_written: FileTime { low: 0, high: 0 },
            credential_blob_size: blob.len() as u32,
            credential_blob: blob.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: username.as_ptr() as *mut u16,
        };
        let success = unsafe { CredWriteW(&credential, 0) };
        blob.fill(0);
        if success == 0 {
            Err(format!("Windows Credential Manager: {}", std::io::Error::last_os_error()))
        } else {
            Ok(())
        }
    }

    pub fn read(target: &str) -> Result<Option<String>, String> {
        let target_wide = wide(target);
        let mut credential = ptr::null_mut();
        let success = unsafe { CredReadW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) };
        if success == 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
                return Ok(None);
            }
            return Err(format!("Windows Credential Manager: {error}"));
        }
        let secret = unsafe {
            let entry = &*credential;
            let bytes = std::slice::from_raw_parts(entry.credential_blob, entry.credential_blob_size as usize);
            String::from_utf8(bytes.to_vec()).map_err(|error| error.to_string())
        };
        unsafe { CredFree(credential as *mut c_void) };
        secret.map(Some).map_err(|error| format!("Не удалось прочитать данные из Windows Credential Manager: {error}"))
    }

    pub fn delete(target: &str) -> Result<(), String> {
        let target_wide = wide(target);
        let success = unsafe { CredDeleteW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if success != 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
            Ok(())
        } else {
            Err(format!("Windows Credential Manager: {error}"))
        }
    }
}

#[cfg(not(windows))]
mod credential_vault {
    pub fn store(_target: &str, _secret: &str) -> Result<(), String> {
        Err("Spotify token vault реализован для Windows Credential Manager.".to_string())
    }
    pub fn read(_target: &str) -> Result<Option<String>, String> {
        Err("Spotify token vault реализован для Windows Credential Manager.".to_string())
    }
    pub fn delete(_target: &str) -> Result<(), String> {
        Err("Spotify token vault реализован для Windows Credential Manager.".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|_app| {
            #[cfg(windows)]
            if let Err(error) = youtube::enable_embeds(_app) {
                eprintln!("Не удалось настроить плеер YouTube: {error}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            spotify_begin_oauth,
            spotify_store_refresh_token,
            spotify_get_refresh_token,
            spotify_delete_refresh_token,
            open_external_url,
            youtube_search,
            youtube::youtube_player_page,
            youtube_has_key,
            youtube_set_key,
            youtube::youtube_connect,
            youtube::youtube_oauth_configured,
            youtube::youtube_validate_oauth_client,
            youtube::youtube_cancel_connect,
            youtube::youtube_account,
            youtube::youtube_library,
            youtube::youtube_disconnect,
            ym_connect,
            ym_restore,
            ym_disconnect,
            ym_api,
            ym_search,
            ym_catalog_page,
            ym_track_clips,
            ym_stream_url,
            vk::vk_connect,
            vk::vk_restore,
            vk::vk_disconnect,
            vk::vk_audio,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tauri application");
}
