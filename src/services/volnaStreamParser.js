import { isHlsUrl } from '../utils/helpers.js';

/** @typedef {{ id: string, label: string, url: string, kind: 'hls' | 'native' }} StreamOption */
/** @typedef {{ id: string, label: string, freq: string|null, streams: StreamOption[], available: boolean }} RegionalOption */

const FORMAT_PRIORITY = [
  'mp3',
  'mp3128',
  'mp3192',
  '128',
  'hls',
  'aac',
  'aac48',
  'aac64',
  'hls48',
  'hlsaac'
];

const CITY_LABELS = {
  moscow: 'Москва',
  'sankt-peterburg': 'Санкт-Петербург',
  spb: 'Санкт-Петербург',
  chelyabinsk: 'Челябинск',
  ekaterinburg: 'Екатеринбург',
  novosibirsk: 'Новосибирск',
  krasnoyarsk: 'Красноярск',
  'usole-sibirskoe': 'Усолье-Сибирское',
  nyazepetrovsk: 'Нязепетровск',
  kazan: 'Казань',
  rostov: 'Ростов-на-Дону',
  'rostov-na-donu': 'Ростов-на-Дону',
  samara: 'Самара',
  voronezh: 'Воронеж',
  perm: 'Пермь',
  ufa: 'Уфа',
  volgograd: 'Волгоград',
  krasnodar: 'Краснодар',
  saratov: 'Саратов',
  tyumen: 'Тюмень',
  tolyatti: 'Тольятти',
  izhevsk: 'Ижевск',
  barnaul: 'Барнаул',
  vladivostok: 'Владивосток',
  irkutsk: 'Иркутск',
  habarovsk: 'Хабаровск',
  yaroslavl: 'Ярославль',
  omsk: 'Омск',
  'nizhniy-novgorod': 'Нижний Новгород'
};

