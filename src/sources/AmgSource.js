import { invoke } from '@tauri-apps/api/core';
import { RadioSource } from './RadioSource.js';
import { fetchAmgTrackMetadata } from '../services/amgService.js';

/**
 * @deprecated legacy AMG WordPress API. Каталог и метаданные через volna.top (parse_amg_stations + WebSocket).
 * Источник AMG Radio (volna.top)
 */
export class AmgSource extends RadioSource {
  constructor() {
    super({
      id: 'amg',
      name: 'AMG Radio',
      apiUrl: 'https://ru.volna.top/wp-json/wp/v2/station',
      displayConfig: {
        logoSize: 60,
        showTrack: true,
        showBitrate: false
      }
    });
  }

  async parseStations() {
    return await invoke('parse_amg_stations');
  }

  async getStreamUrl(station) {
    return station.stream_url || station.streamUrl || '';
  }

  async getTrackMetadata(station) {
    const slug = station.meta_key || station.station_slug;
    if (!slug) return null;
    return await fetchAmgTrackMetadata(station, 'l');
  }

  ownsStation(station) {
    return station.source === 'amg'
      || station.id?.startsWith('amg_')
      || !!station.meta_key
      || !!station.station_slug;
  }
}

export default AmgSource;
