import { invoke } from '@tauri-apps/api/core';
import Hls from 'hls.js';

/**
 * Хосты/пути, где playlist/segment недоступны из webview:
 * - без Origin https://volna.top → 403
 * - с ним ACAO только volna.top → браузер всё равно блокирует чтение
 * Грузим через Rust, минуя CORS webview.
 * @param {string} url
 */
export function needsVolnaHlsProxy(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase() === 'hls.volna.top'
      && parsed.pathname.includes('/radio_aac/');
  } catch {
    return /hls\.volna\.top/i.test(url) && /radio_aac/i.test(url);
  }
}

function decodeBase64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function wantArrayBuffer(context) {
  if (context?.responseType === 'arraybuffer') return true;
  const type = context?.type;
  return type === 'fragment' || type === 'key' || type === 'part';
}

/**
 * Кастомный loader hls.js: playlist/фрагменты с hls.volna.top идут через proxy_media_fetch.
 * Остальные URL - стандартный XHR/fetch loader.
 * @returns {typeof import('hls.js').default.DefaultConfig.loader}
 */
export function createVolnaHlsLoader() {
  const BaseLoader = Hls.DefaultConfig.loader;

  return class VolnaHlsLoader extends BaseLoader {
    constructor(config) {
      super(config);
      this._proxyAborted = false;
    }

    load(context, config, callbacks) {
      if (!needsVolnaHlsProxy(context.url)) {
        this._proxyAborted = false;
        super.load(context, config, callbacks);
        return;
      }

      this._proxyAborted = false;
      const stats = {
        aborted: false,
        loaded: 0,
        retry: 0,
        total: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: { start: performance.now(), first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 }
      };

      invoke('proxy_media_fetch', { url: context.url })
        .then((result) => {
          if (this._proxyAborted) return;

          const status = result?.status ?? 0;
          if (status < 200 || status >= 300) {
            callbacks.onError(
              { code: status, text: `proxy HTTP ${status}` },
              context,
              null,
              stats
            );
            return;
          }

          const bytes = decodeBase64ToBytes(result.body_base64 || '');
          stats.loading.first = performance.now();
          stats.loading.end = performance.now();
          stats.loaded = bytes.byteLength;
          stats.total = bytes.byteLength;

          const data = wantArrayBuffer(context)
            ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
            : new TextDecoder('utf-8').decode(bytes);

          callbacks.onSuccess({ url: context.url, data }, stats, context, null);
        })
        .catch((err) => {
          if (this._proxyAborted) return;
          callbacks.onError(
            { code: 0, text: err?.message || String(err) },
            context,
            null,
            stats
          );
        });
    }

    abort() {
      this._proxyAborted = true;
      try {
        super.abort();
      } catch {
        // ignore
      }
    }
  };
}

export default {
  createVolnaHlsLoader,
  needsVolnaHlsProxy
};
