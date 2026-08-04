import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { fetchAmgTrackMetadata } from './services/amgService.js';
import { volnaWS } from './services/volnaWebSocketService.js';
import {
  applyVolnaStreamsToStation,
  getAmgStationKey,
  isAmgStation,
  mapVolnaWsDataToMetadata
} from './services/volnaMetadataMapper.js';
import {
  applyLegacyStreamFields,
  resolveActiveStream
} from './services/volnaStreamParser.js';
import {
  destroyHlsPlayer,
  initPlaybackBackend,
  pauseStreamPlayback,
  playStream,
  resumeStreamPlayback
} from './services/streamPlayback.js';
import { getStreamNowMs } from './services/streamClock.js';
import {
  cancelPendingTrackDisplay,
  scheduleTrackDisplaySync
} from './services/trackDisplaySync.js';
import {
  installAvailableUpdate,
  startUpdateChecker
} from './services/updateService.js';
import {
  applyLayoutClass,
  bindAndroidOrientationLayout,
  persistCurrentLayoutSize,
  restoreLayoutFromSettings,
  shouldIgnoreResizeSave,
  toggleLayout
} from './services/layoutService.js';
import { isAndroid, isDesktop as isDesktopPlatform } from './utils/platform.js';
import {
  bindPlaybackAudio,
  clearPlaybackAudio,
  ensureEqAttached,
  initEqPanelHandlers,
  loadEqFromSettings,
  setEqOutputVolume,
  setEqPlaybackRestartHandler
} from './services/equalizerService.js';
import { getMediaProxyBase } from './services/mediaProxyUrl.js';
import {
  bindPlaybackMedia,
  bumpPlaybackGeneration,
  clearPlaybackMediaBinding,
  getPlaybackStatus,
  setPlaybackStatus
} from './services/playbackStatus.js';
import {
  armStreamWatchdog,
  disarmStreamWatchdog,
  handleStreamFailure,
  patchStreamWatchdog
} from './services/streamWatchdog.js';

/** @type {'volna' | 'legacy'} */
const AMG_BACKEND = 'volna';

let currentStation = null;
let audio = null;
let hlsPlayer = null; // Экземпляр HLS.js плеера для HLS потоков
let lastNotifiedTrack = null; // Последний трек, о котором было отправлено уведомление
let stationChangedAt = 0; // Время последней смены станции (для блокировки уведомлений о песне)
// Источники радиостанций
class RadioSource {
  constructor(name, apiUrl, displayConfig = {}) {
    this.name = name;
    this.apiUrl = apiUrl;
    this.displayConfig = {
      logoSize: 60,
      showTrack: true,
      showBitrate: false,
      customStyling: false,
      ...displayConfig
    };
  }

  async parseStations() {
    throw new Error('Метод parseStations должен быть реализован в подклассе');
  }

  getDisplayTemplate(station, realIndex, isActive, isFavorite) {
    const logoUrl = station.logo || 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2260%22 height=%2260%22%3E%3Crect fill=%22%23ccc%22 width=%2260%22 height=%2260%22/%3E%3Ctext x=%2230%22 y=%2230%22 text-anchor=%22middle%22 dy=%22.3em%22 fill=%22%23999%22%3E🎵%3C/text%3E%3C/svg%3E';
    const trackText = station.current_track || 'Прямой эфир';
    const favoriteClass = isFavorite ? 'favorited' : '';

    return `
    <div class="station-item ${isActive}"
         data-station-id="${station.id}"
         data-index="${realIndex}"
         onclick="if(!event.target.closest('.favorite-button')) playStation(${realIndex})"
         onmousedown="handleDragStart(event, '${station.id}')">
      <button class="favorite-button ${favoriteClass}"
              onclick="event.stopPropagation(); toggleFavorite('${station.id}')"
              title="${isFavorite ? 'Удалить из избранного' : 'Добавить в избранное'}">
        ${isFavorite ? '❤️' : '🤍'}
      </button>
      <img src="${logoUrl}" alt="${station.name}" class="station-logo" onerror="this.src='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2260%22 height=%2260%22%3E%3Crect fill=%22%23ccc%22 width=%2260%22 height=%2260%22/%3E%3Ctext x=%2230%22 y=%2230%22 text-anchor=%22middle%22 dy=%22.3em%22 fill=%22%23999%22%3E🎵%3C/text%3E%3C/svg%3E'">
      <div class="station-info">
        <div class="station-name">${station.name}</div>
        <div class="station-track">${trackText}</div>
      </div>
    </div>
    `;
  }
}

// AMG Radio источник
class AMGSource extends RadioSource {
  constructor() {
    super('AMG Radio', 'https://ru.volna.top/wp-json/wp/v2/station?per_page=100', {
      logoSize: 60,
      showTrack: true,
      showBitrate: false
    });
  }

  async parseStations() {
    try {
      return await invoke('parse_amg_stations');
    } catch (error) {
      console.error('❌ Ошибка парсинга AMG:', error);
      throw error;
    }
  }
}

// 101.ru источник
class Ru101Source extends RadioSource {
  constructor() {
    super('101.ru', 'https://101.ru/api/v2', {
      logoSize: 50,
      showTrack: true,
      showBitrate: true,
      customStyling: true
    });
  }

  async parseStations() {
    try {
      return await invoke('parse_ru101_stations');
    } catch (error) {
      console.error('❌ Ошибка парсинга 101.ru:', error);
      throw error;
    }
  }

  getDisplayTemplate(station, realIndex, isActive, isFavorite) {
    // Кастомный шаблон для 101.ru с битрейтом
    const logoUrl = station.logo || 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2250%22 height=%2250%22%3E%3Crect fill=%22%23ccc%22 width=%2250%22 height=%2250%22/%3E%3Ctext x=%2225%22 y=%2225%22 text-anchor=%22middle%22 dy=%22.3em%22 fill=%22%23999%22%3E🎵%3C/text%3E%3C/svg%3E';
    const trackText = station.current_track || 'Прямой эфир';
    const bitrateText = station.bitrate ? `${station.bitrate}kbps` : '';
    const favoriteClass = isFavorite ? 'favorited' : '';

    return `
    <div class="station-item ru101-style ${isActive}"
         data-station-id="${station.id}"
         data-index="${realIndex}"
         onclick="if(!event.target.closest('.favorite-button')) playStation(${realIndex})"
         onmousedown="handleDragStart(event, '${station.id}')">
      <button class="favorite-button ${favoriteClass}"
              onclick="event.stopPropagation(); toggleFavorite('${station.id}')"
              title="${isFavorite ? 'Удалить из избранного' : 'Добавить в избранное'}">
        ${isFavorite ? '❤️' : '🤍'}
      </button>
      <img src="${logoUrl}" alt="${station.name}" class="station-logo ru101-logo" onerror="this.src='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2250%22 height=%2250%22%3E%3Crect fill=%22%23ccc%22 width=%2250%22 height=%2250%22/%3E%3Ctext x=%2225%22 y=%2225%22 text-anchor=%22middle%22 dy=%22.3em%22 fill=%22%23999%22%3E🎵%3C/text%3E%3C/svg%3E'">
      <div class="station-info">
        <div class="station-name">${station.name}</div>
        <div class="station-track">${trackText}</div>
        ${bitrateText ? `<div class="station-bitrate">${bitrateText}</div>` : ''}
      </div>
    </div>
    `;
  }
}

// Фабрика источников
class RadioSourceFactory {
  static createSource(type) {
    switch(type) {
      case 'amg':
        return new AMGSource();
      case 'ru101':
        return new Ru101Source();
      default:
        throw new Error(`Неизвестный тип источника: ${type}`);
    }
  }

  static getAvailableSources() {
    return ['amg', 'ru101'];
  }
}

let stations = [];
let currentTab = 'favorites'; // 'favorites', 'amg', 'ru101'
let currentSource = null;
let favoriteStations = []; // Массив ID избранных станций в порядке отображения
window.favoriteStationsData = []; // Полная информация о станциях в избранном
const stationById = new Map();

function normalizeMetaKey(value) {
  if (!value || typeof value !== 'string') return '';
  return value.replace(/[^a-z0-9_]/gi, '').toLowerCase();
}

function getStationKey(station) {
  if (!station) return '';
  if (station.stream_url) return station.stream_url;
  const slug = normalizeMetaKey(station.station_slug || station.meta_key || '');
  if (slug) return `slug:${slug}`;
  const name = (station.name || '').toLowerCase();
  return name ? `name:${name}` : '';
}

function dedupeStations(list) {
  const result = [];
  const seen = new Set();
  (list || []).forEach(station => {
    const key = getStationKey(station);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(station);
  });
  return result;
}

function deriveStationSlug(station) {
  if (!station) return '';
  const existing = normalizeMetaKey(station.station_slug || station.meta_key || '');
  if (existing) return existing;
  const streamUrl = station.stream_url || station.streamUrl || '';
  if (!streamUrl) return '';
  const segment = streamUrl.split('?')[0].split('#')[0].split('/').pop() || '';
  return normalizeMetaKey(segment);
}

function ensureStationSlug(station) {
  if (!station) return;
  const streamUrl = station.stream_url || station.streamUrl || '';
  const derivedFromStream = streamUrl ? deriveStationSlug({ stream_url: streamUrl }) : '';
  const existing = normalizeMetaKey(station.station_slug || station.meta_key || '');
  const name = (station.name || '').toLowerCase();
  const manualMap = {
    'chilla fm': 'chilla',
    'classic fm': 'classic',
    'deep fm': 'deep',
    'remix fm - белорецк': 'remixfm_beloreck',
    'murka fm': 'murka',
    'мурка fm': 'murka',
    'мурка': 'murka',
    'родные песни': 'rodnyepesni'
  };
  const manual = manualMap[name] || '';
  const normalized = manual || derivedFromStream || existing;
  if (normalized && normalized !== existing) {
    station.station_slug = normalized;
    station.meta_key = normalized;
  } else if (normalized && !station.station_slug) {
    station.station_slug = normalized;
    station.meta_key = normalized;
  }

  // Дополнительная проверка для Мурка
  if ((name.includes('murka') || name.includes('мурка')) && !station.station_slug) {
    station.station_slug = 'murka';
    station.meta_key = 'murka';
  }
}

function indexStations(list) {
  if (!Array.isArray(list)) return;
  list.forEach(station => {
    if (station?.id) {
      ensureStationSlug(station);
      // Важно: сохраняем ссылку на оригинальный объект, но проверяем уникальность
      const existing = stationById.get(station.id);
      if (existing && existing !== station) {
        // Если объект уже существует и это другой объект, обновляем его поля, но сохраняем ссылку
        // Это предотвращает проблемы с мутацией при обновлении списка
        Object.assign(existing, station);
        // Восстанавливаем важные поля, которые могут быть перезаписаны
        if (station.station_slug) {
          existing.station_slug = station.station_slug;
          existing.meta_key = station.station_slug;
        }
      } else {
        stationById.set(station.id, station);
      }
    }
  });
}

function rehydrateFavorites() {
  if (!Array.isArray(favoriteStations)) return;
  const previous = Array.isArray(window.favoriteStationsData)
    ? window.favoriteStationsData
    : [];
  const previousById = new Map(previous.map(station => [station.id, station]));
  window.favoriteStationsData = favoriteStations
    .map(id => stationById.get(id) || previousById.get(id))
    .filter(Boolean);
  window.favoriteStationsData.forEach(station => ensureStationSlug(station));
}

function isAmgCacheValid(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some(station => station.catalog_version === 4);
}

function migrateFavorites(settings) {
  const saved = Array.isArray(settings.favorite_stations)
    ? settings.favorite_stations
    : [];
  if (saved.length === 0) return false;
  const stationsByStream = new Map();
  const stationsByName = new Map();
  const stationsByMetaKey = new Map();
  stationById.forEach(station => {
    if (station.stream_url) stationsByStream.set(station.stream_url, station);
    if (station.name) stationsByName.set(station.name.toLowerCase(), station);
    const metaKey = getAmgStationKey(station);
    if (metaKey) stationsByMetaKey.set(metaKey, station);
  });

  const migrated = [];
  let changed = false;

  for (const station of saved) {
    const byStream = station.stream_url && stationsByStream.get(station.stream_url);
    const byName = station.name && stationsByName.get(station.name.toLowerCase());
    const byMetaKey = getAmgStationKey(station) && stationsByMetaKey.get(getAmgStationKey(station));
    const resolved = byStream || byMetaKey || byName || station;
    if (resolved.id !== station.id) {
      changed = true;
    }
    ensureStationSlug(resolved);
    migrated.push(resolved);
  }

  const deduped = dedupeStations(migrated);
  if (changed || deduped.length !== migrated.length) {
    settings.favorite_stations = deduped;
    return true;
  }
  return false;
}

