import { invoke } from '@tauri-apps/api/core';

/** @type {string|null} */
let cachedPlatform = null;

/**
 * @returns {Promise<string>}
 */
export async function getPlatform() {
  if (cachedPlatform) return cachedPlatform;
  try {
    cachedPlatform = await invoke('get_platform');
  } catch {
    cachedPlatform = 'unknown';
  }
  return cachedPlatform;
}

/**
 * @returns {Promise<boolean>}
 */
export async function isAndroid() {
  return (await getPlatform()) === 'android';
}

/**
 * @returns {Promise<boolean>}
 */
export async function isMobile() {
  const platform = await getPlatform();
  return platform === 'android' || platform === 'ios';
}

/**
 * @returns {Promise<boolean>}
 */
export async function isDesktop() {
  const platform = await getPlatform();
  return ['linux', 'windows', 'macos', 'darwin'].includes(platform);
}
