/**
 * Режимы отображения окна: vertical | horizontal
 */

import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window';
import { isAndroid } from '../utils/platform.js';

/** На Android layout только от ориентации экрана */
let orientationBound = false;

export const LAYOUT_VERTICAL = 'vertical';
export const LAYOUT_HORIZONTAL = 'horizontal';

export const DEFAULT_SIZE_VERTICAL = { width: 400, height: 800 };
export const DEFAULT_SIZE_HORIZONTAL = { width: 1000, height: 640 };

/** Макс. ширина вертикального режима (~3 колонки + отступы) */
const VERTICAL_MAX_WIDTH = 420;

/** @type {'vertical'|'horizontal'} */
let currentLayout = LAYOUT_VERTICAL;

/** Игнорировать resize-сохранения после программного setSize */
let ignoreResizeSaveUntil = 0;

export function getLayout() {
  return currentLayout;
}

export function shouldIgnoreResizeSave() {
  return Date.now() < ignoreResizeSaveUntil;
}

/**
 * @param {'vertical'|'horizontal'} layout
 */
export function applyLayoutClass(layout) {
  currentLayout = layout === LAYOUT_HORIZONTAL ? LAYOUT_HORIZONTAL : LAYOUT_VERTICAL;
  document.body.classList.toggle('layout-horizontal', currentLayout === LAYOUT_HORIZONTAL);
  document.body.classList.toggle('layout-vertical', currentLayout === LAYOUT_VERTICAL);

  const btn = document.getElementById('layoutToggleBtn');
  if (btn) {
    btn.title = currentLayout === LAYOUT_HORIZONTAL
      ? 'Вертикальный вид'
      : 'Горизонтальный вид';
    btn.setAttribute('aria-label', btn.title);
    btn.textContent = currentLayout === LAYOUT_HORIZONTAL ? '▣' : '▭';
  }
}

/**
 * innerSize() возвращает physical px - переводим в logical.
 * @returns {Promise<{ width: number, height: number }>}
 */
export async function getLogicalInnerSize() {
  const appWindow = getCurrentWindow();
  const [physical, factor] = await Promise.all([
    appWindow.innerSize(),
    appWindow.scaleFactor()
  ]);
  const scale = factor || 1;
  return {
    width: Math.round(physical.width / scale),
    height: Math.round(physical.height / scale)
  };
}

function clampVerticalSize(size) {
  const width = Math.min(
    Math.max(320, Number(size.width) || DEFAULT_SIZE_VERTICAL.width),
    VERTICAL_MAX_WIDTH
  );
  const height = Math.max(500, Number(size.height) || DEFAULT_SIZE_VERTICAL.height);
  return { width, height };
}

function normalizeHorizontalSize(size) {
  const width = Math.max(800, Number(size.width) || DEFAULT_SIZE_HORIZONTAL.width);
  const height = Math.max(500, Number(size.height) || DEFAULT_SIZE_HORIZONTAL.height);
  // Защита от physical-значений, случайно сохранённых как logical
  if (width > 1800) {
    return { ...DEFAULT_SIZE_HORIZONTAL };
  }
  return { width, height };
}

/**
 * @param {object} settings
 * @param {'vertical'|'horizontal'} layout
 */
export function resolveSizeForLayout(settings, layout) {
  if (layout === LAYOUT_HORIZONTAL) {
    if (settings.window_width_horizontal && settings.window_height_horizontal) {
      return normalizeHorizontalSize({
        width: settings.window_width_horizontal,
        height: settings.window_height_horizontal
      });
    }
    return { ...DEFAULT_SIZE_HORIZONTAL };
  }

  if (settings.window_width_vertical && settings.window_height_vertical) {
    return clampVerticalSize({
      width: settings.window_width_vertical,
      height: settings.window_height_vertical
    });
  }

  if (settings.window_width && settings.window_height && settings.window_width <= VERTICAL_MAX_WIDTH) {
    return clampVerticalSize({
      width: settings.window_width,
      height: settings.window_height
    });
  }

  return { ...DEFAULT_SIZE_VERTICAL };
}

async function setWindowLogicalSize(width, height) {
  try {
    const appWindow = getCurrentWindow();
    ignoreResizeSaveUntil = Date.now() + 800;
    await appWindow.setSize(new LogicalSize(width, height));
  } catch (err) {
    console.warn('Не удалось изменить размер окна:', err);
  }
}

