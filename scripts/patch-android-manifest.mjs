#!/usr/bin/env bun
/**
 * Патчи после tauri android init:
 * - AndroidManifest: orientation + media permissions
 * - app/build.gradle.kts: release signing через keystore.properties
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const androidRoot = join(import.meta.dirname, '..', 'src-tauri', 'gen', 'android');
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

patchManifest();
patchGradleSigning();
