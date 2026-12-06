use crate::{
    credential_vault, open_system_browser, parse_query, read_request_head, write_callback_response,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write;
use std::net::{Ipv4Addr, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};
use tauri::async_runtime::Mutex;

const SESSION: &str = "MusicAggregator.YouTube.OAuth";
const SCOPE: &str = "https://www.googleapis.com/auth/youtube.readonly";
static AUTH_FLOW: Mutex<()> = Mutex::const_new(());
static CANCELLED: AtomicBool = AtomicBool::new(false);
static ACCESS: Mutex<Option<AccessToken>> = Mutex::const_new(None);

#[cfg(windows)]
pub fn enable_embeds(app: &tauri::App) -> tauri::Result<()> {
    use tauri::Manager;
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, WebResourceRequestedEventHandler};
    use windows_core::{w, Interface, HSTRING, PWSTR};

    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    let referer = HSTRING::from(format!("https://{}/", app.config().identifier));
    window.with_webview(move |webview| {
        let install = || -> windows_core::Result<()> {
            // WebView2 owns these interfaces and dispatches the handler on its UI thread.
            unsafe {
                let core = webview.controller().CoreWebView2()?;
                let filters: ICoreWebView2_22 = core.cast()?;
                filters.AddWebResourceRequestedFilterWithRequestSourceKinds(
                    w!("https://www.youtube.com/embed/*"),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )?;
                let handler = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let request = args.Request()?;
                        let mut uri = PWSTR::null();
                        request.Uri(&mut uri)?;
                        if webview2_com::take_pwstr(uri).starts_with("https://www.youtube.com/embed/") {
                            request.Headers()?.SetHeader(w!("Referer"), &referer)?;
                        }
                    }
                    Ok(())
                }));
                let mut registration = 0;
                core.add_WebResourceRequested(&handler, &mut registration)?;
            }
            Ok(())
        };
        if let Err(error) = install() {
            eprintln!("Не удалось настроить заголовок YouTube WebView2: {error}");
        }
    })
}

struct AccessToken {
    value: String,
    usable_until: Instant,
}

fn client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "YouTube: не удалось создать HTTP-клиент.".into())
}

fn credentials(config: &Value) -> Result<(&str, &str), String> {
    let id = config["client_id"]
        .as_str()
        .filter(|id| id.ends_with(".apps.googleusercontent.com"));
    let secret = config["client_secret"]
        .as_str()
        .filter(|secret| !secret.is_empty() && secret.len() <= 256);
    match (id, secret) {
        (Some(id), Some(secret)) if id.len() <= 256 => Ok((id, secret)),
        _ => Err("Вставьте JSON OAuth-клиента Google с типом Desktop app.".into()),
    }
}

fn nonce() -> Result<String, String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Не удалось создать параметры OAuth.".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

// Serve the SDK outside the Tauri origin. This one-shot endpoint only serves static HTML.
#[tauri::command]
pub fn youtube_player_page() -> Result<String, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let host = listener.local_addr().map_err(|e| e.to_string())?.to_string();
    let path = format!("/player/{}", nonce()?);
    let url = format!("http://{host}{path}");
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    if read_request_head(&mut stream) != Some((path.clone(), Some(host.clone()))) {
                        let _ = write_callback_response(&mut stream, 404, "Not found");
                        continue;
                    }
                    let body = include_str!("youtube-player.html");
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}", body.len());
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(25)),
                Err(_) => break,
            }
        }
    });
    Ok(url)
}

fn receive_code(listener: TcpListener, host: &str, state: &str) -> Result<String, String> {
    let deadline = Instant::now() + Duration::from_secs(150);
    while Instant::now() < deadline {
        check_cancelled()?;
        match listener.accept() {
            Ok((mut stream, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let Some((path, received_host)) = read_request_head(&mut stream) else {
                    continue;
                };
                let Some(query) = path
                    .strip_prefix("/callback?")
                    .filter(|_| received_host.as_deref() == Some(host))
                else {
                    let _ = write_callback_response(&mut stream, 404, "Неизвестный адрес OAuth.");
                    continue;
                };
                let params = parse_query(query);
                if params.get("state").map(String::as_str) != Some(state) {
                    let _ = write_callback_response(&mut stream, 400, "Неверное состояние OAuth.");
                    continue;
                }
                if let Some(code) = params.get("code").filter(|code| !code.is_empty()) {
                    let _ = write_callback_response(
                        &mut stream,
                        200,
                        "Ответ Google получен. Вернитесь в Music Aggregator.",
                    );
                    return Ok(code.clone());
                }
                let _ = write_callback_response(
                    &mut stream,
                    400,
                    "Google не выдал разрешение. Вернитесь в Music Aggregator.",
                );
                return Err("Google не выдал разрешение на чтение YouTube. Проверьте согласие и список тестовых пользователей.".into());
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(100))
            }
            Err(_) => return Err("Не удалось принять ответ Google.".into()),
        }
    }
    Err("Google не вернул ответ вовремя. Повторите вход.".into())
}