/**
 * Сохранить текущий logical size для активного layout.
 */
export async function persistCurrentLayoutSize() {
  if (await isAndroid()) return;
  if (shouldIgnoreResizeSave()) return;
  try {
    const size = await getLogicalInnerSize();
    const toSave = currentLayout === LAYOUT_HORIZONTAL
      ? normalizeHorizontalSize(size)
      : clampVerticalSize(size);
    await invoke('save_window_size', {
      width: toSave.width,
      height: toSave.height
    });
  } catch (err) {
    console.warn('Не удалось сохранить размер окна:', err);
  }
}

/**
 * @param {'vertical'|'horizontal'} layout
 * @param {object} [settings]
 */
export async function applyLayout(layout, settings = null) {
  if (await isAndroid()) {
    applyLayoutClass(layout === LAYOUT_HORIZONTAL ? LAYOUT_HORIZONTAL : LAYOUT_VERTICAL);
    return currentLayout;
  }
  const next = layout === LAYOUT_HORIZONTAL ? LAYOUT_HORIZONTAL : LAYOUT_VERTICAL;

  // Запомнить размер текущего режима перед переключением
  if (next !== currentLayout) {
    try {
      ignoreResizeSaveUntil = 0;
      await persistCurrentLayoutSize();
    } catch {
      // ignore
    }
  }

  applyLayoutClass(next);

  let cfg = settings;
  if (!cfg) {
    try {
      cfg = await invoke('get_settings');
    } catch {
      cfg = {};
    }
  }

  // После persistCurrentLayoutSize settings на диске уже новые для OLD layout;
  // для NEW layout берём ранее сохранённые поля из свежего get_settings
  try {
    cfg = await invoke('get_settings');
  } catch {
    // keep cfg
  }

  const size = resolveSizeForLayout(cfg || {}, next);
  await setWindowLogicalSize(size.width, size.height);

  try {
    await invoke('set_ui_layout', { layout: next });
  } catch (err) {
    console.warn('Не удалось сохранить ui_layout:', err);
  }

  // Явно сохранить целевой размер для нового layout (logical)
  ignoreResizeSaveUntil = 0;
  try {
    await invoke('save_window_size', {
      width: size.width,
      height: size.height
    });
  } catch {
    // ignore
  }
  ignoreResizeSaveUntil = Date.now() + 800;

  return next;
}

export async function toggleLayout() {
  if (await isAndroid()) {
    syncLayoutFromOrientation();
    return currentLayout;
  }
  const next = currentLayout === LAYOUT_HORIZONTAL ? LAYOUT_VERTICAL : LAYOUT_HORIZONTAL;
  return applyLayout(next);
}

/**
 * Portrait → vertical, landscape → horizontal (без resize окна).
 */
export function syncLayoutFromOrientation() {
  const landscape = window.matchMedia('(orientation: landscape)').matches;
  applyLayoutClass(landscape ? LAYOUT_HORIZONTAL : LAYOUT_VERTICAL);
  return currentLayout;
}

/**
 * Привязать layout к повороту экрана (Android). Скрыть кнопку переключения.
 */
export async function bindAndroidOrientationLayout() {
  if (!(await isAndroid())) return false;

  const btn = document.getElementById('layoutToggleBtn');
  if (btn) btn.style.display = 'none';

  syncLayoutFromOrientation();

  if (!orientationBound) {
    orientationBound = true;
    const mq = window.matchMedia('(orientation: landscape)');
    const onChange = () => syncLayoutFromOrientation();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onChange);
    }
    window.addEventListener('orientationchange', onChange);
  }

  return true;
}

/**
 * @param {object} settings
 */
export async function restoreLayoutFromSettings(settings) {
  if (await isAndroid()) {
    return bindAndroidOrientationLayout();
  }
  const layout = settings?.ui_layout === LAYOUT_HORIZONTAL
    ? LAYOUT_HORIZONTAL
    : LAYOUT_VERTICAL;
  applyLayoutClass(layout);
  const size = resolveSizeForLayout(settings || {}, layout);
  await setWindowLogicalSize(size.width, size.height);
  return layout;
}