// AMG Current Track Display
let currentTrackInfo = {
  title: '',
  artist: '',
  cover: '',
  station: null,
  isPlaying: false,
  listeners: null,
  timeText: '',
  nextTitle: '',
  nextArtist: '',
  stopAtMs: null,
  videoNow: '',
  videoUrl: ''
};

let metadataPollTimeout = null;
let trackCountdownTimer = null;
let hasAutoPlayedLastStation = false;
const appWindow = getCurrentWindow();
let initOverlayVisible = true;
const stationRefreshState = new Map();
/** @deprecated глобальный fallback для станций без per-station pref */
let legacyStreamingMode = 'mp3';
/** @type {Map<string, { format_id: string, region_id?: string|null }>} */
const streamPreferences = new Map();
let activeStreamFormatId = null;

function updateWindowTitle(stationName) {
  const title = stationName || 'Интернет радио';
  appWindow.setTitle(title).catch(() => {});
  document.title = title;
}

function scheduleStationsRefresh(sourceType, sourceInstance) {
  const state = stationRefreshState.get(sourceType) || { running: false, pending: false, instance: null };
  state.pending = true;
  state.instance = sourceInstance || state.instance;
  if (state.running) {
    stationRefreshState.set(sourceType, state);
    return;
  }
  state.running = true;
  state.pending = false;
  stationRefreshState.set(sourceType, state);

  setTimeout(async () => {
    try {
      await updateStationsInBackground(sourceType, state.instance);
    } finally {
      const nextState = stationRefreshState.get(sourceType) || { running: false, pending: false, instance: null };
      nextState.running = false;
      if (nextState.pending) {
        scheduleStationsRefresh(sourceType, nextState.instance);
      } else {
        stationRefreshState.set(sourceType, nextState);
      }
    }
  }, 0);
}

function pauseBackgroundVideo() {
  const videoEl = document.getElementById('currentVideo');
  if (!videoEl || videoEl.paused) return;
  try {
    videoEl.pause();
  } catch {
    // ignore
  }
}

function resetAudio() {
  hlsPlayer = destroyHlsPlayer(hlsPlayer);
  clearPlaybackAudio();
  clearPlaybackMediaBinding();
  disarmStreamWatchdog();

  if (!audio) return;
  try {
    audio.pause();
    delete audio.dataset.resumeSrc;
    audio.src = '';
    audio.load();
  } catch (e) {
    // ignore
  }
  audio.onplay = null;
  audio.onpause = null;
  audio.onended = null;
  audio.onerror = null;
  audio = null;
}

function applyPlaybackVolume(volumePercent) {
  const ratio = Math.max(0, Math.min(100, Number(volumePercent) || 0)) / 100;
  setEqOutputVolume(ratio);
  if (audio && audio.volume !== 1) {
    // EQ не подключен - обычная громкость элемента
    audio.volume = ratio;
  }
}

/**
 * Media Session API — уведомление в шторке на мобильных (станция + трек, пауза/воспроизведение)
 */
function initMediaSession() {
  if (!navigator.mediaSession) return;

  navigator.mediaSession.setActionHandler('play', () => {
    if (audio && currentStation) {
      resumeStreamPlayback({ audio, hlsPlayer });
    }
  });

  navigator.mediaSession.setActionHandler('pause', () => {
    if (audio) {
      pauseStreamPlayback({ audio, hlsPlayer });
      pauseBackgroundVideo();
    }
  });

  try {
    navigator.mediaSession.setActionHandler('previoustrack', () => {
      playAdjacentFavorite(-1);
    });
    navigator.mediaSession.setActionHandler('nexttrack', () => {
      playAdjacentFavorite(1);
    });
  } catch {
    // некоторые платформы не поддерживают
  }
}

/**
 * Переключить соседнюю станцию в избранном (циклически).
 * @param {1|-1} direction
 */
async function playAdjacentFavorite(direction) {
  const list = Array.isArray(favoriteStations) ? favoriteStations : [];
  if (list.length === 0) return;

  let idx = 0;
  if (currentStation?.id) {
    const found = list.indexOf(currentStation.id);
    if (found >= 0) idx = found;
  }

  const nextIdx = (idx + direction + list.length) % list.length;
  const nextId = list[nextIdx];
  if (!nextId) return;

  if (typeof window.playStationById === 'function') {
    await window.playStationById(nextId);
  }
}

/**
 * Обновить метаданные Media Session (видно в шторке на мобильных)
 */
