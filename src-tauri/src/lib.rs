mod media_proxy;
mod models;
mod services;
mod sources;

use models::{RadioSource, RadioStation};
use serde::{Deserialize, Serialize};
use services::StationService;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::RwLock;

#[cfg(any(target_os = "android", target_os = "ios"))]
use std::sync::OnceLock;

/// Путь к settings.json на mobile (резолвится в setup через Path API).
#[cfg(any(target_os = "android", target_os = "ios"))]
static MOBILE_SETTINGS_PATH: OnceLock<PathBuf> = OnceLock::new();

fn default_true() -> bool {
    true
}

fn default_ui_layout() -> String {
    "vertical".to_string()
}

fn default_eq_bands() -> Vec<f32> {
    vec![0.0, 0.0, 0.0, 0.0, 0.0]
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StationStreamPref {
    format_id: String,
    #[serde(default)]
    region_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AppSettings {
    volume: u8,
    last_station_id: Option<String>,
    last_station_stream_url: Option<String>,
    last_station_slug: Option<String>,
    last_station_name: Option<String>,
    last_track_title: Option<String>,
    last_track_artist: Option<String>,
    last_track_cover: Option<String>,
    last_track_video_url: Option<String>,
    streaming_mode: String,
    #[serde(default)]
    stream_preferences: HashMap<String, StationStreamPref>,
    window_width: Option<f64>,
    window_height: Option<f64>,
    #[serde(default)]
    window_width_vertical: Option<f64>,
    #[serde(default)]
    window_height_vertical: Option<f64>,
    #[serde(default)]
    window_width_horizontal: Option<f64>,
    #[serde(default)]
    window_height_horizontal: Option<f64>,
    #[serde(default = "default_ui_layout")]
    ui_layout: String,
    #[serde(default = "default_true")]
    show_notifications: bool,
    #[serde(default = "default_true")]
    show_station_notifications: bool,
    /// Не напоминать об обновлении до этого unix timestamp (мс)
    #[serde(default)]
    update_snooze_until: Option<i64>,
    #[serde(default)]
    eq_enabled: bool,
    #[serde(default)]
    eq_preset: Option<String>,
    #[serde(default = "default_eq_bands")]
    eq_bands: Vec<f32>,
    /// Избранные станции (полная информация для разных источников)
    favorite_stations: Vec<RadioStation>,
    /// Кэш станций по источникам (ключ: "amg" или "ru101")
    cached_stations: HashMap<String, Vec<RadioStation>>,
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            volume: 50,
            last_station_id: None,
            last_station_stream_url: None,
            last_station_slug: None,
            last_station_name: None,
            last_track_title: None,
            last_track_artist: None,
            last_track_cover: None,
            last_track_video_url: None,
            streaming_mode: "mp3".to_string(),
            stream_preferences: HashMap::new(),
            window_width: None,
            window_height: None,
            window_width_vertical: None,
            window_height_vertical: None,
            window_width_horizontal: None,
            window_height_horizontal: None,
            ui_layout: default_ui_layout(),
            show_notifications: true,
            show_station_notifications: true,
            update_snooze_until: None,
            eq_enabled: false,
            eq_preset: Some("flat".to_string()),
            eq_bands: default_eq_bands(),
            favorite_stations: Vec::new(),
            cached_stations: HashMap::new(),
        }
    }
}

impl AppSettings {
    fn load() -> Self {
        if let Some(path) = get_settings_path() {
            if let Ok(content) = fs::read_to_string(&path) {
                if let Ok(settings) = serde_json::from_str::<AppSettings>(&content) {
                    return settings;
                }
            }
        }
        AppSettings::default()
    }

    fn save(&self) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(path) = get_settings_path() {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let content = serde_json::to_string_pretty(self)?;
            fs::write(&path, content)?;
        }
        Ok(())
    }

    fn get_cached_stations(&self, source: &str) -> Option<&Vec<RadioStation>> {
        self.cached_stations.get(source)
    }

    fn set_cached_stations(&mut self, source: String, stations: Vec<RadioStation>) {
        self.cached_stations.insert(source, stations);
    }

    fn add_favorite_station(&mut self, station: RadioStation) {
        if !self.favorite_stations.iter().any(|s| s.id == station.id) {
            self.favorite_stations.push(station);
        }
    }

    fn remove_favorite_station(&mut self, station_id: &str) {
        self.favorite_stations.retain(|s| s.id != station_id);
    }

    fn is_favorite(&self, station_id: &str) -> bool {
        self.favorite_stations.iter().any(|s| s.id == station_id)
    }
}

