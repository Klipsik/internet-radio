mod amg_legacy;
mod ru101;
mod volna;

#[allow(dead_code)]
pub use amg_legacy::AmgLegacySource;
pub use ru101::Ru101Source;
pub use volna::VolnaSource;

use crate::models::RadioStation;
use async_trait::async_trait;

/// Использовать volna.top вместо legacy WordPress API для AMG
pub const AMG_USE_VOLNA: bool = true;

/// Trait для источников радиостанций
#[async_trait]
pub trait RadioSourceTrait: Send + Sync {
    /// Получить список всех станций
    async fn fetch_stations(
        &self,
    ) -> Result<Vec<RadioStation>, Box<dyn std::error::Error + Send + Sync>>;

    /// Получить URL потока для станции (с обновлением токена если нужно)
    async fn get_stream_url(
        &self,
        station: &RadioStation,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>>;

    /// Обновить метаданные станции (текущий трек и т.д.)
    async fn update_metadata(
        &self,
        station: &mut RadioStation,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;
}