function updateMediaSessionMetadata(trackInfo) {
  if (!navigator.mediaSession || !trackInfo?.station) return;

  const title = trackInfo.title || 'Прямой эфир';
  const artist = trackInfo.artist || '';
  const stationName = trackInfo.station?.name || 'Интернет радио';
  const album = stationName;

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: artist ? `${artist} - ${title}` : title,
      artist: stationName,
      album: album,
      artwork: trackInfo.cover ? [{ src: trackInfo.cover, sizes: '512x512', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.playbackState = (audio && !audio.paused) ? 'playing' : 'paused';
  } catch (_) {}
}

function showInitOverlay() {
  const overlay = document.getElementById('initOverlay');
  if (overlay) {
    overlay.style.display = 'flex';
    initOverlayVisible = true;
  }
}

function hideInitOverlay() {
  const overlay = document.getElementById('initOverlay');
  if (overlay) {
    overlay.style.display = 'none';
    initOverlayVisible = false;
  }
}

async function persistLastStation(station, metadata) {
  if (!station) return;
  try {
    await invoke('set_last_station', {
      stationId: station.id,
      stationStreamUrl: station.stream_url || station.streamUrl || null,
      stationSlug: station.station_slug || station.meta_key || null,
      stationName: station.name || null,
      trackTitle: metadata?.title || null,
      trackArtist: metadata?.artist || null,
      trackCover: metadata?.cover || null,
      trackVideoUrl: metadata?.videoUrl || null
    });
  } catch (e) {
    console.error('Ошибка сохранения последней станции:', e);
  }
}

function findLastStationIndex(settings) {
  if (!settings || !Array.isArray(stations) || stations.length === 0) return -1;
  if (settings.last_station_id) {
    const byId = stations.findIndex(s => s.id === settings.last_station_id);
    if (byId !== -1) return byId;
  }
  if (settings.last_station_stream_url) {
    const byStream = stations.findIndex(s => s.stream_url === settings.last_station_stream_url);
    if (byStream !== -1) return byStream;
  }
  if (settings.last_station_slug) {
    const slug = normalizeMetaKey(settings.last_station_slug);
    const bySlug = stations.findIndex(s => normalizeMetaKey(s.station_slug || s.meta_key || '') === slug);
    if (bySlug !== -1) return bySlug;
  }
  if (settings.last_station_name) {
    const name = settings.last_station_name.toLowerCase();
    const byName = stations.findIndex(s => (s.name || '').toLowerCase() === name);
    if (byName !== -1) return byName;
  }
  return -1;
}

function formatCountdown(ms) {
  if (ms === null || ms === undefined) return '';
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours.toString().padStart(2, '0')}:${minutes
      .toString()
      .padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

function updateLiveStatsDisplay() {
  const listenersEl = document.getElementById('currentListeners');
  const timeEl = document.getElementById('currentTime');
  const metaSepEl = document.getElementById('currentMetaSep');
  const listenersText = currentTrackInfo.listeners ? `👥 ${currentTrackInfo.listeners}` : '';
  const timeText = currentTrackInfo.timeText || '';
  if (listenersEl) listenersEl.textContent = listenersText;
  if (timeEl) timeEl.textContent = timeText ? `⏱ ${timeText}` : '';
  if (metaSepEl) {
    metaSepEl.style.display = listenersText && timeText ? 'inline' : 'none';
  }
}

function updatePlayerStationBar(station) {
  const nameEl = document.getElementById('currentStationName');
  const logoEl = document.getElementById('currentStationLogo');
  const favEl = document.getElementById('currentStationFavorite');

  if (!station) {
    if (nameEl) {
      nameEl.textContent = '';
      nameEl.title = '';
    }
    if (logoEl) logoEl.style.display = 'none';
    if (favEl) favEl.style.display = 'none';
    return;
  }

  const name = station.name || '';
  if (nameEl) {
    nameEl.textContent = name;
    nameEl.title = name;
  }
  if (logoEl) {
    logoEl.style.display = 'block';
    logoEl.src = station.logo && station.logo.length > 5
      ? station.logo
      : createFallbackSvg(name);
    logoEl.alt = name;
    logoEl.onerror = function onLogoError() {
      this.onerror = null;
      this.src = createFallbackSvg(name);
    };
  }
  if (favEl) {
    const isFavorite = favoriteStations.includes(station.id);
    favEl.style.display = 'block';
    favEl.textContent = isFavorite ? '❤️' : '🤍';
    favEl.classList.toggle('favorited', isFavorite);
    favEl.title = isFavorite ? 'Удалить из избранного' : 'Добавить в избранное';
    favEl.onmouseenter = () => {
      if (!favEl.classList.contains('favorited')) favEl.textContent = '❤️';
    };
    favEl.onmouseleave = () => {
      if (!favEl.classList.contains('favorited')) favEl.textContent = '🤍';
    };
  }
}

window.toggleFavoriteFromPlayer = function() {
  if (currentStation?.id) {
    toggleFavorite(currentStation.id);
  }
};

window.previewFavoriteHeart = function(button, hovered) {
  if (!button || button.classList.contains('favorited')) return;
  button.textContent = hovered ? '❤️' : '🤍';
};

function updateTimeLeftDisplay() {
  updateLiveStatsDisplay();
}

function startTrackCountdown(stopAtMs) {
  if (trackCountdownTimer) {
    clearInterval(trackCountdownTimer);
    trackCountdownTimer = null;
  }
  if (!stopAtMs) {
    currentTrackInfo.timeText = '';
    updateTimeLeftDisplay();
    return;
  }
  const tick = () => {
    const nowMs = getStreamNowMs() ?? Date.now();
    const timeLeft = stopAtMs - nowMs;
    if (timeLeft <= 0) {
      currentTrackInfo.timeText = '00:00';
      updateTimeLeftDisplay();
      clearInterval(trackCountdownTimer);
      trackCountdownTimer = null;
      return;
    }
    currentTrackInfo.timeText = formatCountdown(timeLeft);
    updateTimeLeftDisplay();
  };
  tick();
  trackCountdownTimer = setInterval(tick, 1000);
}

/**
 * Сразу показать станцию и её обложку (до синхронизации трека с HLS).
 * @param {object} station
 * @param {{ withAnimation?: boolean, listeners?: number|null }} [options]
 */
function showStationPlaybackShell(station, options = {}) {
  if (!station) return;

  updatePlayerStationBar(station);

  const cover = resolveCoverUrl(null, station);

  const shellTrackInfo = {
    title: station.name || 'Загрузка...',
    artist: 'Прямой эфир',
    cover,
    station,
    isPlaying: Boolean(audio && !audio.paused),
    listeners: options.listeners ?? null,
    timeText: '',
    nextTitle: '',
    nextArtist: '',
    stopAtMs: null,
    videoNow: '',
    videoUrl: ''
  };

  updateCurrentTrackDisplay(shellTrackInfo, options.withAnimation ?? false);
}

async function applyVolnaTrackMetadata(data, station, options = {}) {
  if (!data || !station) return;

  const stationRef = stationById.get(station.id) || station;
  applyVolnaStreamsToStation(stationRef, data);
  if (stationRef !== station) {
    applyVolnaStreamsToStation(station, data);
  }

  const metadata = mapVolnaWsDataToMetadata(data, stationRef);
  if (!metadata) return;

  if (metadata.artworkUrl) {
    stationRef.artwork_url = metadata.artworkUrl;
    if (!metadata.cover || metadata.cover === stationRef.logo) {
      stationRef.logo = metadata.artworkUrl;
    }
  }

  const trackInfo = {
    title: metadata.title,
    artist: metadata.artist,
    cover: metadata.cover,
    station: stationRef,
    isPlaying: audio && !audio.paused,
    listeners: metadata.listeners,
    timeText: '',
    nextTitle: metadata.nextTitle,
    nextArtist: metadata.nextArtist,
    stopAtMs: metadata.stopAtMs,
    videoNow: metadata.videoNow,
    videoUrl: metadata.videoUrl
  };

  const newTrackKey = `${trackInfo.artist} - ${trackInfo.title}`.trim();
  const oldTrackKey = `${currentTrackInfo.artist} - ${currentTrackInfo.title}`.trim();
  const withAnimation = options.withAnimation || (newTrackKey && newTrackKey !== oldTrackKey);

  const finishTrackUpdate = async () => {
    updateCurrentTrackDisplay(trackInfo, withAnimation);
    startTrackCountdown(metadata.stopAtMs);
    if (currentStation?.id === stationRef.id) {
      updateStreamSelectorUI(stationRef, activeStreamFormatId);
      await persistLastStation(stationRef, metadata);
    }
  };

  const isNewStation = stationRef.id !== currentTrackInfo.station?.id;

  scheduleTrackDisplaySync({
    startAtMs: metadata.startAtMs,
    immediatePreview: () => {
      if (options.isStationStart) {
        // Сразу показываем трек/обложку при старте станции (не ждём HLS clock)
        updateCurrentTrackDisplay({
          ...trackInfo,
          isPlaying: Boolean(audio && !audio.paused)
        }, Boolean(options.withAnimation));
        if (metadata.listeners != null) {
          updateLiveStatsDisplay();
        }
        return;
      }
      if (isNewStation) {
        showStationPlaybackShell(stationRef, {
          withAnimation: Boolean(options.withAnimation),
          listeners: metadata.listeners ?? null
        });
      } else if (metadata.listeners != null) {
        currentTrackInfo.listeners = metadata.listeners;
        updateLiveStatsDisplay();
      }
    },
    apply: finishTrackUpdate
  });
}

function initVolnaWebSocket() {
  if (AMG_BACKEND !== 'volna') return;

  volnaWS.on('trackUpdate', async (message) => {
    if (!currentStation) return;
    const key = getAmgStationKey(currentStation);
    if (!key || message.station !== key) return;
    await applyVolnaTrackMetadata(message.data, currentStation);
  });

  volnaWS.on('listeners', (message) => {
    if (!currentStation) return;
    const key = getAmgStationKey(currentStation);
    if (!key || message.station !== key) return;
    currentTrackInfo.listeners = message.listeners ?? currentTrackInfo.listeners;
    updateTimeLeftDisplay();
  });
}

function getStationStreamPref(stationId) {
  if (streamPreferences.has(stationId)) {
    return {
      format_id: streamPreferences.get(stationId).format_id,
      region_id: null
    };
  }
  return {
    format_id: legacyStreamingMode === 'hls' ? 'hls' : 'mp3',
    region_id: null
  };
}

async function loadStreamPreferencesFromSettings() {
  try {
    const prefs = await invoke('get_stream_preferences');
    streamPreferences.clear();
    Object.entries(prefs || {}).forEach(([stationId, pref]) => {
      if (pref?.format_id) {
        streamPreferences.set(stationId, {
          format_id: pref.format_id,
          region_id: null
        });
      }
    });
  } catch (error) {
    console.warn('Не удалось загрузить stream_preferences:', error);
  }
}

async function saveStreamPreference(stationId, formatId) {
  const pref = {
    format_id: formatId,
    region_id: null
  };
  streamPreferences.set(stationId, pref);
  try {
    await invoke('set_stream_preference', {
      stationId,
      formatId,
      regionId: null
    });
  } catch (error) {
    console.error('Ошибка сохранения stream_preference:', error);
  }
}

function updateStreamSelectorUI(station, formatId) {
  const selectorEl = document.getElementById('streamSelector');
  const controlsEl = document.getElementById('streamControls');
  if (!selectorEl) return;

  const isAmg = station && isAmgStation(station);
  const streamOptions = station?.streamOptions || [];
  const showFormats = isAmg && streamOptions.length > 1;

  if (!showFormats) {
    selectorEl.classList.remove('visible');
    selectorEl.innerHTML = '';
    if (controlsEl) controlsEl.classList.remove('visible');
    return;
  }

  if (controlsEl) controlsEl.classList.add('visible');
  selectorEl.classList.add('visible');
  selectorEl.innerHTML = streamOptions.map((option) => {
    const activeClass = option.id === formatId ? ' active' : '';
    return `<button type="button" class="stream-chip${activeClass}" data-format-id="${option.id}" onclick="selectStreamFormat('${option.id}')">${option.label}</button>`;
  }).join('');
}

window.selectStreamFormat = async function(formatId) {
  if (!currentStation || !formatId) return;
  await saveStreamPreference(currentStation.id, formatId);
  const index = stations.findIndex((item) => item.id === currentStation.id);
  if (index >= 0) {
    await playStation(index);
  }
};

function scheduleMetadataPoll(stopAtMs) {
  if (
    AMG_BACKEND === 'volna'
    && currentStation
    && isAmgStation(currentStation)
    && volnaWS.isConnected()
  ) {
    return;
  }
  if (metadataPollTimeout) {
    clearTimeout(metadataPollTimeout);
    metadataPollTimeout = null;
  }
  const now = Date.now();
  const extraDelayMs = 12000;
  let delayMs = 10000;
  if (stopAtMs && stopAtMs > now) {
    delayMs = Math.max(1000, stopAtMs - now + extraDelayMs);
  }
  metadataPollTimeout = setTimeout(() => {
    fetchCurrentTrackFromAMG();
  }, delayMs);
}

// Drag and Drop состояние
let dragState = {
  element: null,           // Исходный элемент
  clone: null,            // Визуальный клон для drag
  insertIndicator: null,  // Индикатор вставки (тонкая линия)
  startX: 0,
  startY: 0,
  offsetX: 0,
  offsetY: 0,
  isActive: false,
  startTimer: null,
  // Hysteresis для предотвращения дрожания
  lastTargetElement: null,  // Последний элемент, над которым был курсор
  lastInsertAbove: null,    // Последняя позиция вставки (выше/ниже)
  hysteresisThreshold: 10   // Минимальное расстояние для смены позиции (в пикселях)
};

// Загрузка радиостанций
async function loadStations() {
  try {
    showInitOverlay();
    stations = await Promise.race([
      invoke('get_stations'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 5000))
    ]).catch(() => []);

    const amgCached = (stations || []).filter(s => s.id?.startsWith('amg_'));
    if (amgCached.length > 0 && !isAmgCacheValid(amgCached)) {
      try {
        await invoke('fetch_stations', { source: 'amg' });
        stations = await invoke('get_stations');
      } catch (refreshError) {
        console.warn('Не удалось обновить кэш AMG:', refreshError);
      }
    }

    indexStations(stations);
    seedSearchCachesFromStations(stations);

    if (stations && stations.length > 0) {
      await loadSettings();
      renderStations();
      if (initOverlayVisible) hideInitOverlay();
    } else {
      setTimeout(async () => {
        try {
          stations = await invoke('get_stations');
          indexStations(stations);
          seedSearchCachesFromStations(stations);
          if (stations && stations.length > 0) {
            await loadSettings();
            renderStations();
            if (initOverlayVisible) hideInitOverlay();
          } else {
            if (initOverlayVisible) hideInitOverlay();
          }
        } catch (e) {
          console.error('❌ Ошибка обновления:', e);
          if (initOverlayVisible) hideInitOverlay();
        }
      }, 3000);
    }
  } catch (error) {
    console.error('❌ Ошибка загрузки станций:', error);
    const list = document.getElementById('stationsList');
    if (list) {
      list.innerHTML = '<div class="loading">Ошибка загрузки станций</div>';
    }
    if (initOverlayVisible) hideInitOverlay();
  }
}

// Обновление станций
window.refreshStations = async function() {
  try {
    const list = document.getElementById('stationsList');
    if (list) {
      list.innerHTML = '<div class="loading">Загрузка радиостанций...</div>';
    }

    stations = await invoke('refresh_stations');
    indexStations(stations);
    seedSearchCachesFromStations(stations);
    await loadSettings();
    renderStations();
  } catch (error) {
    console.error('❌ Ошибка обновления станций:', error);
    const list = document.getElementById('stationsList');
    if (list) {
      list.innerHTML = '<div class="loading">Ошибка обновления станций</div>';
    }
  }
};

// Генерация fallback SVG с названием станции (стиль AMG Radio)
window.createFallbackSvg = function(name) {
  // Обрезаем название если слишком длинное
  const maxLen = 14;
  let displayName = name || '🎵';
  if (displayName.length > maxLen) {
    displayName = displayName.substring(0, maxLen - 1) + '…';
  }

  // Экранируем спецсимволы для SVG
  displayName = displayName
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  // Генерируем цвет на основе названия (для разнообразия)
  let hash = 0;
  for (let i = 0; i < name?.length || 0; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash % 360);
  const color = `hsl(${hue}, 50%, 40%)`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="103" height="103">
    <defs>
      <linearGradient id="grad${hash}" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" style="stop-color:hsl(${hue}, 55%, 50%);stop-opacity:1" />
        <stop offset="100%" style="stop-color:hsl(${(hue + 30) % 360}, 45%, 38%);stop-opacity:1" />
      </linearGradient>
    </defs>
    <rect fill="url(#grad${hash})" width="103" height="103" rx="20"/>
    <text x="51.5" y="48" text-anchor="middle" fill="white" font-size="36">🎵</text>
    <text x="51.5" y="85" text-anchor="middle" fill="rgba(255,255,255,0.95)" font-size="11" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-weight="600">${displayName}</text>
  </svg>`;

  return 'data:image/svg+xml,' + encodeURIComponent(svg);
};

function resolveCoverUrl(cover, station) {
  for (const url of [cover, station?.artwork_url, station?.logo]) {
    if (typeof url === 'string' && url.length > 5) return url;
  }
  return createFallbackSvg(station?.name || 'Radio');
}

function resetTrackSquareAnimation(square) {
  if (!square) return;
  square.classList.remove('bounce-in', 'bounce-out', 'track-change');
  square.style.opacity = '';
}

function updateTrackPlayingState(isPlaying) {
  if (!currentTrackInfo.station) return;
  currentTrackInfo.isPlaying = isPlaying;
  const equaliser = document.getElementById('equaliser');
  const status = getPlaybackStatus();
  if (equaliser) {
    // Spinner и equaliser взаимоисключающие
    if (status === 'buffering' || status === 'reconnecting') {
      equaliser.style.display = 'none';
    } else {
      equaliser.style.display = isPlaying ? 'flex' : 'none';
    }
  }
  updateMediaSessionMetadata(currentTrackInfo);
}

function getStationsCacheForTab(tab) {
  if (tab === 'ru101') return ru101StationsCache;
  if (tab === 'amg') return amgStationsCache;
  return [];
}

function updateStationsCacheForTab(tab, list) {
  if (tab === 'ru101') {
    ru101StationsCache = [...list];
    ru101LastUpdate = Date.now();
  } else if (tab === 'amg') {
    amgStationsCache = [...list];
  }
}

function seedSearchCachesFromStations(list) {
  const amgList = (list || []).filter((station) => station.id?.startsWith('amg_'));
  const ru101List = (list || []).filter((station) =>
    station.id?.startsWith('ru101_') || station.source === 'ru101'
  );
  if (amgList.length > 0) updateStationsCacheForTab('amg', amgList);
  if (ru101List.length > 0) updateStationsCacheForTab('ru101', ru101List);
}

function stationMatchesSearchQuery(station, query, tab) {
  if (!query || !station) return true;
  const q = query.toLowerCase().trim();
  if (!q) return true;

  const parts = [
    station.name,
    station.search_aliases,
    station.meta_key,
    station.station_slug,
    station.category,
    station.fm_frequency,
    station.site_slug,
    station.id?.startsWith('amg_') ? station.id.slice(4) : station.id
  ];

  return parts.some((value) => {
    if (!value || typeof value !== 'string') return false;
    return value.toLowerCase().includes(q);
  });
}

// Отрисовка станций
function renderStations() {
  const list = document.getElementById('stationsList');
  if (!list) return;

  let stationsToRender = [];

  if (currentTab === 'favorites') {
    // Показываем избранные станции в порядке favoriteStations
    // Используем сохраненные полные данные вместо поиска по ID
    stationsToRender = favoriteStations
      .map(id => window.favoriteStationsData?.find(s => s.id === id))
      .filter(s => s !== undefined);
  } else {
    // Показываем станции из текущего источника
    stationsToRender = stations;

    if (currentTab === 'ru101' && stations.length > 0) {
      updateStationsCacheForTab('ru101', stations);
    }
    if (currentTab === 'amg' && stations.length > 0) {
      updateStationsCacheForTab('amg', stations);
    }
  }

  const tabCache = getStationsCacheForTab(currentTab);
  if (SEARCHABLE_TABS.includes(currentTab) && stationsToRender.length === 0 && tabCache.length > 0) {
    stationsToRender = tabCache;
  }

  const totalStations = SEARCHABLE_TABS.includes(currentTab) && tabCache.length > 0
    ? tabCache.length
    : stationsToRender.length;

  if (searchQuery && SEARCHABLE_TABS.includes(currentTab)) {
    const sourceForFilter = tabCache.length > 0 ? tabCache : stationsToRender;
    stationsToRender = sourceForFilter.filter((station) =>
      stationMatchesSearchQuery(station, searchQuery, currentTab)
    );
  }

  const searchCount = document.getElementById('searchCount');
  if (searchCount && SEARCHABLE_TABS.includes(currentTab)) {
    if (searchQuery) {
      searchCount.textContent = `Найдено: ${stationsToRender.length} из ${totalStations}`;
    } else {
      searchCount.textContent = `Всего: ${totalStations} станций`;
    }
  }

  if (stationsToRender.length === 0) {
    if (searchQuery && SEARCHABLE_TABS.includes(currentTab)) {
      list.innerHTML = '<div class="loading">Станции не найдены</div>';
    } else {
      if (currentTab === 'favorites') {
        list.innerHTML = `<div class="empty-favorites">
          <div class="empty-icon">❤️</div>
          <div class="empty-text">Список пуст</div>
          <div class="empty-hint">Нажмите 🤍 на любой станции,<br>чтобы добавить в любимые</div>
          <button class="empty-action" onclick="switchTab('amg')">Открыть AMG Radio</button>
        </div>`;
      } else {
        list.innerHTML = '<div class="loading">Загрузка радиостанций...</div>';
      }
    }
    return;
  }

  const html = stationsToRender.map((station, index) => {
    const isActive = currentStation?.id === station.id ? 'active' : '';
    const isFavorite = currentTab === 'favorites' || favoriteStations.includes(station.id);
    const favoriteClass = isFavorite ? 'favorited' : '';

    return `
    <div class="station-icon ${isActive}"
         data-station-id="${station.id}"
         onclick="if(!event.target.closest('.favorite-button-icon')) playStationById('${station.id}')"
         ${currentTab === 'favorites' ? `onmousedown="handleDragStart(event, '${station.id}')"` : ''}
         title="${station.name}">
      <button class="favorite-button-icon ${favoriteClass}"
              data-station-id="${station.id}"
              onmouseenter="previewFavoriteHeart(this, true)"
              onmouseleave="previewFavoriteHeart(this, false)"
              onclick="event.stopPropagation(); toggleFavorite('${station.id}')"
              title="${isFavorite ? 'Удалить из избранного' : 'Добавить в избранное'}">
        ${isFavorite ? '❤️' : '🤍'}
      </button>
      <img src="${station.logo && station.logo.length > 5 ? station.logo : createFallbackSvg(station.name)}" alt="${station.name}" class="station-icon-logo" onerror="this.onerror=null; this.src=createFallbackSvg(this.alt)">
    </div>
    `;
  }).join('');

  list.innerHTML = html;
}


// Debounce для анимации смены трека
let trackDisplayAnimationTimeout = null;
let lastTrackKey = '';

// Управление отображением текущей композиции AMG
function updateCurrentTrackDisplay(trackInfo, withAnimation = false) {
  // Предотвращаем множественные анимации для одного и того же трека
  const newTrackKey = `${trackInfo?.station?.id || ''}_${trackInfo?.title || ''}_${trackInfo?.artist || ''}`;
  if (newTrackKey === lastTrackKey && withAnimation) {
    withAnimation = false; // Не анимируем повторно тот же трек
  }
  lastTrackKey = newTrackKey;

  // Показываем уведомление о новой песне
  if (trackInfo?.title && trackInfo?.artist) {
    const trackKey = `${trackInfo.station?.id || ''}_${trackInfo.title}_${trackInfo.artist}`;
    if (trackKey !== lastNotifiedTrack) {
      lastNotifiedTrack = trackKey;
      // Используем ту же обложку, что показывается в плеере
      const coverUrl = resolveCoverUrl(trackInfo.cover, trackInfo.station || currentStation);
      showTrackNotification(trackInfo.title, trackInfo.artist, trackInfo.station?.name, coverUrl);
    }
  }

  // Отменяем предыдущий таймаут анимации
  const container = document.getElementById('currentTrackContainer');
  const square = container?.querySelector('.current-track-square');
  if (trackDisplayAnimationTimeout) {
    clearTimeout(trackDisplayAnimationTimeout);
    trackDisplayAnimationTimeout = null;
    resetTrackSquareAnimation(square);
  }
  const titleEl = document.getElementById('currentTitle');
  const artistEl = document.getElementById('currentArtist');
  const coverEl = document.getElementById('currentimgonline');
  const videoEl = document.getElementById('currentVideo');
  const equaliser = document.getElementById('equaliser');
  const nextTrackEl = document.getElementById('nextTrack');
  const nextTitleEl = document.getElementById('nextTitle');
  const nextArtistEl = document.getElementById('nextArtist');

  if (!container || !trackInfo) return;

  if (trackInfo.title) {
    // Показываем контейнер
    container.style.display = 'block';

    const coverUrl = resolveCoverUrl(trackInfo.cover, trackInfo.station || currentStation);
    const coverAlt = trackInfo.artist && trackInfo.title
      ? `${trackInfo.artist} - ${trackInfo.title}`
      : 'Обложка';
    const COVER_ANIMATION_MS = 250;
    const deferCoverSrcUpdate = withAnimation && square;
    const coverFallbackUrl = resolveCoverUrl(null, trackInfo.station || currentStation);

    function applyCoverSrc() {
      if (!coverEl) return;
      coverEl.style.display = 'block';
      coverEl.style.opacity = '';
      coverEl.onerror = function onCoverError() {
        this.onerror = null;
        this.src = coverFallbackUrl;
      };
      coverEl.src = coverUrl;
      coverEl.alt = coverAlt;
    }

    if (!deferCoverSrcUpdate) {
      resetTrackSquareAnimation(square);
    }

    if (deferCoverSrcUpdate && coverEl) {
      const preloadImg = new Image();
      preloadImg.src = coverUrl;
    }

    // Анимация смены трека: обложку меняем только после bounceOut
    if (deferCoverSrcUpdate) {
      square.classList.remove('bounce-in', 'bounce-out', 'track-change');
      square.classList.add('bounce-out');

      trackDisplayAnimationTimeout = setTimeout(() => {
        square.classList.remove('bounce-out');
        applyCoverSrc();
        square.classList.add('bounce-in', 'track-change');
        trackDisplayAnimationTimeout = null;
      }, COVER_ANIMATION_MS);
    }

    // Обновляем информацию о треке и станции
    if (titleEl) {
      titleEl.textContent = trackInfo.title;
      titleEl.title = trackInfo.title;
    }
    if (artistEl) {
      artistEl.textContent = trackInfo.artist;
    }
    updatePlayerStationBar(trackInfo.station || currentStation);

    // Обновляем мета-информацию (слушатели, время)
    if (trackInfo.listeners !== undefined && trackInfo.listeners !== null) {
      currentTrackInfo.listeners = trackInfo.listeners;
    }
    if (trackInfo.timeText !== undefined) {
      currentTrackInfo.timeText = trackInfo.timeText;
    }
    updateLiveStatsDisplay();

    // Обновляем обложку или видео
    const hasVideo = trackInfo.videoNow === 'yes' && trackInfo.videoUrl;
    if (videoEl) {
      if (hasVideo) {
        const currentVideoUrl = videoEl.dataset.videoUrl;
        const isNewVideo = currentVideoUrl !== trackInfo.videoUrl;

        // Если видео уже загружается или показывается - не трогаем
        if (!isNewVideo) {
          // Видео уже загружено/загружается, ничего не делаем
        } else {
          // Новое видео - загружаем
          // Очищаем обработчики
          videoEl.oncanplaythrough = null;
          videoEl.onerror = null;
          videoEl.onended = null;

          // Показываем обложку пока видео загружается (после анимации, если она есть)
          if (coverEl && !deferCoverSrcUpdate) {
            applyCoverSrc();
          }
          videoEl.style.display = 'none';
          videoEl.pause();

          // Сохраняем URL для сравнения
          const videoUrl = trackInfo.videoUrl;
          videoEl.dataset.videoUrl = videoUrl;
          videoEl.dataset.videoShown = 'false';

          // Загружаем видео через Rust proxy (полностью, потом показываем)
          invoke('proxy_video', { videoUrl })
            .then(dataUrl => {
              // Проверяем актуальность
              if (videoEl.dataset.videoUrl !== videoUrl) return;

              // Устанавливаем видео
              videoEl.src = dataUrl;
              videoEl.loop = true;
              videoEl.muted = true;
              videoEl.playsInline = true;

              videoEl.oncanplaythrough = () => {
                if (videoEl.dataset.videoUrl !== videoUrl) return;
                if (videoEl.dataset.videoShown !== 'true') {
                  videoEl.dataset.videoShown = 'true';
                  if (coverEl) coverEl.style.display = 'none';
                  videoEl.style.display = 'block';
                  videoEl.play().catch(() => {
                    if (coverEl) coverEl.style.display = 'block';
                    videoEl.style.display = 'none';
                  });
                }
              };

              // Игнорируем ошибки GStreamer после показа видео
              videoEl.onerror = () => {
                if (videoEl.dataset.videoShown !== 'true') {
                  videoEl.style.display = 'none';
                  videoEl.dataset.videoUrl = '';
                  if (coverEl) {
                    coverEl.style.display = 'block';
                    coverEl.src = resolveCoverUrl(trackInfo.cover, trackInfo.station || currentStation);
                  }
                }
                // После показа - игнорируем ошибки
              };

              videoEl.load();
            })
            .catch(() => {
              // Ошибка проксирования - показываем обложку
              videoEl.style.display = 'none';
              videoEl.dataset.videoUrl = '';
              if (coverEl) {
                coverEl.style.display = 'block';
                coverEl.src = resolveCoverUrl(trackInfo.cover, trackInfo.station || currentStation);
              }
            });
        }
      } else {
        // Нет видео, показываем обложку
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.dataset.videoUrl = '';
        videoEl.style.display = 'none';
        if (coverEl && !deferCoverSrcUpdate) {
          applyCoverSrc();
        }
      }
    } else if (coverEl && !deferCoverSrcUpdate) {
      applyCoverSrc();
    }

    // Обновляем следующий трек
    const hasNext = Boolean(trackInfo.nextTitle || trackInfo.nextArtist);
    if (nextTrackEl) nextTrackEl.style.display = hasNext ? 'block' : 'none';
    if (nextTitleEl) nextTitleEl.textContent = trackInfo.nextTitle || '';
    if (nextArtistEl) nextArtistEl.textContent = trackInfo.nextArtist || '';

    // Обновляем статус воспроизведения
    if (equaliser) {
      const status = getPlaybackStatus();
      if (status === 'buffering' || status === 'reconnecting') {
        equaliser.style.display = 'none';
      } else if (trackInfo.isPlaying) {
        equaliser.style.display = 'flex';
      } else {
        equaliser.style.display = 'none';
      }
    }

    currentTrackInfo = trackInfo;
    updateMediaSessionMetadata(trackInfo);
  } else {
    // Скрываем контейнер если нет информации
    container.style.display = 'none';
  }
}

// Переключение воспроизведения через кнопку текущей композиции
window.toggleCurrentTrackPlay = function() {
  if (audio && currentStation) {
    const shouldResume = audio.paused || Boolean(audio.dataset.resumeSrc);
    if (shouldResume) {
      resumeStreamPlayback({ audio, hlsPlayer }).catch((err) => {
        console.error('❌ Ошибка воспроизведения:', err);
      });
    } else {
      pauseStreamPlayback({ audio, hlsPlayer });
      pauseBackgroundVideo();
    }
  } else if (currentTrackInfo.station) {
    // Если есть станция в информации о треке, запускаем её
    const realIndex = stations.findIndex(s => s.id === currentTrackInfo.station.id);
    if (realIndex >= 0) {
      playStation(realIndex);
    }
  }
};

// Получение текущей композиции (AMG или 101.ru)
async function fetchCurrentTrackFromAMG() {
  if (!currentStation) return;

  // Получаем станцию из кэша
  const station = stationById.get(currentStation.id) || stations.find(s => s.id === currentStation.id) || currentStation;

  // Критическая проверка: убеждаемся, что это правильная станция
  if (!station || station.id !== currentStation.id) {
    return;
  }

  // === Обработка 101.ru станций ===
  if (station.source === 'ru101' || station.id?.startsWith('ru101_')) {
    try {
      // Вызываем Rust функцию для получения метаданных
      const updatedStation = await invoke('update_station_metadata', { station });

      // Проверяем, что станция не изменилась
      if (currentStation.id !== station.id) {
        return;
      }

      // stop_at_ms приходит как Unix timestamp в миллисекундах
      const stopAtMs = updatedStation.stop_at_ms || null;

      const trackInfo = {
        title: updatedStation.current_track || station.name,
        artist: updatedStation.current_artist || 'Прямой эфир',
        cover: resolveCoverUrl(
          (updatedStation.artwork_url && updatedStation.artwork_url.length > 5 ? updatedStation.artwork_url : null)
            || (updatedStation.logo && updatedStation.logo.length > 5 ? updatedStation.logo : null),
          station
        ),
        station: station,
        isPlaying: audio && !audio.paused,
        listeners: updatedStation.listeners || null,
        timeText: '',
        nextTitle: '',
        nextArtist: '',
        stopAtMs: stopAtMs,
        videoNow: '',
        videoUrl: ''
      };

      const newTrackKey = `${trackInfo.artist} - ${trackInfo.title}`.trim();
      const oldTrackKey = `${currentTrackInfo.artist} - ${currentTrackInfo.title}`.trim();
      const withAnimation = newTrackKey && newTrackKey !== oldTrackKey;
      updateCurrentTrackDisplay(trackInfo, withAnimation);
      startTrackCountdown(stopAtMs);
      // Используем время окончания трека для следующего опроса, или 15 секунд
      scheduleMetadataPoll(stopAtMs);
      await persistLastStation(station, { title: trackInfo.title, artist: trackInfo.artist, cover: trackInfo.cover });
      return;
    } catch (error) {
      // Игнорируем ошибки получения метаданных
    }
  }

  // === Обработка AMG станций ===
  if (isAmgStation(station)) {
    if (AMG_BACKEND === 'volna' && volnaWS.isConnected()) {
      return;
    }

    const amgKey = getAmgStationKey(station);
    if (amgKey) {
      try {
        const requestType = !currentTrackInfo?.title || currentTrackInfo.station?.id !== station.id
          ? 'startplay'
          : 'l';
        const metadata = await fetchAmgTrackMetadata(station, requestType);
        if (metadata) {
          const currentStationCheck = stationById.get(currentStation.id) || stations.find(s => s.id === currentStation.id);
          const checkKey = getAmgStationKey(currentStationCheck);
          if (!currentStationCheck || currentStationCheck.id !== station.id || checkKey !== amgKey) {
            return;
          }

          if (metadata.artworkUrl) {
            if (currentStationCheck.id === station.id && checkKey === amgKey) {
              currentStationCheck.logo = metadata.artworkUrl;
              currentStationCheck.artwork_url = metadata.artworkUrl;
            }
          }
          const verifiedStation = currentStationCheck || station;
          const trackInfo = {
            title: metadata.title,
            artist: metadata.artist,
            cover: metadata.cover,
            station: verifiedStation,
            isPlaying: audio && !audio.paused,
            listeners: metadata.listeners,
            timeText: '',
            nextTitle: metadata.nextTitle,
            nextArtist: metadata.nextArtist,
            stopAtMs: metadata.stopAtMs,
            videoNow: metadata.videoNow,
            videoUrl: metadata.videoUrl
          };

          const newTrackKey = `${trackInfo.artist} - ${trackInfo.title}`.trim();
          const oldTrackKey = `${currentTrackInfo.artist} - ${currentTrackInfo.title}`.trim();
          const withAnimation = newTrackKey && newTrackKey !== oldTrackKey;
          scheduleTrackDisplaySync({
            startAtMs: metadata.startAtMs,
            apply: () => {
              updateCurrentTrackDisplay(trackInfo, withAnimation);
              startTrackCountdown(metadata.stopAtMs);
              scheduleMetadataPoll(metadata.stopAtMs);
              void persistLastStation(verifiedStation, metadata);
            }
          });
          return;
        }
      } catch (error) {
        // Игнорируем ошибки получения метаданных AMG
      }
    }
  }

  const trackInfo = {
    title: currentStation ? currentStation.name : '',
    artist: currentStation ? 'Прямой эфир' : '',
    cover: resolveCoverUrl(currentStation?.logo, currentStation),
    station: currentStation,
    isPlaying: audio && !audio.paused,
    listeners: null,
    timeText: '',
    nextTitle: '',
    nextArtist: '',
    stopAtMs: null,
    videoNow: '',
    videoUrl: ''
  };

  updateCurrentTrackDisplay(trackInfo, !currentTrackInfo.title || currentTrackInfo.title === 'Выберите станцию');
  startTrackCountdown(null);
  scheduleMetadataPoll(null);
  updateWindowTitle(currentStation ? currentStation.name : '');
}

// Воспроизведение станции по ID (ищет во всех источниках)
window.playStationById = async function(stationId) {
  // Ищем станцию в разных источниках
  let station = stations.find(s => s.id === stationId)
    || window.favoriteStationsData?.find(s => s.id === stationId)
    || stationById.get(stationId)
    || amgStationsCache.find(s => s.id === stationId)
    || ru101StationsCache.find(s => s.id === stationId);

  if (!station) return;

  // Находим индекс в stations для совместимости
  const index = stations.findIndex(s => s.id === stationId);

  // Если станции нет в текущем списке stations, добавляем её временно
  if (index === -1) {
    stations.push(station);
  }

  const actualIndex = index === -1 ? stations.length - 1 : index;
  await playStation(actualIndex);
};

// Воспроизведение станции по индексу
window.playStation = async function(index) {
  if (index < 0 || index >= stations.length) return;

  const station = stations[index];
  updateWindowTitle(station.name);
  updatePlayerStationBar(station);

  // Останавливаем предыдущую станцию
  cancelPendingTrackDisplay();
  resetAudio();
  if (metadataPollTimeout) {
    clearTimeout(metadataPollTimeout);
    metadataPollTimeout = null;
  }
  if (trackCountdownTimer) {
    clearInterval(trackCountdownTimer);
    trackCountdownTimer = null;
  }

  // Создаем новый аудио элемент
  audio = new Audio();
  bindPlaybackAudio(audio);
  applyPlaybackVolume(volumeSlider ? volumeSlider.value : 50);

  const playbackGen = bumpPlaybackGeneration();
  setPlaybackStatus('buffering', playbackGen);
  bindPlaybackMedia(audio, {
    generation: playbackGen,
    userPaused: () => Boolean(audio?.paused),
    onFatalError: () => {
      handleStreamFailure({ reason: 'audio-error' });
    }
  });

  let volnaPlayData = null;
  if (AMG_BACKEND === 'volna' && isAmgStation(station)) {
    const amgKey = getAmgStationKey(station);
    if (amgKey) {
      try {
        const wsMessage = await volnaWS.playStation(amgKey);
        volnaPlayData = wsMessage?.data || null;
        if (volnaPlayData) {
          applyVolnaStreamsToStation(station, volnaPlayData);
          const indexed = stationById.get(station.id);
          if (indexed && indexed !== station) {
            applyVolnaStreamsToStation(indexed, volnaPlayData);
          }
        }
      } catch (wsError) {
        console.warn('Volna WS недоступен, используем каталог/fallback:', wsError.message);
      }
    }
  }

  // Устанавливаем источник в зависимости от доступных потоков
  let streamUrl = null;
  let streamKind = 'native';
  let fallbackOptions = null;
  const pref = getStationStreamPref(station.id);
  const internetPref = { format_id: pref.format_id, region_id: null };

  if (AMG_BACKEND === 'volna' && isAmgStation(station) && station.streamOptions?.length) {
    const resolved = resolveActiveStream(station, internetPref, legacyStreamingMode);
    if (resolved.option) {
      streamUrl = resolved.option.url;
      streamKind = resolved.option.kind;
      fallbackOptions = resolved.options;
      activeStreamFormatId = resolved.formatId;
      applyLegacyStreamFields(station, resolved.options, resolved.option);
      const indexed = stationById.get(station.id);
      if (indexed && indexed !== station) {
        indexed.streamOptions = station.streamOptions;
        applyLegacyStreamFields(indexed, resolved.options, resolved.option);
      }
      if (resolved.formatId && resolved.formatId !== pref.format_id) {
        await saveStreamPreference(station.id, resolved.formatId);
      }
    }
  }

  if (!streamUrl) {
    const isHlsMode = legacyStreamingMode === 'hls' && (station.stream_hls || station.streamHls);
    if (isHlsMode) {
      streamUrl = station.stream_hls || station.streamHls;
      streamKind = 'hls';
    } else {
      streamUrl = station.stream_url || station.streamUrl;
      streamKind = 'native';
    }
    activeStreamFormatId = isHlsMode ? 'hls' : 'mp3';
  }

  // Если URL потока пустой (например, для 101.ru), получаем его через API
  if (!streamUrl && station.source === 'ru101') {
    try {
      streamUrl = await invoke('get_stream_url', { station });
      station.stream_url = streamUrl;
    } catch (error) {
      console.error('❌ Ошибка получения URL потока:', error);
      return;
    }
  }

  if (!streamUrl) {
    console.error('❌ Нет URL потока для станции:', station.name, station);
    return;
  }

  currentStation = station;
  showStationPlaybackShell(station, { withAnimation: false });

  const onFatalError = (info) => {
    handleStreamFailure(info || { reason: 'stream-fatal' });
  };

  armStreamWatchdog({
    generation: playbackGen,
    audio,
    hlsPlayer,
    station,
    url: streamUrl,
    kind: streamKind,
    formatId: activeStreamFormatId,
    options: fallbackOptions || station.streamOptions || [],
    setHlsPlayer: (player) => {
      hlsPlayer = player;
    },
    onFormatChanged: async (formatId) => {
      activeStreamFormatId = formatId;
      await saveStreamPreference(station.id, formatId);
      updateStreamSelectorUI(station, activeStreamFormatId);
    }
  });

  const playback = await playStream({
    url: streamUrl,
    kind: streamKind,
    audio,
    hlsPlayer,
    station,
    fallbackOptions,
    onFatalError,
    metadata: {
      title: 'Прямой эфир',
      artist: station.name,
      artworkUrl: station.logo || station.image || station.cover || undefined
    }
  });
  hlsPlayer = playback.hlsPlayer;
  patchStreamWatchdog({ hlsPlayer: playback.hlsPlayer });
  // EQ после src/attachMedia - иначе AAC + crossOrigin/ранний MES даёт тишину
  if (!(await isAndroid())) {
    ensureEqAttached();
  } else {
    setPlaybackStatus('playing', playbackGen);
  }

  // Обновляем информацию о текущей композиции
  if (volnaPlayData && AMG_BACKEND === 'volna') {
    await applyVolnaTrackMetadata(volnaPlayData, station, {
      withAnimation: true,
      isStationStart: true
    });
  } else {
    fetchCurrentTrackFromAMG();
  }

  // Добавляем обработчики событий аудио
  audio.addEventListener('play', () => {
    updateTrackPlayingState(true);
  });

  audio.addEventListener('pause', () => {
    updateTrackPlayingState(false);
  });

  // Обновляем UI
  renderStations();
  updateStreamSelectorUI(station, activeStreamFormatId);

  // Запоминаем время смены станции (чтобы не показывать уведомление о песне сразу после)
  stationChangedAt = Date.now();

  // Показываем уведомление о смене станции
  showStationNotification(station);

  // Воспроизводим сразу только если hls.js не управляет воспроизведением
  if (!playback.usesHlsJs) {
    audio.play().catch(err => {
      console.error('❌ Ошибка воспроизведения:', err, 'URL:', streamUrl);
      handleStreamFailure({ reason: 'play-rejected' });
    });
  }

  // Обновляем текущий трек
  updateCurrentTrack();

  // Сохраняем последнюю станцию
  persistLastStation(station, null);
}

// Обновление текущего трека из ICY метаданных
function updateCurrentTrack() {
  if (!audio || !currentStation) return;

  // Для 101.ru метаданные получаются через Rust API, пропускаем ICY
  if (currentStation.source === 'ru101' || currentStation.id?.startsWith('ru101_')) {
    return;
  }

  // Пытаемся получить ICY метаданные
  fetch(currentStation.stream_url || currentStation.streamUrl, {
    method: 'HEAD',
    headers: {
      'Icy-MetaData': '1'
    }
  }).catch(() => {});

  // Периодически обновляем трек (каждые 5 секунд)
  const trackInterval = setInterval(() => {
    if (!audio || !currentStation || audio.paused) {
      clearInterval(trackInterval);
      return;
    }

    // Для 101.ru пропускаем ICY
    if (currentStation.source === 'ru101' || currentStation.id?.startsWith('ru101_')) {
      clearInterval(trackInterval);
      return;
    }

    // Пытаемся получить метаданные через fetch
    fetch(currentStation.stream_url || currentStation.streamUrl, {
      method: 'GET',
      headers: {
        'Icy-MetaData': '1',
        'Range': 'bytes=0-8192'
      }
    }).then(response => {
      if (response.headers.get('icy-metaint')) {
        // Метаданные доступны, но для полного парсинга нужен более сложный код
        // Пока просто обновляем статус
        const stationItem = document.querySelector(`[data-station-id="${currentStation.id}"]`);
        if (stationItem) {
          const trackElement = stationItem.querySelector('.station-track');
          if (trackElement) {
            trackElement.textContent = 'Прямой эфир';
          }
        }
      }
    }).catch(() => {
      // Игнорируем ошибки
    });
  }, 5000);
}

let volumeSlider = null;
let volumeValue = null;

// Загрузка настроек при старте
async function loadSettings() {
  try {
    const settings = await invoke('get_settings');

    // Загружаем режим стриминга
    if (settings.streaming_mode && (settings.streaming_mode === 'mp3' || settings.streaming_mode === 'hls')) {
      legacyStreamingMode = settings.streaming_mode;
    }

    await loadStreamPreferencesFromSettings();
    updateStreamSelectorUI(currentStation, activeStreamFormatId);

    // Устанавливаем громкость
    if (volumeSlider && volumeValue && settings.volume !== undefined) {
      volumeSlider.value = settings.volume;
      volumeValue.textContent = `${settings.volume}%`;
      applyPlaybackVolume(settings.volume);
    }

    loadEqFromSettings(settings);

    // Загружаем избранные станции (теперь это полные объекты RadioStation)
    if (settings.favorite_stations && Array.isArray(settings.favorite_stations)) {
      const favoritesMigrated = migrateFavorites(settings);
      favoriteStations = settings.favorite_stations.map(station => station.id);
      window.favoriteStationsData = settings.favorite_stations;
      rehydrateFavorites();

      if (favoritesMigrated) {
        try {
          await invoke('save_settings', { settings });
        } catch (error) {
          console.error('❌ Ошибка сохранения миграции избранных:', error);
        }
      }
    } else {
      favoriteStations = [];
      window.favoriteStationsData = [];
    }

    // Определяем начальную вкладку на основе последней станции
    const lastStationId = settings.last_station_id;
    if (lastStationId) {
      const isInFavorites = favoriteStations.includes(lastStationId);

      if (isInFavorites) {
        switchTab('favorites');
      } else if (lastStationId.startsWith('amg_')) {
        switchTab('amg');
      } else if (lastStationId.startsWith('ru101_')) {
        switchTab('ru101');
      }
    } else if (favoriteStations.length === 0) {
      // Первый запуск: нет сохранённой станции и нет избранных — показываем AMG
      switchTab('amg');
    }

    // Восстанавливаем последнюю станцию (автовоспроизведение)
    if (!hasAutoPlayedLastStation && stations.length > 0) {
      const stationIndex = findLastStationIndex(settings);
      if (stationIndex !== -1) {
        hasAutoPlayedLastStation = true;
        playStation(stationIndex);
      }
    }

    if (!hasAutoPlayedLastStation && settings.last_station_name) {
      const stationName = settings.last_station_name;
      const trackInfo = {
        title: settings.last_track_title || 'Загрузка...',
        artist: settings.last_track_artist || '',
        cover: resolveCoverUrl(settings.last_track_cover || currentTrackInfo.cover, trackInfo.station),
        station: {
          id: settings.last_station_id || 'last_station',
          name: stationName,
          stream_url: settings.last_station_stream_url || ''
        },
        isPlaying: false,
        listeners: null,
        timeText: '',
        nextTitle: '',
        nextArtist: '',
        stopAtMs: null,
        videoNow: settings.last_track_video_url ? 'yes' : '',
        videoUrl: settings.last_track_video_url || ''
      };
      updateCurrentTrackDisplay(trackInfo, false);
      updatePlayerStationBar(trackInfo.station);
      updateWindowTitle(stationName);
    }

    if (AMG_BACKEND === 'volna') {
      const lastKey = lastStationId?.startsWith('amg_')
        ? lastStationId.slice(4)
        : 0;
      volnaWS.connect({ stationId: lastKey || 0, wasPlaying: false });
    }

    return settings;
  } catch (error) {
    console.error('❌ Ошибка загрузки настроек:', error);
    favoriteStations = []; // Инициализируем пустым массивом при ошибке
    return null;
  }
}

// Инициализация элементов после загрузки DOM
async function initControls() {
  volumeSlider = document.getElementById('volumeSlider');
  volumeValue = document.getElementById('volumeValue');

  if (volumeSlider) {
    volumeSlider.addEventListener('input', async (e) => {
      const volume = parseInt(e.target.value);
      if (volumeValue) {
        volumeValue.textContent = `${volume}%`;
      }
      applyPlaybackVolume(volume);

      // Сохраняем громкость
      try {
        await invoke('set_volume', { volume });
      } catch (error) {
        console.error('Ошибка сохранения громкости:', error);
      }
    });
  }
}

// Переменная для поиска
let searchQuery = '';
// Кэш станций для поиска (чтобы асинхронные операции не сбивали фильтр)
let ru101StationsCache = [];
let amgStationsCache = [];
const SEARCHABLE_TABS = ['ru101', 'amg'];
// Таймстамп последнего обновления 101.ru (для ограничения обновлений)
let ru101LastUpdate = 0;
const RU101_UPDATE_INTERVAL = 5 * 60 * 1000; // 5 минут

// Переключение вкладок и источников
window.switchTab = function(tab) {
  currentTab = tab;

  // Обновляем активную кнопку
  document.querySelectorAll('.tab-button').forEach(btn => {
    if (btn.dataset.tab === tab) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });

  // Закрываем настройки при переключении вкладок
  const stationsList = document.getElementById('stationsList');
  const settingsPage = document.getElementById('settingsPage');
  const settingsButton = document.getElementById('settingsButton');
  const searchContainer = document.getElementById('searchContainer');
  const searchInput = document.getElementById('searchInput');

  if (stationsList) stationsList.style.display = '';
  if (settingsPage) settingsPage.style.display = 'none';
  if (settingsButton) settingsButton.classList.remove('active');

  // Показываем/скрываем поиск для AMG и 101.ru
  if (searchContainer) {
    if (SEARCHABLE_TABS.includes(tab)) {
      searchContainer.classList.add('visible');
    } else {
      searchContainer.classList.remove('visible');
      if (searchInput) searchInput.value = '';
      searchQuery = '';
    }
  }

  // Если переключаемся на источник, загружаем его станции
  if (tab !== 'favorites') {
    loadSourceStations(tab);
  } else {
    // Перерисовываем станции
    renderStations();

    // Обновляем отображение текущей композиции только если есть активная станция
    if (currentStation) {
      fetchCurrentTrackFromAMG();
    }
  }
}

// Загрузка станций из источника
function loadSourceStations(sourceType) {
  const sourceInstance = RadioSourceFactory.createSource(sourceType);
  currentSource = sourceInstance;

  const list = document.getElementById('stationsList');
  if (list) {
    list.innerHTML = '<div class="loading">Загрузка радиостанций...</div>';
  }

  // Кэш подгружаем асинхронно
  invoke('get_cached_stations', { source: sourceType })
    .then((sourceStations) => {
      if (sourceStations && sourceStations.length > 0) {
        if (sourceType === 'amg' && !isAmgCacheValid(sourceStations)) {
          return;
        }
        stations = sourceStations;
        indexStations(stations);
        if (sourceType === 'ru101' || sourceType === 'amg') {
          updateStationsCacheForTab(sourceType, stations);
        }
        renderStations();
      }
    })
    .catch(() => {});

  // Для 101.ru проверяем интервал обновления (не чаще 5 минут)
  if (sourceType === 'ru101') {
    const now = Date.now();
    if (now - ru101LastUpdate < RU101_UPDATE_INTERVAL && ru101StationsCache.length > 0) {
      stations = ru101StationsCache;
      renderStations();
      return;
    }
  }
  scheduleStationsRefresh(sourceType, sourceInstance);
}

// Фоновая загрузка свежих станций (незаметно для пользователя)
async function updateStationsInBackground(sourceType, sourceInstance) {
  try {
    const freshStations = await (sourceInstance || currentSource).parseStations();

    if (freshStations && freshStations.length > 0) {
      const currentSlugs = new Map();
      stations.forEach(s => {
        if (s.id && s.station_slug) {
          currentSlugs.set(s.id, s.station_slug);
        }
      });

      indexStations(freshStations);

      freshStations.forEach(station => {
        if (station.id && currentSlugs.has(station.id)) {
          const savedSlug = currentSlugs.get(station.id);
          if (station.station_slug !== savedSlug &&
              (savedSlug.includes('_') || savedSlug.length > station.station_slug?.length)) {
            station.station_slug = savedSlug;
            station.meta_key = savedSlug;
            const indexed = stationById.get(station.id);
            if (indexed) {
              indexed.station_slug = savedSlug;
              indexed.meta_key = savedSlug;
            }
          }
        }
      });

      if (currentTab === sourceType) {
        stations = freshStations;
        if (sourceType === 'ru101' || sourceType === 'amg') {
          updateStationsCacheForTab(sourceType, freshStations);
        }
        rehydrateFavorites();
        renderStations();
      }
    }
  } catch (error) {
    // Игнорируем ошибки фонового обновления
  }
}

// Переключение избранного
window.toggleFavorite = async function(stationId) {
  try {
    const isNowFavorite = await invoke('toggle_favorite_station', { stationId });

    let stationData = null;
    if (currentTab === 'favorites') {
      stationData = window.favoriteStationsData?.find(s => s.id === stationId);
    } else {
      stationData = stations.find(s => s.id === stationId)
        || stationById.get(stationId)
        || (currentStation?.id === stationId ? currentStation : null);
    }

    if (!stationData) return;

    if (isNowFavorite) {
      const key = getStationKey(stationData);
      if (!window.favoriteStationsData) window.favoriteStationsData = [];
      window.favoriteStationsData = window.favoriteStationsData.filter(s => getStationKey(s) !== key);
      favoriteStations = favoriteStations.filter(id => {
        const station = stationById.get(id) || window.favoriteStationsData.find(s => s.id === id);
        return getStationKey(station) !== key;
      });

      favoriteStations.push(stationId);
      window.favoriteStationsData.push(stationData);
    } else {
      favoriteStations = favoriteStations.filter(id => id !== stationId);
      if (window.favoriteStationsData) {
        window.favoriteStationsData = window.favoriteStationsData.filter(s => s.id !== stationId);
      }
    }

    renderStations();

    if (currentStation?.id === stationId) {
      updatePlayerStationBar(currentStation);
    }

    if (window.favoriteStationsData) {
      const deduped = dedupeStations(window.favoriteStationsData);
      if (deduped.length !== window.favoriteStationsData.length) {
        window.favoriteStationsData = deduped;
        favoriteStations = deduped.map(s => s.id);
        try {
          const settings = await invoke('get_settings');
          settings.favorite_stations = deduped;
          await invoke('save_settings', { settings });
        } catch (e) {
          console.error('❌ Ошибка сохранения:', e);
        }
      }
    }
  } catch (error) {
    console.error('Ошибка изменения избранного:', error);
  }
};

// 1. При нажатии мыши (mousedown)
window.handleDragStart = function(e, stationId) {
  if (currentTab !== 'favorites') return;
  if (e.target.closest('.favorite-button')) return; // Не начинаем drag при клике на кнопку

  const stationItem = e.target.closest('.station-item');
  if (!stationItem) return;

  // Сохраняем ссылку на исходный элемент (НЕ клонируем!)
  dragState.element = stationItem;

  // Запоминаем начальную позицию мыши
  dragState.startX = e.clientX;
  dragState.startY = e.clientY;

  // Вычисляем смещение относительно элемента
  const rect = stationItem.getBoundingClientRect();
  dragState.offsetX = e.clientX - rect.left;
  dragState.offsetY = e.clientY - rect.top;

  // Добавляем глобальные обработчики
  document.addEventListener('mousemove', handleDragMove);
  document.addEventListener('mouseup', handleDragEnd);

  // Запускаем таймер для задержки перед началом drag
  dragState.startTimer = setTimeout(() => {
    if (dragState.element && !dragState.isActive) {
      startDragging(e);
    }
  }, 500); // 0.5 секунды задержка
};

// Начало drag после задержки
function startDragging(e) {
  dragState.isActive = true;

  // Создаем визуальный клон для drag
  createDragClone();

  // Только после создания клона скрываем исходный элемент
  dragState.element.style.opacity = '0';
  dragState.element.style.pointerEvents = 'none';

  // Создаем индикатор вставки
  createInsertIndicator();

  // Предотвращаем выделение текста
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'grabbing';

  // Обновляем позиции
  handleDragMove(e);
}

// Создание визуального клона элемента
function createDragClone() {
  dragState.clone = dragState.element.cloneNode(true);
  dragState.clone.classList.add('drag-clone');
  dragState.clone.classList.remove('dragging', 'active');

  // Устанавливаем фиксированную ширину и высоту
  const rect = dragState.element.getBoundingClientRect();
  dragState.clone.style.width = rect.width + 'px';
  dragState.clone.style.height = rect.height + 'px';
  dragState.clone.style.position = 'fixed';
  dragState.clone.style.pointerEvents = 'none';
  dragState.clone.style.zIndex = '10000';
  dragState.clone.style.opacity = '0.95';
  dragState.clone.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.4)';
  dragState.clone.style.transform = 'scale(1.03)';
  dragState.clone.style.transition = 'none';

  // Позиционируем клон точно на месте исходного элемента
  dragState.clone.style.left = rect.left + 'px';
  dragState.clone.style.top = rect.top + 'px';

  document.body.appendChild(dragState.clone);
}

// Создание placeholder для места вставки
function createInsertIndicator() {
  dragState.insertIndicator = document.createElement('div');
  dragState.insertIndicator.className = 'drag-insert-placeholder';
  dragState.insertIndicator.style.display = 'none';
  document.getElementById('stationsList').appendChild(dragState.insertIndicator);
}

// 2. При движении мыши (mousemove)
function handleDragMove(e) {
  // Если drag еще не активен, проверяем, не сдвинулась ли мышь слишком далеко
  if (!dragState.isActive) {
    if (dragState.startTimer && dragState.element) {
      const deltaX = Math.abs(e.clientX - dragState.startX);
      const deltaY = Math.abs(e.clientY - dragState.startY);

      // Если мышь сдвинулась больше чем на 5px, отменяем drag
      if (deltaX > 5 || deltaY > 5) {
        clearTimeout(dragState.startTimer);
        dragState.startTimer = null;
        cleanupDrag();
        return;
      }
    }
    return; // Не обрабатываем движение до начала drag
  }

  // Если drag активен, но нет клона - выходим
  if (!dragState.clone || !dragState.element) {
    return;
  }

  // Двигаем клон элемента за мышкой
  dragState.clone.style.left = (e.clientX - dragState.offsetX) + 'px';
  dragState.clone.style.top = (e.clientY - dragState.offsetY) + 'px';

  // Проверяем, над каким элементом находится курсор и показываем индикатор
  updateInsertIndicator(e);
}

// Обновление placeholder для места вставки
function updateInsertIndicator(e) {
  if (!dragState.insertIndicator || !dragState.element) return;

  const stationItem = document.elementFromPoint(e.clientX, e.clientY)?.closest('.station-item');

  // Если не над элементом или над самим перетаскиваемым элементом, скрываем placeholder
  if (!stationItem || stationItem === dragState.element) {
    dragState.insertIndicator.style.display = 'none';
    dragState.lastTargetElement = null;
    dragState.lastInsertAbove = null;
    return;
  }

  const rect = stationItem.getBoundingClientRect();
  const y = e.clientY - rect.top;
  const midpoint = rect.height / 2;

  // Добавляем threshold от краев элемента (10% от высоты)
  const edgeThreshold = rect.height * 0.1;
  const isNearTop = y < edgeThreshold;
  const isNearBottom = y > rect.height - edgeThreshold;

  // Определяем, вставляем ли мы выше или ниже элемента
  let insertAbove = y < midpoint;

  // Hysteresis: если мы над тем же элементом, проверяем, не изменилась ли позиция слишком мало
  if (stationItem === dragState.lastTargetElement && dragState.lastInsertAbove !== null) {
    const distanceFromMidpoint = Math.abs(y - midpoint);

    // Если мы близко к центру и позиция не изменилась, сохраняем предыдущее решение
    if (distanceFromMidpoint < dragState.hysteresisThreshold) {
      insertAbove = dragState.lastInsertAbove;
    }
  }

  // Не позволяем вставку слишком близко к краям (если не указано явно)
  if (isNearTop && !isNearBottom) {
    insertAbove = true;  // Принудительно вставляем выше
  } else if (isNearBottom && !isNearTop) {
    insertAbove = false; // Принудительно вставляем ниже
  }

  // Если позиция не изменилась, не обновляем DOM
  if (stationItem === dragState.lastTargetElement && insertAbove === dragState.lastInsertAbove) {
    return;
  }

  // Запоминаем текущую позицию для hysteresis
  dragState.lastTargetElement = stationItem;
  dragState.lastInsertAbove = insertAbove;

  // Показываем placeholder
  dragState.insertIndicator.style.display = 'block';
  dragState.insertIndicator.style.width = stationItem.offsetWidth + 'px';

  // Вставляем placeholder в DOM перед или после целевого элемента
  if (insertAbove) {
    // Вставляем перед целевым элементом
    stationItem.parentNode.insertBefore(dragState.insertIndicator, stationItem);
  } else {
    // Вставляем после целевого элемента
    if (stationItem.nextSibling) {
      stationItem.parentNode.insertBefore(dragState.insertIndicator, stationItem.nextSibling);
    } else {
      stationItem.parentNode.appendChild(dragState.insertIndicator);
    }
  }
}

// 3. При отпускании мыши (mouseup)
function handleDragEnd(e) {
  // Отменяем таймер, если drag еще не начался
  if (dragState.startTimer) {
    clearTimeout(dragState.startTimer);
    dragState.startTimer = null;
  }

  // Если drag не был активен, просто очищаем
  if (!dragState.isActive) {
    cleanupDrag();
    return;
  }

  // Находим финальную позицию в списке на основе placeholder
  let targetStationItem = null;
  let insertIndex = -1;

  // Если placeholder виден, используем его позицию
  if (dragState.insertIndicator && dragState.insertIndicator.style.display === 'block' && dragState.insertIndicator.parentNode) {
    // Находим элемент рядом с placeholder
    const placeholderNext = dragState.insertIndicator.nextElementSibling;
    const placeholderPrev = dragState.insertIndicator.previousElementSibling;

    if (placeholderNext && placeholderNext.classList.contains('station-item')) {
      targetStationItem = placeholderNext;
      const targetId = targetStationItem.dataset.stationId;
      insertIndex = favoriteStations.indexOf(targetId);
    } else if (placeholderPrev && placeholderPrev.classList.contains('station-item')) {
      targetStationItem = placeholderPrev;
      const targetId = targetStationItem.dataset.stationId;
      insertIndex = favoriteStations.indexOf(targetId) + 1;
    }
  }

  // Fallback: используем позицию мыши
  if (!targetStationItem || insertIndex === -1) {
    const stationItem = document.elementFromPoint(e.clientX, e.clientY)?.closest('.station-item');
    if (stationItem && stationItem !== dragState.element) {
      targetStationItem = stationItem;
      const targetId = targetStationItem.dataset.stationId;
      const targetIndex = favoriteStations.indexOf(targetId);

      const rect = targetStationItem.getBoundingClientRect();
      const y = e.clientY - rect.top;
      const midpoint = rect.height / 2;
      insertIndex = y < midpoint ? targetIndex : targetIndex + 1;
    }
  }

  if (targetStationItem && targetStationItem !== dragState.element) {
    const draggedId = dragState.element.dataset.stationId;
    const draggedIndex = favoriteStations.indexOf(draggedId);

    if (draggedIndex !== -1 && insertIndex !== -1 && draggedIndex !== insertIndex) {
      // Корректируем индекс, если перемещаем вниз
      let finalInsertIndex = insertIndex;
      if (draggedIndex < insertIndex) {
        finalInsertIndex = insertIndex - 1;
      }

      // Перемещаем в массиве ID
      favoriteStations.splice(draggedIndex, 1);
      favoriteStations.splice(finalInsertIndex, 0, draggedId);

      // Также переупорядочиваем полные данные
      const draggedDataIndex = window.favoriteStationsData?.findIndex(s => s.id === draggedId);
      if (draggedDataIndex !== undefined && draggedDataIndex >= 0) {
        const draggedData = window.favoriteStationsData.splice(draggedDataIndex, 1)[0];
        window.favoriteStationsData.splice(finalInsertIndex, 0, draggedData);
      }

      // Сохраняем новый порядок полных данных
      (async () => {
        try {
          const settings = await invoke('get_settings');
          settings.favorite_stations = window.favoriteStationsData || [];
          await invoke('save_settings', { settings });
        } catch (error) {
          console.error('❌ Ошибка сохранения порядка:', error);
        }
      })();

      renderStations();
    }
  }

  // Убираем визуальные эффекты
  cleanupDrag();
}

// Очистка состояния drag
function cleanupDrag() {
  // Восстанавливаем видимость исходного элемента
  if (dragState.element) {
    dragState.element.style.opacity = '';
    dragState.element.style.pointerEvents = '';
    dragState.element.classList.remove('dragging');
  }

  // Удаляем клон
  if (dragState.clone) {
    dragState.clone.remove();
    dragState.clone = null;
  }

  // Удаляем placeholder
  if (dragState.insertIndicator && dragState.insertIndicator.parentNode) {
    dragState.insertIndicator.remove();
    dragState.insertIndicator = null;
  }

  // Восстанавливаем стили
  document.body.style.userSelect = '';
  document.body.style.cursor = '';

  // Удаляем обработчики
  document.removeEventListener('mousemove', handleDragMove);
  document.removeEventListener('mouseup', handleDragEnd);

  // Сбрасываем состояние
  dragState.element = null;
  dragState.isActive = false;
  dragState.startTimer = null;
  // Сбрасываем hysteresis
  dragState.lastTargetElement = null;
  dragState.lastInsertAbove = null;
}

// Инициализация - ждем загрузки DOM
async function initApp() {
  initVolnaWebSocket();
  initControls();
  initMediaSession();

  await initPlaybackBackend({
    onAction: (action) => {
      if (action === 'next') playAdjacentFavorite(1);
      else if (action === 'previous') playAdjacentFavorite(-1);
    },
    onState: (state) => {
      if (!state) return;
      if (state.status === 'error') {
        console.warn('Native audio error:', state.error);
        setPlaybackStatus('error');
        return;
      }
      if (state.buffering || state.status === 'loading') {
        setPlaybackStatus('buffering');
      } else if (state.isPlaying || state.status === 'playing') {
        setPlaybackStatus('playing');
      } else if (state.status === 'idle') {
        // paused
      }
      if (navigator.mediaSession) {
        navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
      }
    }
  });

  await applyMobileUiGuards();

  // Инициализация вкладок
  document.querySelectorAll('.tab-button').forEach(btn => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
    });
  });

  // Инициализация поиска для AMG и 101.ru
  const searchInput = document.getElementById('searchInput');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderStations();
    });
  }

  // Инициализация кнопки обновления
  const refreshButton = document.getElementById('refreshButton');
  if (refreshButton) {
    refreshButton.addEventListener('click', () => {
      window.refreshStations();
    });
  }

  // Загружаем избранные станции сразу (они должны быть в кэше)
  if (favoriteStations.length > 0) {
    renderStations();
  }

  // Небольшая задержка, чтобы убедиться, что DOM готов
  setTimeout(() => {
    loadStations();
    if (currentStation) {
      updateStreamSelectorUI(currentStation, activeStreamFormatId);
    }
    // Устанавливаем заголовок по умолчанию, если станция не выбрана
    if (!currentStation) {
      updateWindowTitle('');
    }

    // Восстанавливаем layout и размер окна из настроек
    restoreLayoutAndSize();

    // Добавляем обработчик изменения размера окна
    setupWindowResizeHandler();
    initSettingsHandlers();
    initLayoutAndEqControls();
  }, 100);
}

async function refreshAppVersionLabel() {
  const el = document.getElementById('appVersion');
  if (!el) return;
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    const version = await getVersion();
    el.textContent = `Версия ${version}`;
  } catch {
    el.textContent = 'Версия —';
  }
}

function initLayoutAndEqControls() {
  getMediaProxyBase().catch(() => {});
  setEqPlaybackRestartHandler(async () => {
    if (!currentStation) {
      ensureEqAttached();
      return;
    }
    const index = stations.findIndex((item) => item.id === currentStation.id);
    if (index >= 0) {
      await playStation(index);
      return;
    }
    ensureEqAttached();
  });
  initEqPanelHandlers();
  const layoutBtn = document.getElementById('layoutToggleBtn');
  layoutBtn?.addEventListener('click', async () => {
    await toggleLayout();
  });
  applyLayoutClass(document.body.classList.contains('layout-horizontal') ? 'horizontal' : 'vertical');
}

// Восстановление layout + размера окна из настроек
async function restoreLayoutAndSize() {
  try {
    const settings = await invoke('get_settings');
    await restoreLayoutFromSettings(settings);
  } catch (error) {
    console.error('❌ Ошибка восстановления layout/размера окна:', error);
    applyLayoutClass('vertical');
  }
}

// Обработчик изменения размера окна с debounce
let resizeTimeout = null;
function setupWindowResizeHandler() {
  window.addEventListener('resize', () => {
    if (resizeTimeout) {
      clearTimeout(resizeTimeout);
    }
    resizeTimeout = setTimeout(async () => {
      try {
        if (shouldIgnoreResizeSave()) return;
        await persistCurrentLayoutSize();
      } catch (error) {
        console.error('❌ Ошибка сохранения размера окна:', error);
      }
    }, 500);
  });
}

// Показать уведомление о смене станции
async function showStationNotification(station) {
  if (await isAndroid()) return;
  try {
    const coverUrl = station.logo || station.cover || '';
    await invoke('show_track_notification', {
      title: station.name || 'Радиостанция',
      body: station.current_track || 'Прямой эфир',
      imageUrl: coverUrl || null,
      stationName: null,
      label: 'Переключение на',
      isStationNotification: true
    });
  } catch (error) {
    console.error('❌ Ошибка показа уведомления о станции:', error);
  }
}

// Показать уведомление о новой песне
async function showTrackNotification(title, artist, stationName, coverUrl) {
  if (await isAndroid()) return;
  try {
    // Не показываем уведомление о песне в течение 5 секунд после смены станции
    const timeSinceStationChange = Date.now() - stationChangedAt;
    if (timeSinceStationChange < 5000) return;

    await invoke('show_track_notification', {
      title: title || 'Неизвестный трек',
      body: artist || '',
      imageUrl: coverUrl || null,
      stationName: stationName || null,
      label: 'Далее в эфире',
      isStationNotification: false
    });
  } catch (error) {
    console.error('❌ Ошибка показа уведомления:', error);
  }
}

// Рендеринг страницы настроек
async function renderSettingsPage() {
  try {
    const settings = await invoke('get_settings');
    const toggle = document.getElementById('notificationsToggle');
    if (toggle) {
      toggle.checked = settings.show_notifications !== false;
    }
    const stationToggle = document.getElementById('stationNotificationsToggle');
    if (stationToggle) {
      stationToggle.checked = settings.show_station_notifications !== false;
    }
  } catch (error) {
    console.error('❌ Ошибка загрузки настроек:', error);
  }
}

// Инициализация обработчиков настроек
function initSettingsHandlers() {
  const toggle = document.getElementById('notificationsToggle');
  if (toggle) {
    toggle.addEventListener('change', async (e) => {
      try {
        await invoke('set_show_notifications', { show: e.target.checked });
      } catch (error) {
        console.error('❌ Ошибка сохранения настройки:', error);
      }
    });
  }

  const stationToggle = document.getElementById('stationNotificationsToggle');
  if (stationToggle) {
    stationToggle.addEventListener('change', async (e) => {
      try {
        await invoke('set_show_station_notifications', { show: e.target.checked });
      } catch (error) {
        console.error('❌ Ошибка сохранения настройки:', error);
      }
    });
  }

  // Обработчик кнопки настроек
  const settingsButton = document.getElementById('settingsButton');
  if (settingsButton) {
    settingsButton.addEventListener('click', () => {
      toggleSettingsPage();
    });
  }
}

// Переключение страницы настроек
function toggleSettingsPage() {
  const stationsList = document.getElementById('stationsList');
  const settingsPage = document.getElementById('settingsPage');
  const settingsButton = document.getElementById('settingsButton');
  const searchContainer = document.getElementById('searchContainer');

  if (!settingsPage || !stationsList) return;

  const isSettingsVisible = settingsPage.style.display !== 'none';

  if (isSettingsVisible) {
    // Закрываем настройки, показываем станции
    settingsPage.style.display = 'none';
    stationsList.style.display = '';
    if (settingsButton) settingsButton.classList.remove('active');
    if (searchContainer && currentTab === 'ru101') {
      searchContainer.classList.add('visible');
    }
  } else {
    // Открываем настройки, скрываем станции
    settingsPage.style.display = 'block';
    stationsList.style.display = 'none';
    if (settingsButton) settingsButton.classList.add('active');
    if (searchContainer) searchContainer.classList.remove('visible');
    renderSettingsPage();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}

// Периодически проверяем обновление станций (если их было мало)
setInterval(async () => {
  if (stations.length <= 3) {
    try {
      const newStations = await invoke('get_stations');
      if (newStations.length > stations.length) {
        stations = newStations;
        renderStations();
      }
    } catch (e) {
      // Игнорируем ошибки при периодической проверке
    }
  }
}, 2000);

// Функции для переключения режима стриминга
// Legacy toggle (скрыт в UI, оставлен для совместимости)
function updateStreamingModeUI() {
  updateStreamSelectorUI(currentStation, activeStreamFormatId);
}

window.toggleStreamingMode = async function() {
  legacyStreamingMode = legacyStreamingMode === 'mp3' ? 'hls' : 'mp3';
  try {
    await invoke('set_streaming_mode', { mode: legacyStreamingMode });
    if (currentStation && isAmgStation(currentStation)) {
      const pref = getStationStreamPref(currentStation.id);
      await saveStreamPreference(currentStation.id, legacyStreamingMode);
    }
    if (currentStation && audio && !audio.paused) {
      const currentIndex = stations.findIndex((item) => item.id === currentStation.id);
      if (currentIndex !== -1) {
        await playStation(currentIndex);
      }
    }
  } catch (error) {
    console.error('Ошибка сохранения режима стриминга:', error);
    legacyStreamingMode = legacyStreamingMode === 'mp3' ? 'hls' : 'mp3';
  }
  updateStreamSelectorUI(currentStation, activeStreamFormatId);
};

// Обработка закрытия окна (скрытие в трей) - будет реализовано позже
// getCurrent().onCloseRequested(async (event) => {
//   event.preventDefault();
//   await getCurrent().hide();
// }).catch(err => console.error('Ошибка обработки закрытия окна:', err));

// ========== About Modal ==========
window.closeAboutModal = function() {
  const modal = document.getElementById('aboutModal');
  if (modal) {
    modal.classList.remove('visible');
  }
};

window.showAboutModal = function() {
  const modal = document.getElementById('aboutModal');
  if (modal) {
    modal.classList.add('visible');
  }
  refreshAppVersionLabel();
};

// Слушаем событие от Rust для показа окна "О программе"
(async () => {
  try {
    await listen('show-about', () => {
      window.showAboutModal();
    });
  } catch (err) {
    console.error('Ошибка подписки на show-about:', err);
  }
})();

// Закрытие модального окна по Escape
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    window.closeAboutModal();
  }
});

/**
 * Скрыть desktop-only элементы на Android.
 */
async function applyMobileUiGuards() {
  if (!(await isAndroid())) return;

  document.body.classList.add('platform-android');

  const hideIds = [
    'layoutToggleBtn',
    'eqToggleBtn',
    'eqPanel',
    'updateSection'
  ];
  for (const id of hideIds) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }

  for (const id of ['notificationsToggle', 'stationNotificationsToggle']) {
    const el = document.getElementById(id);
    const item = el?.closest('.settings-item');
    if (item) item.style.display = 'none';
  }

  document.querySelectorAll('.eq-panel-wrap').forEach((el) => {
    el.style.display = 'none';
  });

  await bindAndroidOrientationLayout();
}

// ========== Auto-update (desktop only) ==========
async function isDesktop() {
  return isDesktopPlatform();
}

window.checkForUpdates = async function() {
  if (!(await isDesktop())) return;
  const btn = document.getElementById('checkUpdateBtn');
  const setStatus = (text, isError = false) => {
    const statusEl = document.getElementById('updateStatus');
    if (statusEl) {
      statusEl.textContent = text;
      statusEl.style.color = isError ? '#ff6b6b' : 'rgba(255,255,255,0.9)';
    }
  };
  try {
    if (btn) btn.disabled = true;
    await installAvailableUpdate({ onStatus: setStatus });
  } finally {
    if (btn) btn.disabled = false;
  }
};

// Показать блок проверки обновлений и запустить hourly checker
(async () => {
  if (!(await isDesktop())) return;
  const updateSection = document.getElementById('updateSection');
  if (updateSection) updateSection.style.display = 'block';
  await startUpdateChecker();
})();