fn get_settings_path() -> Option<PathBuf> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        return MOBILE_SETTINGS_PATH.get().cloned();
    }

    #[cfg(target_os = "windows")]
    {
        return std::env::var("APPDATA")
            .ok()
            .map(|p| PathBuf::from(p).join("radio-app").join("settings.json"));
    }

    #[cfg(target_os = "linux")]
    {
        return std::env::var("HOME").ok().map(|p| {
            PathBuf::from(p)
                .join(".config")
                .join("radio-app")
                .join("settings.json")
        });
    }

    #[cfg(target_os = "macos")]
    {
        return std::env::var("HOME").ok().map(|p| {
            PathBuf::from(p)
                .join("Library")
                .join("Application Support")
                .join("radio-app")
                .join("settings.json")
        });
    }

    #[cfg(not(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "macos",
        target_os = "android",
        target_os = "ios"
    )))]
    {
        None
    }
}

/// Инициализировать путь настроек на mobile через Tauri Path API и перезагрузить settings.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn init_mobile_settings_path(app: &tauri::AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Не удалось получить app_config_dir: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать config dir: {}", e))?;
    let path = dir.join("settings.json");
    let _ = MOBILE_SETTINGS_PATH.set(path);
    Ok(())
}

struct AppState {
    station_service: Arc<StationService>,
    settings: Arc<RwLock<AppSettings>>,
    /// База локального streaming proxy для EQ (http://127.0.0.1:PORT)
    media_proxy_base: Arc<RwLock<Option<String>>>,
    #[cfg(desktop)]
    tray_icon: Arc<tokio::sync::Mutex<Option<tauri::tray::TrayIcon<tauri::Wry>>>>,
}

// ==================== КОМАНДЫ ====================

