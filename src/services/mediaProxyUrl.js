import { invoke } from '@tauri-apps/api/core';
import { isEqEnabled } from './equalizerService.js';

/** @type {string|null} */
let cachedProxyBase = null;
/** @type {Promise<string|null>|null} */
let proxyBasePromise = null;

/**
 * @returns {Promise<string|null>}
 */
export async function getMediaProxyBase() {
  if (cachedProxyBase) return cachedProxyBase;
  if (!proxyBasePromise) {
    proxyBasePromise = invoke('get_media_proxy_base')
      .then((base) => {
        cachedProxyBase = typeof base === 'string' && base ? base : null;
        return cachedProxyBase;
      })
      .catch((err) => {
        console.warn('Media EQ proxy недоступен:', err);
        proxyBasePromise = null;
        return null;
      });
  }
  return proxyBasePromise;
}

/**
 * @param {string} url
 */
export function isMediaProxyUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return url.includes('/stream?u=') && (url.includes('127.0.0.1') || url.includes('localhost'));
}

/**
 * Обернуть native URL в локальный proxy (CORS *) для Web Audio EQ.
 * @param {string} url
 * @returns {Promise<string>}
 */
export async function wrapNativeUrlForEq(url) {
  if (!url || isMediaProxyUrl(url)) return url;
  const base = await getMediaProxyBase();
  if (!base) return url;
  return `${base}/stream?u=${encodeURIComponent(url)}`;
}

/**
 * Если EQ включён - native поток через proxy + crossOrigin.
 * @param {HTMLAudioElement} audio
 * @param {string} url
 * @returns {Promise<string>} итоговый src
 */
export async function applyNativePlaybackUrl(audio, url) {
  let playUrl = url;
  if (isEqEnabled()) {
    playUrl = await wrapNativeUrlForEq(url);
    if (isMediaProxyUrl(playUrl)) {
      audio.crossOrigin = 'anonymous';
    }
  } else {
    try {
      audio.removeAttribute('crossorigin');
    } catch {
      // ignore
    }
  }
  audio.src = playUrl;
  return playUrl;
}

export default {
  getMediaProxyBase,
  wrapNativeUrlForEq,
  applyNativePlaybackUrl,
  isMediaProxyUrl
};
