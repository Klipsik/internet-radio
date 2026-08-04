#!/usr/bin/env bun
/**
 * Патч AndroidManifest после tauri android init:
 * - sensor orientation (поворот экрана)
 * - media foreground service permissions (на случай если plugin merge не сработал)
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const manifestPath = join(
  import.meta.dirname,
  '..',
  'src-tauri',
  'gen',
  'android',
  'app',
  'src',
  'main',
  'AndroidManifest.xml'
);

if (!existsSync(manifestPath)) {
  console.warn('AndroidManifest.xml не найден, пропуск патча:', manifestPath);
  process.exit(0);
}

let xml = readFileSync(manifestPath, 'utf8');

const permissions = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK'
];

for (const perm of permissions) {
  if (!xml.includes(perm)) {
    xml = xml.replace(
      '<uses-permission android:name="android.permission.INTERNET" />',
      `<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="${perm}" />`
    );
  }
}

if (!xml.includes('android:screenOrientation=')) {
  xml = xml.replace(
    'android:name=".MainActivity"',
    'android:name=".MainActivity"\n            android:screenOrientation="fullSensor"'
  );
}

writeFileSync(manifestPath, xml);
console.log('AndroidManifest patched:', manifestPath);