fn check_cancelled() -> Result<(), String> {
    if CANCELLED.load(Ordering::Acquire) {
        return Err("Вход в Google отменён.".into());
    }
    Ok(())
}

async fn exchange(form: &[(&str, &str)]) -> Result<Value, String> {
    let response = client()?
        .post("https://oauth2.googleapis.com/token")
        .form(form)
        .send()
        .await
        .map_err(|_| "Не удалось подключиться к Google OAuth.".to_string())?;
    let status = response.status();
    let body: Value = response
        .json()
        .await
        .map_err(|_| "Google вернул неожиданный ответ OAuth.".to_string())?;
    if !status.is_success() {
        return Err(match body["error"].as_str() {
            Some("invalid_grant") => {
                "Срок входа Google истёк или доступ был отозван. Войдите заново.".into()
            }
            Some("invalid_client" | "unauthorized_client") => {
                "Google отклонил OAuth-клиент. Проверьте JSON клиента Desktop app.".into()
            }
            _ => format!("Google OAuth: ошибка HTTP {}.", status.as_u16()),
        });
    }
    Ok(body)
}

fn read_access(body: &Value) -> Result<AccessToken, String> {
    let value = body["access_token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Google не выдал токен доступа.".to_string())?;
    let seconds = body["expires_in"].as_u64().unwrap_or(3600).min(3600);
    Ok(AccessToken {
        value: value.to_string(),
        usable_until: Instant::now() + Duration::from_secs(seconds.saturating_sub(30)),
    })
}

pub async fn access_token() -> Result<Option<String>, String> {
    let mut cache = ACCESS.lock().await;
    if let Some(token) = cache
        .as_ref()
        .filter(|token| Instant::now() < token.usable_until)
    {
        return Ok(Some(token.value.clone()));
    }
    let Some(stored) = credential_vault::read(SESSION)? else {
        return Ok(None);
    };
    let config: Value = serde_json::from_str(&stored)
        .map_err(|_| "Сохранённые данные Google повреждены. Войдите заново.".to_string())?;
    let (client_id, client_secret) = credentials(&config)?;
    let refresh_token = config["refresh_token"]
        .as_str()
        .ok_or_else(|| "Войдите в Google заново.".to_string())?;
    let body = exchange(&[
        ("grant_type", "refresh_token"),
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("refresh_token", refresh_token),
    ])
    .await?;
    if let Some(new_refresh_token) = body["refresh_token"]
        .as_str()
        .filter(|token| !token.is_empty())
    {
        save_session(client_id, client_secret, new_refresh_token)?;
    }
    let token = read_access(&body)?;
    let result = token.value.clone();
    *cache = Some(token);
    Ok(Some(result))
}

fn save_session(id: &str, secret: &str, refresh: &str) -> Result<(), String> {
    credential_vault::store(
        SESSION,
        &json!({ "client_id": id, "client_secret": secret, "refresh_token": refresh }).to_string(),
    )
}