/// Получить станции из указанного источника
#[tauri::command]
async fn fetch_stations(
    source: String,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<RadioStation>, String> {
    let radio_source = match source.as_str() {
        "amg" => RadioSource::Amg,
        "ru101" => RadioSource::Ru101,
        _ => return Err(format!("Неизвестный источник: {}", source)),
    };

    match state.station_service.fetch_stations(radio_source).await {
        Ok(stations) => {
            let mut settings = state.settings.write().await;
            settings.set_cached_stations(source.clone(), stations.clone());
            let _ = settings.save();
            Ok(stations)
        }
        Err(e) => Err(format!("Ошибка загрузки станций: {}", e)),
    }
}

/// Получить кэшированные станции
#[tauri::command]
async fn get_cached_stations(
    source: String,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<RadioStation>, String> {
    let settings = state.settings.read().await;
    match settings.get_cached_stations(&source) {
        Some(stations) => Ok(stations.clone()),
        None => Ok(Vec::new()),
    }
}

/// Получить платформу (android, ios, linux, windows, macos)
#[tauri::command]
fn get_platform() -> String {
    std::env::consts::OS.to_string()
}

/// Базовый URL локального media proxy для native потоков при EQ
#[tauri::command]
async fn get_media_proxy_base(
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let base = state.media_proxy_base.read().await;
    base.clone()
        .ok_or_else(|| "Media proxy ещё не запущен".to_string())
}

/// Проксировать видео (скачать полностью и вернуть как base64)
#[tauri::command]
async fn proxy_video(video_url: String) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Ошибка создания клиента: {}", e))?;

    let response = client
        .get(&video_url)
        .send()
        .await
        .map_err(|e| format!("Ошибка загрузки видео: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("Сервер вернул ошибку: {}", response.status()));
    }

    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("video/mp4")
        .to_string();

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Ошибка чтения данных: {}", e))?;

    use base64::Engine;
    let base64_data = base64::engine::general_purpose::STANDARD.encode(&bytes);

    Ok(format!("data:{};base64,{}", content_type, base64_data))
}

#[derive(serde::Serialize)]
struct ProxiedMediaResponse {
    status: u16,
    content_type: String,
    body_base64: String,
}

fn media_proxy_headers(url: &str) -> Vec<(String, String)> {
    let mut headers = vec![(
        "User-Agent".to_string(),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            .to_string(),
    )];

    let is_volna = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .map(|h| h == "hls.volna.top" || h.ends_with(".volna.top") || h == "volna.top")
        .unwrap_or(false);

    if is_volna {
        // Без Origin=volna.top CDN отдаёт 403 на /radio_aac/
        headers.push(("Origin".to_string(), "https://volna.top".to_string()));
        headers.push(("Referer".to_string(), "https://volna.top/".to_string()));
    }

    headers
}

/// Проксировать HLS playlist/сегмент (и любой media URL) через Rust.
/// Для volna.top подставляет Origin/Referer сайта, чтобы обойти 403 в webview.
#[tauri::command]
async fn proxy_media_fetch(url: String) -> Result<ProxiedMediaResponse, String> {
    if url.is_empty() {
        return Err("Пустой URL".to_string());
    }
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Разрешены только http(s) URL".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| format!("Ошибка создания клиента: {}", e))?;

    let mut request = client.get(&url);
    for (name, value) in media_proxy_headers(&url) {
        request = request.header(&name, &value);
    }

    let response = request
        .send()
        .await
        .map_err(|e| format!("Ошибка загрузки media: {}", e))?;

    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Ошибка чтения media: {}", e))?;

    use base64::Engine;
    let body_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);

    Ok(ProxiedMediaResponse {
        status,
        content_type,
        body_base64,
    })
}

/// Получить URL потока для станции (обновляет токен для 101.ru)
#[tauri::command]
async fn get_stream_url(
    station: RadioStation,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    state
        .station_service
        .get_stream_url(&station)
        .await
        .map_err(|e| format!("Ошибка получения потока: {}", e))
}

/// Обновить метаданные станции
#[tauri::command]
async fn update_station_metadata(
    mut station: RadioStation,
    state: tauri::State<'_, AppState>,
) -> Result<RadioStation, String> {
    state
        .station_service
        .update_metadata(&mut station)
        .await
        .map_err(|e| format!("Ошибка обновления метаданных: {}", e))?;
    Ok(station)
}

/// Получить избранные станции
#[tauri::command]
async fn get_favorites(state: tauri::State<'_, AppState>) -> Result<Vec<RadioStation>, String> {
    let settings = state.settings.read().await;
    Ok(settings.favorite_stations.clone())
}

/// Добавить/удалить станцию из избранного
#[tauri::command]
async fn toggle_favorite(
    station: RadioStation,
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    let mut settings = state.settings.write().await;
    let is_favorite = settings.is_favorite(&station.id);

    if is_favorite {
        settings.remove_favorite_station(&station.id);
    } else {
        settings.add_favorite_station(station.clone());
    }

    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;

    Ok(!is_favorite)
}

/// Проверить, в избранном ли станция
#[tauri::command]
async fn is_favorite(
    station_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    let settings = state.settings.read().await;
    Ok(settings.is_favorite(&station_id))
}

/// Получить настройки
#[tauri::command]
async fn get_settings(state: tauri::State<'_, AppState>) -> Result<AppSettings, String> {
    let settings = state.settings.read().await;
    Ok(settings.clone())
}

/// Сохранить настройки
#[tauri::command]
async fn save_settings(
    new_settings: AppSettings,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    *settings = new_settings;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Установить громкость
#[tauri::command]
async fn set_volume(volume: u8, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.volume = volume;
    let _ = settings.save();
    Ok(())
}

/// Установить режим стриминга
#[tauri::command]
async fn set_streaming_mode(mode: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    if mode != "mp3" && mode != "hls" {
        return Err("Неверный режим стриминга. Используйте 'mp3' или 'hls'".to_string());
    }
    let mut settings = state.settings.write().await;
    settings.streaming_mode = mode;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Получить предпочтения потоков по станциям
#[tauri::command]
async fn get_stream_preferences(
    state: tauri::State<'_, AppState>,
) -> Result<HashMap<String, StationStreamPref>, String> {
    let settings = state.settings.read().await;
    Ok(settings.stream_preferences.clone())
}

/// Сохранить предпочтение потока для станции
#[tauri::command]
async fn set_stream_preference(
    station_id: String,
    format_id: String,
    region_id: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    if format_id.trim().is_empty() {
        return Err("format_id не может быть пустым".to_string());
    }
    let mut settings = state.settings.write().await;
    settings.stream_preferences.insert(
        station_id,
        StationStreamPref {
            format_id,
            region_id,
        },
    );
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Сохранить размер окна (с учётом текущего layout)
#[tauri::command]
async fn save_window_size(
    width: f64,
    height: f64,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.window_width = Some(width);
    settings.window_height = Some(height);
    if settings.ui_layout == "horizontal" {
        settings.window_width_horizontal = Some(width);
        settings.window_height_horizontal = Some(height);
    } else {
        settings.window_width_vertical = Some(width);
        settings.window_height_vertical = Some(height);
    }
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Установить режим UI: vertical | horizontal
#[tauri::command]
async fn set_ui_layout(layout: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    if layout != "vertical" && layout != "horizontal" {
        return Err("layout должен быть vertical или horizontal".to_string());
    }
    let mut settings = state.settings.write().await;
    settings.ui_layout = layout;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Сохранить настройки эквалайзера
#[tauri::command]
async fn set_eq_settings(
    enabled: bool,
    preset: Option<String>,
    bands: Vec<f32>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.eq_enabled = enabled;
    settings.eq_preset = preset;
    settings.eq_bands = if bands.len() == 5 {
        bands
    } else {
        default_eq_bands()
    };
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Сохранить последнюю станцию
#[tauri::command]
async fn set_last_station(
    station_id: String,
    station_stream_url: Option<String>,
    station_slug: Option<String>,
    station_name: Option<String>,
    track_title: Option<String>,
    track_artist: Option<String>,
    track_cover: Option<String>,
    track_video_url: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.last_station_id = Some(station_id);
    settings.last_station_stream_url = station_stream_url;
    settings.last_station_slug = station_slug;
    settings.last_station_name = station_name;
    settings.last_track_title = track_title;
    settings.last_track_artist = track_artist;
    settings.last_track_cover = track_cover;
    settings.last_track_video_url = track_video_url;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

// ==================== КОМАНДЫ СОВМЕСТИМОСТИ (для старого фронтенда) ====================

/// Парсинг AMG станций (совместимость)
#[tauri::command]
async fn parse_amg_stations(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<RadioStation>, String> {
    fetch_stations("amg".to_string(), state).await
}

/// Парсинг 101.ru станций (совместимость)
#[tauri::command]
async fn parse_ru101_stations(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<RadioStation>, String> {
    fetch_stations("ru101".to_string(), state).await
}

/// Получить станции (совместимость)
#[tauri::command]
async fn get_stations(state: tauri::State<'_, AppState>) -> Result<Vec<RadioStation>, String> {
    let settings = state.settings.read().await;
    let mut all_stations = Vec::new();
    for stations in settings.cached_stations.values() {
        all_stations.extend(stations.clone());
    }
    Ok(all_stations)
}

/// Обновить станции (совместимость)
#[tauri::command]
async fn refresh_stations(state: tauri::State<'_, AppState>) -> Result<Vec<RadioStation>, String> {
    let _ = fetch_stations("amg".to_string(), state.clone()).await;
    get_stations(state).await
}

/// Получить текущий трек (совместимость)
#[tauri::command]
async fn get_current_track(
    station_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    if let Some(station) = state.station_service.find_station_by_id(&station_id).await {
        return Ok(station.current_track);
    }
    Ok(None)
}

/// Переключить избранное по ID (совместимость со старым API)
#[tauri::command]
async fn toggle_favorite_station(
    station_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    let mut settings = state.settings.write().await;
    let is_favorite = settings.is_favorite(&station_id);

    if is_favorite {
        settings.remove_favorite_station(&station_id);
    } else {
        let station = settings
            .cached_stations
            .values()
            .flatten()
            .find(|s| s.id == station_id)
            .cloned();

        if let Some(station) = station {
            settings.add_favorite_station(station);
        } else {
            return Err(format!("Станция {} не найдена в кэше", station_id));
        }
    }

    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;

    Ok(!is_favorite)
}

/// Показать уведомление о новой песне или станции
#[tauri::command]
async fn show_track_notification(
    title: String,
    body: String,
    image_url: Option<String>,
    station_name: Option<String>,
    label: Option<String>,
    is_station_notification: Option<bool>,
    force_show: Option<bool>,
    kind: Option<String>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let settings = state.settings.read().await;

    let force = force_show.unwrap_or(false);
    let is_station = is_station_notification.unwrap_or(false);
    if !force {
        if is_station {
            if !settings.show_station_notifications {
                return Ok(());
            }
        } else if !settings.show_notifications {
            return Ok(());
        }
    }

    #[cfg(not(desktop))]
    let _ = (&title, &body, &image_url, &station_name, &label, &kind, &app);

    #[cfg(desktop)]
    {
        let tray_icon_state = state.tray_icon.clone();
        let title_clone = title.clone();
        let body_clone = body.clone();

        {
            let tray_guard = tray_icon_state.lock().await;
            if let Some(ref tray) = *tray_guard {
                let tooltip_text = format!("🔔 {} - {}", title_clone, body_clone);
                let _ = tray.set_tooltip(Some(&tooltip_text));
            }
        }

        let tray_icon_state_reset = state.tray_icon.clone();
        tokio::spawn(async move {
            tokio::time::sleep(tokio::time::Duration::from_secs(5)).await;
            let tray_guard = tray_icon_state_reset.lock().await;
            if let Some(ref tray) = *tray_guard {
                let _ = tray.set_tooltip(Some("Интернет радио"));
            }
        });
    }

    #[cfg(desktop)]
    {
        use tauri::WebviewUrl;
        use tauri::WebviewWindowBuilder;

        if let Some(old_window) = app.get_webview_window("notification") {
            let _ = old_window.close();
        }

        let cover = image_url.unwrap_or_default();
        let station = station_name.unwrap_or_default();
        let lbl = label.unwrap_or_else(|| "Сейчас играет".to_string());
        let kind_val = kind.unwrap_or_default();

        let url = format!(
            "notification.html?title={}&artist={}&cover={}&station={}&label={}&kind={}",
            urlencoding::encode(&title),
            urlencoding::encode(&body),
            urlencoding::encode(&cover),
            urlencoding::encode(&station),
            urlencoding::encode(&lbl),
            urlencoding::encode(&kind_val)
        );

        let window_size: i32 = 200;

        if let Ok(notification_window) =
            WebviewWindowBuilder::new(&app, "notification", WebviewUrl::App(url.into()))
                .title("")
                .inner_size(window_size as f64, window_size as f64)
                .decorations(false)
                .transparent(true)
                .always_on_top(true)
                .resizable(false)
                .skip_taskbar(true)
                .focused(false)
                .visible(false)
                .shadow(false)
                .build()
        {
            if let Ok(monitor) = notification_window.primary_monitor() {
                if let Some(monitor) = monitor {
                    let screen_size = monitor.size();
                    let scale_factor = monitor.scale_factor();
                    let screen_width = (screen_size.width as f64 / scale_factor) as i32;
                    let screen_height = (screen_size.height as f64 / scale_factor) as i32;
                    let x = screen_width - window_size - 20;
                    let y = screen_height - window_size - 60;
                    let _ = notification_window.set_position(tauri::LogicalPosition::new(x, y));
                }
            }

            let _ = notification_window.show();

            let window_clone = notification_window.clone();
            tokio::spawn(async move {
                tokio::time::sleep(tokio::time::Duration::from_millis(5500)).await;
                let _ = window_clone.close();
            });
        }
    }

    Ok(())
}

/// Установить настройку показа уведомлений о песне
#[tauri::command]
async fn set_show_notifications(
    show: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.show_notifications = show;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Установить настройку показа уведомлений о станции
#[tauri::command]
async fn set_show_station_notifications(
    show: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.show_station_notifications = show;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Отложить напоминание об обновлении до unix timestamp (мс). None - сбросить.
#[tauri::command]
async fn set_update_snooze_until(
    snooze_until: Option<i64>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut settings = state.settings.write().await;
    settings.update_snooze_until = snooze_until;
    settings
        .save()
        .map_err(|e| format!("Ошибка сохранения: {}", e))?;
    Ok(())
}

/// Показать toast об обновлении (стиль как у уведомлений о треках)
#[tauri::command]
async fn show_update_notification(version: String, app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::WebviewUrl;
        use tauri::WebviewWindowBuilder;

        if let Some(old_window) = app.get_webview_window("update-notification") {
            let _ = old_window.close();
        }

        let url = format!(
            "update-notification.html?version={}&cover={}",
            urlencoding::encode(&version),
            urlencoding::encode("logo.png")
        );

        let window_width = 280.0;
        let window_height = 260.0;

        if let Ok(notification_window) =
            WebviewWindowBuilder::new(&app, "update-notification", WebviewUrl::App(url.into()))
                .title("")
                .inner_size(window_width, window_height)
                .decorations(false)
                .transparent(true)
                .always_on_top(true)
                .resizable(false)
                .skip_taskbar(true)
                .focused(false)
                .visible(false)
                .shadow(false)
                .build()
        {
            if let Ok(monitor) = notification_window.primary_monitor() {
                if let Some(monitor) = monitor {
                    let screen_size = monitor.size();
                    let scale_factor = monitor.scale_factor();
                    let screen_width = (screen_size.width as f64 / scale_factor) as i32;
                    let screen_height = (screen_size.height as f64 / scale_factor) as i32;
                    let x = screen_width - (window_width as i32) - 20;
                    let y = screen_height - (window_height as i32) - 60;
                    let _ = notification_window.set_position(tauri::LogicalPosition::new(x, y));
                }
            }

            let _ = notification_window.show();
        }
    }

    #[cfg(not(desktop))]
    {
        let _ = version;
        let _ = app;
    }

    Ok(())
}

/// Открыть URL во внешнем браузере
#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Разрешены только http(s) URL".to_string());
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Не удалось открыть URL: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("Не удалось открыть URL: {}", e))?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn()
            .map_err(|e| format!("Не удалось открыть URL: {}", e))?;
    }

    Ok(())
}

// ==================== RUN ====================

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let settings = AppSettings::load();

    let app_state = AppState {
        station_service: Arc::new(StationService::new()),
        settings: Arc::new(RwLock::new(settings)),
        media_proxy_base: Arc::new(RwLock::new(None)),
        #[cfg(desktop)]
        tray_icon: Arc::new(tokio::sync::Mutex::new(None)),
    };

    let station_service = app_state.station_service.clone();
    let settings_clone = app_state.settings.clone();
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let station_service_for_setup = app_state.station_service.clone();
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let settings_for_setup = app_state.settings.clone();

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let settings = settings_clone.read().await;
            for (source_str, stations) in &settings.cached_stations {
                let source = match source_str.as_str() {
                    "amg" => RadioSource::Amg,
                    "ru101" => RadioSource::Ru101,
                    _ => continue,
                };
                station_service.load_cache(source, stations.clone()).await;
            }
        });

    #[cfg(desktop)]
    let tray_icon_state_for_setup = app_state.tray_icon.clone();
    let media_proxy_base_for_setup = app_state.media_proxy_base.clone();

    let builder = {
        let b = tauri::Builder::default().plugin(tauri_plugin_native_audio::init());
        #[cfg(desktop)]
        let b = b
            .plugin(tauri_plugin_process::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
        b
    };
    builder
        .manage(app_state)
        .setup(move |app| {
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                init_mobile_settings_path(app.handle())?;
                let loaded = AppSettings::load();
                tauri::async_runtime::block_on(async {
                    for (source_str, stations) in &loaded.cached_stations {
                        let source = match source_str.as_str() {
                            "amg" => RadioSource::Amg,
                            "ru101" => RadioSource::Ru101,
                            _ => continue,
                        };
                        station_service_for_setup
                            .load_cache(source, stations.clone())
                            .await;
                    }
                    *settings_for_setup.write().await = loaded;
                });
            }

            let window = app.get_webview_window("main").unwrap();
            let settings = AppSettings::load();

            #[cfg(desktop)]
            if let (Some(width), Some(height)) = (settings.window_width, settings.window_height) {
                let _ = window.set_size(tauri::LogicalSize::new(width, height));
            }

            #[cfg(not(desktop))]
            let _ = (&window, &settings);

            #[cfg(desktop)]
            let app_handle = app.app_handle();
            let proxy_state = media_proxy_base_for_setup.clone();
            tauri::async_runtime::spawn(async move {
                match media_proxy::start_media_proxy().await {
                    Ok(base) => {
                        *proxy_state.write().await = Some(base);
                    }
                    Err(e) => {
                        eprintln!("Не удалось запустить media EQ proxy: {}", e);
                    }
                }
            });

            #[cfg(desktop)]
            let tray_icon_for_tray = tray_icon_state_for_setup.clone();

            #[cfg(desktop)]
            {
                use tauri::menu::{MenuBuilder, MenuItemBuilder};
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

                if app.tray_by_id("main-tray").is_none() {
                    let app_handle_clone = app_handle.clone();

                    let show_item = MenuItemBuilder::with_id("show", "Показать")
                        .build(app)
                        .unwrap();
                    let about_item = MenuItemBuilder::with_id("about", "О программе")
                        .build(app)
                        .unwrap();
                    let quit_item = MenuItemBuilder::with_id("quit", "Выход")
                        .build(app)
                        .unwrap();

                    let menu = MenuBuilder::new(app)
                        .item(&show_item)
                        .item(&about_item)
                        .separator()
                        .item(&quit_item)
                        .build()
                        .unwrap();

                    let tray = TrayIconBuilder::with_id("main-tray")
                        .icon(app.default_window_icon().unwrap().clone())
                        .tooltip("Интернет радио")
                        .menu(&menu)
                        .on_menu_event(move |app, event| match event.id().as_ref() {
                            "show" => {
                                if let Some(window) = app.get_webview_window("main") {
                                    let _ = window.show();
                                    let _ = window.set_focus();
                                }
                            }
                            "about" => {
                                if let Some(window) = app.get_webview_window("main") {
                                    let _ = window.show();
                                    let _ = window.set_focus();
                                    let _ = window.eval("window.showAboutModal()");
                                }
                            }
                            "quit" => app.exit(0),
                            _ => {}
                        })
                        .on_tray_icon_event(move |_tray, event| {
                            if let TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            } = event
                            {
                                if let Some(window) = app_handle_clone.get_webview_window("main") {
                                    if window.is_visible().unwrap_or(false) {
                                        let _ = window.hide();
                                    } else {
                                        let _ = window.show();
                                        let _ = window.set_focus();
                                    }
                                }
                            }
                        })
                        .build(app)
                        .unwrap();

                    let mut tray_guard = tray_icon_for_tray.try_lock().unwrap();
                    *tray_guard = Some(tray);
                }
            }

            #[cfg(desktop)]
            {
                let app_handle_for_close = app_handle.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        if let Some(window) = app_handle_for_close.get_webview_window("main") {
                            let _ = window.hide();
                        }
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fetch_stations,
            get_cached_stations,
            get_stream_url,
            get_platform,
            get_media_proxy_base,
            proxy_video,
            proxy_media_fetch,
            update_station_metadata,
            get_favorites,
            toggle_favorite,
            is_favorite,
            get_settings,
            save_settings,
            set_volume,
            set_streaming_mode,
            get_stream_preferences,
            set_stream_preference,
            save_window_size,
            set_ui_layout,
            set_eq_settings,
            set_last_station,
            show_track_notification,
            show_update_notification,
            set_show_notifications,
            set_show_station_notifications,
            set_update_snooze_until,
            open_external_url,
            parse_amg_stations,
            parse_ru101_stations,
            get_stations,
            refresh_stations,
            get_current_track,
            toggle_favorite_station,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
