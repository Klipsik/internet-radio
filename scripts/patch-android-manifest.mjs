#!/usr/bin/env bun
/**
 * Патчи после tauri android init:
 * - AndroidManifest: orientation + media permissions
 * - app/build.gradle.kts: release signing через keystore.properties
 * - launcher icons из src-tauri/icons/android → gen/.../res
 */
import {
  readFileSync,
  writeFileSync,
  existsSync,
  cpSync,
  rmSync,
  mkdirSync,
  readdirSync
} from 'node:fs';
import { join } from 'node:path';

const projectRoot = join(import.meta.dirname, '..');
const androidRoot = join(projectRoot, 'src-tauri', 'gen', 'android');
const iconsAndroid = join(projectRoot, 'src-tauri', 'icons', 'android');
const resRoot = join(androidRoot, 'app', 'src', 'main', 'res');
const manifestPath = join(androidRoot, 'app', 'src', 'main', 'AndroidManifest.xml');
const gradlePath = join(androidRoot, 'app', 'build.gradle.kts');

function patchManifest() {
  if (!existsSync(manifestPath)) {
    console.warn('AndroidManifest.xml не найден, пропуск:', manifestPath);
    return;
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
}

function patchGradleSigning() {
  if (!existsSync(gradlePath)) {
    console.warn('build.gradle.kts не найден, пропуск:', gradlePath);
    return;
  }

  let gradle = readFileSync(gradlePath, 'utf8');

  if (!gradle.includes('import java.io.FileInputStream')) {
    if (gradle.includes('import java.util.Properties')) {
      gradle = gradle.replace(
        'import java.util.Properties',
        'import java.io.FileInputStream\nimport java.util.Properties'
      );
    } else {
      gradle = `import java.io.FileInputStream\nimport java.util.Properties\n${gradle}`;
    }
  }

  if (!gradle.includes('signingConfigs')) {
    const signingBlock = `
    val keystorePropertiesFile = rootProject.file("keystore.properties")
    val keystoreProperties = Properties()
    if (keystorePropertiesFile.exists()) {
        keystoreProperties.load(FileInputStream(keystorePropertiesFile))
    }
    signingConfigs {
        create("release") {
            if (keystorePropertiesFile.exists()) {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["password"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["password"] as String
            }
        }
    }
`;
    gradle = gradle.replace(
      /android \{\n/,
      `android {\n${signingBlock}`
    );
  }

  if (!gradle.includes('signingConfig = signingConfigs.getByName("release")')) {
    gradle = gradle.replace(
      /getByName\("release"\) \{\n(\s*)isMinifyEnabled = true/,
      `getByName("release") {\n$1if (keystorePropertiesFile.exists()) {\n$1    signingConfig = signingConfigs.getByName("release")\n$1}\n$1isMinifyEnabled = true`
    );
  }

  writeFileSync(gradlePath, gradle);
  console.log('build.gradle.kts signing patched:', gradlePath);
}

function copyLauncherIcons() {
  if (!existsSync(iconsAndroid)) {
    console.warn('icons/android не найден, пропуск копирования иконок');
    return;
  }
  if (!existsSync(resRoot)) {
    console.warn('gen android res не найден, пропуск копирования иконок');
    return;
  }

  mkdirSync(resRoot, { recursive: true });

  for (const entry of readdirSync(iconsAndroid, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    // values/ нельзя заменять целиком: там strings.xml (app_name, main_activity_title)
    if (entry.name === 'values') {
      const valuesDir = join(resRoot, 'values');
      mkdirSync(valuesDir, { recursive: true });
      const bgFrom = join(iconsAndroid, 'values', 'ic_launcher_background.xml');
      if (existsSync(bgFrom)) {
        cpSync(bgFrom, join(valuesDir, 'ic_launcher_background.xml'));
        console.log('Merged icons: values/ic_launcher_background.xml');
      }
      ensureStringsXml(valuesDir);
      continue;
    }

    const from = join(iconsAndroid, entry.name);
    const to = join(resRoot, entry.name);
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
    console.log('Copied icons:', entry.name);
  }

  // На случай если values не было в icons/android
  ensureStringsXml(join(resRoot, 'values'));

  // Убрать дефолтный vector-робот шаблона Android Studio
  const defaultFg = join(resRoot, 'drawable-v24', 'ic_launcher_foreground.xml');
  if (existsSync(defaultFg)) {
    rmSync(defaultFg, { force: true });
    console.log('Removed default drawable-v24/ic_launcher_foreground.xml');
  }

  const defaultBg = join(resRoot, 'drawable', 'ic_launcher_background.xml');
  if (existsSync(defaultBg)) {
    rmSync(defaultBg, { force: true });
    console.log('Removed default drawable/ic_launcher_background.xml');
  }
}

function ensureStringsXml(valuesDir) {
  mkdirSync(valuesDir, { recursive: true });
  const stringsPath = join(valuesDir, 'strings.xml');
  if (existsSync(stringsPath)) {
    const content = readFileSync(stringsPath, 'utf8');
    if (content.includes('app_name') && content.includes('main_activity_title')) {
      return;
    }
  }

  writeFileSync(
    stringsPath,
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">Интернет радио</string>
    <string name="main_activity_title">Интернет радио</string>
</resources>
`
  );
  console.log('Wrote values/strings.xml');
}

patchManifest();
patchGradleSigning();
copyLauncherIcons();