pub fn api_error(status: u16, body: &Value) -> String {
    let error = &body["error"];
    let reasons = ["details", "errors"].into_iter().flat_map(|key| {
        error[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["reason"].as_str())
    });
    let mut first_reason = None;
    for reason in reasons {
        if first_reason.is_none()
            && reason.len() <= 80
            && reason
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            first_reason = Some(reason);
        }
        let message = match reason {
            "SERVICE_DISABLED" | "accessNotConfigured" => "Проверьте, что YouTube Data API v3 включён в проекте, которому принадлежат учётные данные.",
            "quotaExceeded" | "dailyLimitExceeded" | "QUOTA_EXCEEDED" => "Исчерпана квота YouTube Data API v3 для проекта. Проверьте раздел «Квоты» в Google Cloud.",
            "rateLimitExceeded" | "userRateLimitExceeded" | "RATE_LIMIT_EXCEEDED" => "Слишком много запросов. Повторите поиск позже.",
            "API_KEY_INVALID" | "keyInvalid" | "API_KEY_EXPIRED" => "Google отклонил API-ключ. Проверьте ключ в настройках YouTube.",
            "API_KEY_SERVICE_BLOCKED" | "API_KEY_HTTP_REFERRER_BLOCKED" | "API_KEY_IP_ADDRESS_BLOCKED" | "API_KEY_ANDROID_APP_BLOCKED" | "API_KEY_IOS_APP_BLOCKED" | "ipRefererBlocked" => {
                "Ограничения API-ключа не разрешают этот запрос из плеера. Проверьте ограничения ключа в Google Cloud или войдите через Google."
            }
            "ACCESS_TOKEN_SCOPE_INSUFFICIENT" | "insufficientPermissions" => "Аккаунт не выдал разрешение на чтение YouTube. Войдите заново и подтвердите доступ.",
            "youtubeSignupRequired" => "У выбранного аккаунта нет канала YouTube. Откройте YouTube этим аккаунтом и проверьте настройки канала.",
            _ => continue,
        };
        return format!("YouTube: {message} [{reason}]");
    }
    let message = match status {
        401 => "Google отклонил токен. Войдите снова в настройках YouTube.",
        403 => "Google запретил запрос.",
        404 => "Запрошенный ресурс не найден.",
        429 => "Слишком много запросов. Повторите позже.",
        _ => "Запрос завершился ошибкой.",
    };
    match first_reason {
        Some(reason) => format!("YouTube: {message} [HTTP {status}, {reason}]"),
        None => format!("YouTube: {message} [HTTP {status}]"),
    }
}

async fn data(method: &str, params: &[(&str, &str)], token: &str) -> Result<Value, String> {
    let response = client()?
        .get(format!(
            "https://youtube.googleapis.com/youtube/v3/{method}"
        ))
        .bearer_auth(token)
        .query(params)
        .send()
        .await
        .map_err(|_| "YouTube: не удалось получить данные.".to_string())?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        let mut cache = ACCESS.lock().await;
        if cache.as_ref().is_some_and(|cached| cached.value == token) {
            *cache = None;
        }
        return Err("YouTube отклонил токен. Повторите запрос или войдите заново.".into());
    }
    let status = response.status();
    if !status.is_success() {
        let body = response.json().await.unwrap_or_default();
        return Err(api_error(status.as_u16(), &body));
    }
    response
        .json()
        .await
        .map_err(|_| "YouTube вернул неожиданный ответ.".into())
}

async fn account(token: &str) -> Value {
    match data("channels", &[("part", "snippet"), ("mine", "true")], token).await {
        Ok(response) => {
            let label = response["items"][0]["snippet"]["title"]
                .as_str()
                .unwrap_or("Аккаунт Google");
            json!({ "label": label })
        }
        Err(warning) => json!({ "label": "Аккаунт Google", "warning": warning }),
    }
}

fn desktop_config(client_json: &str) -> Result<Value, String> {
    if client_json.len() > 16384 {
        return Err("Файл OAuth-клиента Google слишком большой.".into());
    }
    let config: Value = serde_json::from_str(client_json)
        .map_err(|_| "Нужен JSON OAuth-клиента, скачанный из Google Cloud.".to_string())?;
    let installed = config.get("installed").ok_or_else(|| {
        if config.get("web").is_some() {
            "Этот файл создан для веб-приложения. В Google Cloud нажмите «Создать клиент», выберите «Приложение для компьютера» (Desktop app) и скачайте новый JSON.".to_string()
        } else {
            "Выберите JSON OAuth-клиента типа «Приложение для компьютера» (Desktop app).".to_string()
        }
    })?;
    credentials(installed)?;
    Ok(installed.clone())
}

fn existing_config() -> Result<Option<Value>, String> {
    if let Some(saved) = credential_vault::read(SESSION)? {
        if let Ok(config) = serde_json::from_str::<Value>(&saved) {
            if credentials(&config).is_ok() {
                return Ok(Some(config));
            }
        }
    }
    // Только переменная окружения времени запуска: секрет клиента не вшивается в exe при сборке.
    std::env::var("MUSIC_AGGREGATOR_GOOGLE_OAUTH_JSON")
        .ok()
        .map(|config| desktop_config(&config))
        .transpose()
}

#[tauri::command]
pub fn youtube_oauth_configured() -> Result<bool, String> {
    Ok(existing_config()?.is_some())
}

#[tauri::command]
pub fn youtube_validate_oauth_client(client_json: String) -> Result<(), String> {
    desktop_config(&client_json).map(|_| ())
}

