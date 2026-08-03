use super::RadioSourceTrait;
use crate::models::RadioStation;
use async_trait::async_trait;
use serde::Deserialize;

/// Активный источник AMG через volna.top (radio.json + srv fallback)
pub struct VolnaSource {
    client: reqwest::Client,
}

const CATALOG_URL: &str = "https://volna.top/radio.json";
/// v4: скрыт remixfm_beloreck (дублирует remixfm, битые метаданные на volna.top)
const CATALOG_VERSION: u8 = 4;

/// Станции, исключённые из каталога (баги volna.top / дубли потока)
const HIDDEN_STATION_IDS: &[&str] = &["remixfm_beloreck"];

#[derive(Debug, Deserialize)]
struct VolnaCatalogEntry {
    id: String,
    name: String,
    logo: Option<String>,
    /// 1 = в каталоге сайта, 0 = скрыта/отключена
    #[serde(default = "default_visible")]
    v: u8,
    #[serde(default)]
    g: String,
    #[serde(default)]
    ch: String,
    #[serde(default)]
    u: String,
    #[serde(default)]
    name2: String,
}

fn default_visible() -> u8 {
    1
}

impl VolnaSource {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_default();

        Self { client }
    }

    fn logo_url(id: &str, logo_ext: &str) -> String {
        let ext = if logo_ext.is_empty() { "svg" } else { logo_ext };
        format!("https://volna.top/logoradio/{}.{}", id, ext)
    }

    fn hls_url(id: &str) -> String {
        format!("https://hls.volna.top/radio/{}.m3u8", id)
    }

    /// MP3 URL по id (исключения + шаблон)
    fn mp3_url(id: &str) -> String {
        match id {
            "hypefm" => "https://hfm.amgradio.ru/HypeFM".to_string(),
            "remixfm" => "https://rmx.amgradio.ru/RemixFM".to_string(),
            "ruwave" => "https://ruwave.amgradio.ru/ruwave".to_string(),
            "escapefm" => "https://escape.amgradio.ru/Escape".to_string(),
            "rusrock" => "https://rock.amgradio.ru/RusRock".to_string(),
            "jazzfm" => "https://jazz.amgradio.ru/Jazz".to_string(),
            "classicfm" | "classic" => "https://classic.amgradio.ru/Classic".to_string(),
            "popfm" => "https://pop.amgradio.ru/Pop".to_string(),
            _ => format!("https://{}.amgradio.ru/{}", id, id),
        }
    }

    fn map_entry(entry: &VolnaCatalogEntry) -> RadioStation {
        let id = entry.id.as_str();
        let logo_ext = entry.logo.as_deref().unwrap_or("svg");
        let logo = Self::logo_url(id, logo_ext);
        let stream_url = Self::mp3_url(id);
        let stream_hls = Self::hls_url(id);

        let mut station = RadioStation::new_amg(id, &entry.name, &stream_url);
        station.stream_hls = Some(stream_hls);
        station.logo = Some(logo.clone());
        station.artwork_url = Some(logo);
        station.artwork_url_p = Some(format!("https://volna.top/logoradio/{}_p.{}", id, logo_ext));
        station.artwork_url_w = Some(format!("https://volna.top/logoradio/{}_w.{}", id, logo_ext));
        station.meta_key = Some(id.to_string());
        station.station_slug = Some(id.to_string());
        station.meta_server = Some(CATALOG_URL.to_string());

        if !entry.g.is_empty() {
            station.category = Some(entry.g.clone());
        }
        if !entry.ch.is_empty() {
            station.fm_frequency = Some(entry.ch.clone());
        }
        if !entry.name2.is_empty() {
            station.search_aliases = Some(entry.name2.clone());
        }
        if !entry.u.is_empty() {
            station.site_slug = Some(entry.u.clone());
        }
        station.catalog_version = Some(CATALOG_VERSION);

        station
    }

    async fn fetch_tag_json(
        &self,
        id: &str,
    ) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis();
        let url = format!("https://srv.volna.top/radio_tag/{}.json?ts={}", id, ts);
        let response = self.client.get(&url).send().await?;
        if !response.status().is_success() {
            return Err(format!("srv.volna.top HTTP {}", response.status()).into());
        }
        Ok(response.json().await?)
    }

    fn pick_native_stream_url(streams: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
        // Сначала явный mp3, затем любой aac/mp3 ключ (у Вани только "aac 64")
        const PREFERRED: &[&str] = &["mp3", "mp3 128", "mp3 192", "128", "aac", "aac 64", "aac 96"];
        for key in PREFERRED {
            if let Some(url) = streams.get(*key).and_then(|v| v.as_str()) {
                if !url.is_empty() {
                    return Some(url.to_string());
                }
            }
        }
        streams.iter().find_map(|(key, value)| {
            let lower = key.to_lowercase();
            if lower.contains("hls") {
                return None;
            }
            if !(lower.contains("mp3") || lower.contains("aac") || lower.parse::<u32>().is_ok()) {
                return None;
            }
            value.as_str().filter(|u| !u.is_empty()).map(|u| u.to_string())
        })
    }

    fn apply_streams_from_tag(station: &mut RadioStation, json: &serde_json::Value) {
        if let Some(streams) = json.get("stream_url").and_then(|v| v.as_object()) {
            if let Some(native) = Self::pick_native_stream_url(streams) {
                station.stream_url = native;
            }
            if let Some(hls) = streams.get("hls").and_then(|v| v.as_str()) {
                station.stream_hls = Some(hls.to_string());
            }
        }
    }

    fn apply_metadata_from_tag(station: &mut RadioStation, json: &serde_json::Value) {
        Self::apply_streams_from_tag(station, json);

        if let Some(title) = json.get("title").and_then(|t| t.as_str()) {
            station.current_track = Some(title.to_string());
        }
        if let Some(artist) = json.get("artist").and_then(|a| a.as_str()) {
            station.current_artist = Some(artist.to_string());
        }
        if let Some(listeners) = json.get("now_listener").and_then(|l| l.as_u64()) {
            station.listeners = Some(listeners as u32);
        }
        if let Some(artwork) = json.get("artwork_url").and_then(|a| a.as_str()) {
            station.artwork_url = Some(artwork.to_string());
        }
        if let Some(cover) = json.get("cover_url350").or(json.get("cover_url")).and_then(|c| c.as_str())
        {
            station.logo = Some(cover.to_string());
        }
    }
}

