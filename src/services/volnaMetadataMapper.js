/**

 * Маппинг данных volna.top WebSocket / srv API в формат приложения

 */



import {

  applyLegacyStreamFields,

  parseVolnaStreams

} from './volnaStreamParser.js';



export function parseDurationToMs(value) {

  if (!value || typeof value !== 'string') return null;

  const parts = value.split(':').map(Number);

  if (parts.some(Number.isNaN)) return null;

  if (parts.length === 3) {

    const [h, m, s] = parts;

    return ((h * 3600) + (m * 60) + s) * 1000;

  }

  if (parts.length === 2) {

    const [m, s] = parts;

    return ((m * 60) + s) * 1000;

  }

  return null;

}



export function parseMskDateTimeToMs(value) {

  if (!value || typeof value !== 'string') return null;

  const iso = value.replace(' ', 'T');

  const withOffset = `${iso}+03:00`;

  const parsed = Date.parse(withOffset);

  if (Number.isNaN(parsed)) return null;

  return parsed;

}



export function isAmgStation(station) {

  if (!station) return false;

  return station.source === 'amg'

    || station.id?.startsWith('amg_')

    || !!station.meta_key

    || !!station.station_slug;

}



export function getAmgStationKey(station) {

  if (!station) return null;

  if (station.meta_key) return station.meta_key;

  if (station.station_slug) return station.station_slug;

  if (station.id?.startsWith('amg_')) return station.id.slice(4);

  return null;

}



/**

 * Обновить потоки станции из WS/API data (m_str, a_str, stream_url)

 */

export function applyVolnaStreamsToStation(station, data) {

  if (!station || !data) return station;



  const { streamOptions } = parseVolnaStreams(data);
  station.streamOptions = streamOptions;
  applyLegacyStreamFields(station, streamOptions, null);



  return station;

}



/**

 * Преобразовать data из play_station / meta_update в формат fetchAmgTrackMetadata

 */

export function mapVolnaWsDataToMetadata(data, station) {

  if (!data) return null;



  const stationKey = getAmgStationKey(station) || data.id;

  const listeners = data.now_listener ?? data.now_listeners ?? data.listeners ?? null;

  const stopAtMs = parseMskDateTimeToMs(data.stop_now);



  const playlistNextKey = stationKey ? `${stationKey}_pls_dalee` : null;

  const playlistNext = playlistNextKey ? data[playlistNextKey] : null;



  let nextTitle = '';

  let nextArtist = '';

  if (playlistNext && typeof playlistNext === 'object') {

    nextTitle = playlistNext.title || '';

    nextArtist = playlistNext.artist || '';

  }



  return {

    title: data.title || 'Неизвестная композиция',

    artist: data.artist || 'Неизвестный исполнитель',

    cover: data.cover_url350 || data.cover_url || data.artwork_url || station?.logo,

    artworkUrl: data.artwork_url || '',

    videoNow: data.video_now || '',

    videoUrl: data.video_now_url || '',

    listeners,

    durationMs: parseDurationToMs(data.duration_now),

    startAtMs: parseMskDateTimeToMs(data.start_now),

    stopAtMs,

    nextTitle,

    nextArtist,

    previousTitle: data.pre_title || '',

    previousArtist: data.pre_artist || '',

    song: data.song || ''

  };

}