export function normalizeStreamId(key) {
  if (!key || typeof key !== 'string') return '';
  return key.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function formatStreamLabel(key) {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'hls') return 'HLS';
  if (lower === 'aac') return 'AAC';
  if (lower === 'mp3') return 'MP3';
  if (/^\d+$/.test(trimmed)) return trimmed;
  return trimmed
    .split(/\s+/)
    .map((part) => {
      if (/^\d+$/.test(part)) return part;
      if (part.toLowerCase() === 'mp3') return 'MP3';
      if (part.toLowerCase() === 'hls') return 'HLS';
      if (part.toLowerCase() === 'aac') return 'AAC';
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join(' ');
}

export function detectStreamKind(url) {
  return isHlsUrl(url) ? 'hls' : 'native';
}

function compareStreamOptions(a, b) {
  const ai = FORMAT_PRIORITY.indexOf(a.id);
  const bi = FORMAT_PRIORITY.indexOf(b.id);
  const ar = ai === -1 ? Number.MAX_SAFE_INTEGER : ai;
  const br = bi === -1 ? Number.MAX_SAFE_INTEGER : bi;
  if (ar !== br) return ar - br;
  return a.label.localeCompare(b.label, 'ru');
}

/**
 * @param {Record<string, string>|null|undefined} source
 * @returns {StreamOption[]}
 */
export function parseStreamMap(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return [];

  const options = [];
  const seen = new Set();

  Object.entries(source).forEach(([key, value]) => {
    const url = typeof value === 'string' ? value.trim() : '';
    if (!url) return;
    const id = normalizeStreamId(key);
    if (!id || seen.has(id)) return;
    seen.add(id);
    options.push({
      id,
      label: formatStreamLabel(key),
      url,
      kind: detectStreamKind(url)
    });
  });

  options.sort(compareStreamOptions);
  return options;
}

function slugToCityLabel(slug) {
  if (!slug) return '';
  if (CITY_LABELS[slug]) return CITY_LABELS[slug];
  return slug
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('-')
    .replace(/-/g, ' ');
}

/**
 * @param {unknown} streamsValue
 * @returns {StreamOption[]}
 */
function parseRegionalStreamsValue(streamsValue) {
  if (!streamsValue) return [];
  if (Array.isArray(streamsValue)) {
    return streamsValue
      .map((item, index) => {
        if (typeof item === 'string' && item.trim()) {
          const id = `stream_${index + 1}`;
          return {
            id,
            label: `FM ${index + 1}`,
            url: item.trim(),
            kind: detectStreamKind(item.trim())
          };
        }
        if (item && typeof item === 'object' && typeof item.url === 'string') {
          const key = item.id || item.name || `stream_${index + 1}`;
          return {
            id: normalizeStreamId(String(key)),
            label: formatStreamLabel(String(item.label || item.name || key)),
            url: item.url.trim(),
            kind: detectStreamKind(item.url.trim())
          };
        }
        return null;
      })
      .filter(Boolean);
  }
  if (typeof streamsValue === 'object') {
    return parseStreamMap(/** @type {Record<string, string>} */ (streamsValue));
  }
  return [];
}

/**
 * @param {unknown} aStr
 * @returns {RegionalOption[]}
 */
export function parseRegionalStreams(aStr) {
  if (!aStr || typeof aStr !== 'object' || Array.isArray(aStr)) return [];

  return Object.entries(aStr)
    .map(([id, raw]) => {
      const entry = raw && typeof raw === 'object' ? raw : {};
      const freq = typeof entry.freq === 'string' ? entry.freq : null;
      const streams = parseRegionalStreamsValue(entry.streams);
      return {
        id,
        label: slugToCityLabel(id),
        freq,
        streams,
        available: streams.length > 0
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
}

/**
 * @param {object|null|undefined} data
 * @returns {{ streamOptions: StreamOption[], regionalOptions: RegionalOption[] }}
 */
export function parseVolnaStreams(data) {
  if (!data || typeof data !== 'object') {
    return { streamOptions: [], regionalOptions: [] };
  }

  const mStr = data.streams?.m_str;
  const streamUrl = data.stream_url;
  const streamOptions = parseStreamMap(mStr && typeof mStr === 'object' ? mStr : null);
  const fallbackOptions = streamOptions.length > 0
    ? streamOptions
    : parseStreamMap(streamUrl && typeof streamUrl === 'object' ? streamUrl : null);

  const regionalOptions = parseRegionalStreams(data.streams?.a_str);

  return {
    streamOptions: fallbackOptions,
    regionalOptions
  };
}

/**
 * @param {object|null|undefined} station
 * @param {string|null|undefined} regionId
 * @returns {StreamOption[]}
 */
export function getStreamOptionsForRegion(station, regionId) {
  if (!station) return [];
  if (!regionId) return station.streamOptions || [];

  const region = (station.regionalOptions || []).find((item) => item.id === regionId);
  if (region?.streams?.length) return region.streams;
  return station.streamOptions || [];
}

/**
 * @param {StreamOption[]} options
 * @param {string|null|undefined} preferredFormatId
 * @param {string|null|undefined} legacyStreamingMode
 * @returns {StreamOption|null}
 */
export function pickStreamOption(options, preferredFormatId, legacyStreamingMode) {
  if (!Array.isArray(options) || options.length === 0) return null;

  if (preferredFormatId) {
    const exact = options.find((item) => item.id === preferredFormatId);
    if (exact) return exact;
  }

  if (legacyStreamingMode === 'hls') {
    const hls = options.find((item) => item.kind === 'hls');
    if (hls) return hls;
  }
  if (legacyStreamingMode === 'mp3') {
    const native = options.find((item) => item.kind === 'native');
    if (native) return native;
  }

  return options[0];
}

/**
 * @param {object|null|undefined} station
 * @param {{ format_id?: string|null, region_id?: string|null }|null|undefined} preference
 * @param {string|null|undefined} legacyStreamingMode
 * @returns {{ option: StreamOption|null, formatId: string|null, regionId: string|null, options: StreamOption[] }}
 */
export function resolveActiveStream(station, preference, legacyStreamingMode) {
  const options = station?.streamOptions || [];
  const option = pickStreamOption(options, preference?.format_id, legacyStreamingMode);
  return {
    option,
    formatId: option?.id || null,
    regionId: null,
    options
  };
}

/**
 * Записать legacy-поля stream_url / stream_hls для обратной совместимости
 * @param {object} station
 * @param {StreamOption[]} streamOptions
 * @param {StreamOption|null} activeOption
 */
export function applyLegacyStreamFields(station, streamOptions, activeOption) {
  if (!station) return;

  const mp3Like = streamOptions.find((item) => item.kind === 'native')
    || streamOptions.find((item) => item.id.includes('mp3'))
    || streamOptions.find((item) => item.id === '128' && item.kind === 'native');
  const hlsLike = streamOptions.find((item) => item.kind === 'hls')
    || streamOptions.find((item) => item.id === 'hls');

  if (mp3Like) {
    station.stream_url = mp3Like.url;
    station.streamUrl = mp3Like.url;
  }
  if (hlsLike) {
    station.stream_hls = hlsLike.url;
    station.streamHls = hlsLike.url;
  }

  if (activeOption) {
    if (activeOption.kind === 'hls') {
      station.stream_hls = activeOption.url;
      station.streamHls = activeOption.url;
    } else {
      station.stream_url = activeOption.url;
      station.streamUrl = activeOption.url;
    }
  }
}

export default {
  parseVolnaStreams,
  parseStreamMap,
  parseRegionalStreams,
  getStreamOptionsForRegion,
  resolveActiveStream,
  applyLegacyStreamFields,
  normalizeStreamId,
  formatStreamLabel,
  detectStreamKind,
  pickStreamOption
};