#[tauri::command]
pub fn youtube_cancel_connect() {
    CANCELLED.store(true, Ordering::Release);
}

#[tauri::command]
pub async fn youtube_connect(client_json: String) -> Result<Value, String> {
    let _flow = AUTH_FLOW
        .try_lock()
        .map_err(|_| "Вход Google уже выполняется.".to_string())?;
    CANCELLED.store(false, Ordering::Release);
    let config = if client_json.trim().is_empty() {
        existing_config()?
            .ok_or_else(|| "Выберите JSON OAuth-клиента Google в окне входа.".to_string())?
    } else {
        desktop_config(&client_json)?
    };
    let (client_id, client_secret) = credentials(&config)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|_| "Не удалось открыть локальный порт OAuth.".to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "Не удалось настроить локальный порт OAuth.".to_string())?;
    let host = listener
        .local_addr()
        .map_err(|_| "Не удалось определить адрес OAuth.".to_string())?
        .to_string();
    let redirect = format!("http://{host}/callback");
    let verifier = nonce()?;
    let state = nonce()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url =
        Url::parse("https://accounts.google.com/o/oauth2/v2/auth").expect("fixed OAuth endpoint");
    url.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", SCOPE),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("access_type", "offline"),
        ("prompt", "consent select_account"),
    ]);
    open_system_browser(url.as_str())?;
    let code = tauri::async_runtime::spawn_blocking(move || receive_code(listener, &host, &state))
        .await
        .map_err(|_| "Локальный вход Google завершился с ошибкой.".to_string())??;
    let body = exchange(&[
        ("grant_type", "authorization_code"),
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("redirect_uri", &redirect),
        ("code", &code),
        ("code_verifier", &verifier),
    ])
    .await?;
    check_cancelled()?;
    if let Some(scope) = body["scope"].as_str() {
        if !scope.split_whitespace().any(|scope| scope == SCOPE) {
            return Err("Google не выдал разрешение на чтение YouTube. Повторите вход и подтвердите доступ.".into());
        }
    }
    let token = read_access(&body)?;
    let refresh = body["refresh_token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| {
            "Google не выдал токен для сохранения входа. Повторите авторизацию.".to_string()
        })?;
    let mut cache = ACCESS.lock().await;
    check_cancelled()?;
    save_session(client_id, client_secret, refresh)?;
    let value = token.value.clone();
    *cache = Some(token);
    drop(cache);
    Ok(account(&value).await)
}

#[tauri::command]
pub async fn youtube_account() -> Result<Option<Value>, String> {
    match access_token().await? {
        Some(token) => Ok(Some(account(&token).await)),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn youtube_library(playlist_id: Option<String>) -> Result<Vec<Value>, String> {
    let token = access_token()
        .await?
        .ok_or_else(|| "Сначала войдите через Google.".to_string())?;
    let (method, filter) = match playlist_id.as_deref() {
        Some(id)
            if (1..=128).contains(&id.len())
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte)) =>
        {
            ("playlistItems", ("playlistId", id))
        }
        Some(_) => return Err("Недопустимый ID плейлиста YouTube.".into()),
        None => ("playlists", ("mine", "true")),
    };
    let mut page_token = String::new();
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    loop {
        let mut params = vec![("part", "snippet"), ("maxResults", "50"), filter];
        if !page_token.is_empty() {
            params.push(("pageToken", &page_token));
        }
        let response = data(method, &params, &token).await?;
        let page = response["items"]
            .as_array()
            .ok_or_else(|| "YouTube не вернул список.".to_string())?;
        items.extend(page.iter().cloned());
        match response["nextPageToken"]
            .as_str()
            .filter(|next| !next.is_empty())
        {
            Some(next) if seen.insert(next.to_string()) => page_token = next.to_string(),
            Some(_) => return Err("YouTube повторил страницу списка.".into()),
            None => return Ok(items),
        }
    }
}