impl Default for VolnaSource {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl RadioSourceTrait for VolnaSource {
    async fn fetch_stations(
        &self,
    ) -> Result<Vec<RadioStation>, Box<dyn std::error::Error + Send + Sync>> {
        let response = self.client.get(CATALOG_URL).send().await?;
        if !response.status().is_success() {
            return Err(format!("radio.json HTTP {}", response.status()).into());
        }

        let entries: Vec<VolnaCatalogEntry> = response.json().await?;
        let visible: Vec<&VolnaCatalogEntry> = entries
            .iter()
            .filter(|e| e.v == 1 && !HIDDEN_STATION_IDS.contains(&e.id.as_str()))
            .collect();
        let skipped = entries.len().saturating_sub(visible.len());
        let mut stations: Vec<RadioStation> = visible.iter().map(|e| Self::map_entry(e)).collect();

        stations.sort_by(|a, b| a.name.cmp(&b.name));
        eprintln!(
            "📻 Volna: загружено {} станций (пропущено скрытых v=0: {})",
            stations.len(),
            skipped
        );

        Ok(stations)
    }

    async fn get_stream_url(
        &self,
        station: &RadioStation,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        if !station.stream_url.is_empty() {
            return Ok(station.stream_url.clone());
        }

        let id = station
            .meta_key
            .as_deref()
            .or(station.station_slug.as_deref())
            .ok_or("Нет id станции volna")?;

        if let Ok(json) = self.fetch_tag_json(id).await {
            if let Some(streams) = json.get("stream_url").and_then(|v| v.as_object()) {
                if let Some(native) = Self::pick_native_stream_url(streams) {
                    return Ok(native);
                }
            }
        }

        Ok(Self::mp3_url(id))
    }

    async fn update_metadata(
        &self,
        station: &mut RadioStation,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let id = station
            .meta_key
            .as_deref()
            .or(station.station_slug.as_deref())
            .ok_or("Нет id станции volna")?;

        let json = self.fetch_tag_json(id).await?;
        Self::apply_metadata_from_tag(station, &json);
        Ok(())
    }
}