#[tauri::command]
pub async fn youtube_disconnect() -> Result<(), String> {
    let _flow = AUTH_FLOW
        .try_lock()
        .map_err(|_| "Дождитесь окончания входа Google.".to_string())?;
    let mut cache = ACCESS.lock().await;
    credential_vault::delete(SESSION)?;
    *cache = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    #[cfg(windows)]
    #[test]
    #[ignore = "Opens a visible WebView2 window and plays a public YouTube sample"]
    fn public_video_in_webview() {
        let player = youtube_player_page().unwrap();
        let html = include_str!("youtube-player-check.html").replace("PLAYER_PAGE", &player);
        let (send, receive) = std::sync::mpsc::channel();
        let mut context = tauri::generate_context!();
        context.config_mut().app.windows.clear();
        let app = tauri::Builder::default().any_thread()
            .register_uri_scheme_protocol("player-check", move |_, _| {
                tauri::http::Response::builder().header("Content-Type", "text/html; charset=utf-8")
                    .body(html.clone().into_bytes()).unwrap()
            })
            .setup(move |app| {
                let window = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External("about:blank".parse()?))
                    .title("Проверка встроенного YouTube").inner_size(640.0, 420.0)
                    .data_directory(std::env::temp_dir().join("music-aggregator-player-check"))
                    .on_navigation(move |url| {
                        if url.host_str() == Some("result.invalid") {
                            let _ = send.send(url.path().to_owned());
                            return false;
                        }
                        true
                    }).build()?;
                enable_embeds(app)?;
                window.navigate("http://player-check.localhost/".parse()?)?;
                let handle = app.handle().clone();
                thread::spawn(move || {
                    let result = receive.recv_timeout(Duration::from_secs(40)).unwrap_or_else(|_| "/timeout".into());
                    eprintln!("YouTube WebView2: {result}");
                    handle.exit(if result == "/playing" { 0 } else { 1 });
                });
                Ok(())
            }).build(context).unwrap();
        assert_eq!(app.run_return(|_, _| {}), 0);
    }

    #[test]
    fn player_page_serves_the_isolated_widget() {
        let url = Url::parse(&youtube_player_page().unwrap()).unwrap();
        let host = format!("127.0.0.1:{}", url.port().unwrap());
        for (path, status) in [("/wrong", "404"), (url.path(), "200")] {
            let mut socket = TcpStream::connect(&host).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            write!(socket, "GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).unwrap();
            assert!(response.starts_with(&format!("HTTP/1.1 {status}")));
            if status == "200" {
                assert!(response.ends_with(include_str!("youtube-player.html")));
            }
        }
    }

    #[test]
    fn diagnoses_google_search_errors() {
        for (error, expected) in [
            (
                json!({"details":[{"reason":"SERVICE_DISABLED"}]}),
                "API v3 включён",
            ),
            (
                json!({"errors":[{"reason":"quotaExceeded"}]}),
                "Исчерпана квота",
            ),
            (
                json!({"details":[{"reason":"API_KEY_HTTP_REFERRER_BLOCKED"}]}),
                "Ограничения API-ключа",
            ),
            (
                json!({"errors":[{"reason":"insufficientPermissions"}]}),
                "разрешение на чтение",
            ),
        ] {
            let body = json!({"error":error});
            assert!(api_error(403, &body).contains(expected));
        }
        assert!(api_error(403, &json!({"error":{"message":"secret"}})).ends_with("[HTTP 403]"));
    }

    #[test]
    fn desktop_credentials_and_pkce_nonce() {
        let client =
            json!({"client_id":"demo.apps.googleusercontent.com", "client_secret":"example"});
        assert!(
            youtube_validate_oauth_client(json!({"web":client}).to_string())
                .unwrap_err()
                .contains("веб-приложения")
        );
        assert!(youtube_validate_oauth_client(json!({"installed":client}).to_string()).is_ok());
        assert!(credentials(&json!({"client_id":"web", "client_secret":"x"})).is_err());
        assert!(credentials(
            &json!({"client_id":"demo.apps.googleusercontent.com", "client_secret":"x"})
        )
        .is_ok());
        let verifier = nonce().unwrap();
        assert_eq!(verifier.len(), 43);
        assert!(verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte)));
        assert_ne!(verifier, nonce().unwrap());
    }

    #[test]
    fn loopback_rejects_wrong_state_then_accepts_valid_code() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let local = listener.local_addr().unwrap();
        let server = thread::spawn(move || receive_code(listener, &local.to_string(), "correct"));
        for (state, expected_status) in [("wrong", "HTTP/1.1 400"), ("correct", "HTTP/1.1 200")] {
            let mut socket = TcpStream::connect(local).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            write!(socket, "GET /callback?code=returned%2Bcode&state={state} HTTP/1.1\r\nHost: {local}\r\n\r\n").unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).unwrap();
            assert!(response.starts_with(expected_status));
            assert!(!response.contains("returned"));
        }
        assert_eq!(server.join().unwrap().unwrap(), "returned+code");
    }
}
