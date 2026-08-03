# 📻 Интернет радио

<p align="center">
  <img src="logo.png" alt="Интернет радио" width="128" height="128">
</p>

<p align="center">
  <strong>Кроссплатформенное desktop-приложение для прослушивания интернет-радиостанций</strong>
</p>

<p align="center">
  <a href="#особенности">Особенности</a> •
  <a href="#установка">Установка</a> •
  <a href="#разработка">Разработка</a> •
  <a href="#сборка">Сборка</a> •
  <a href="#лицензия">Лицензия</a>
</p>

---

## ✨ Особенности

- 📻 **Два источника станций**: AMG Radio (volna.top) и 101.ru — более 300 радиостанций
- 🎵 **Метаданные в реальном времени**: отображение текущего трека, исполнителя и обложки
- 🎬 **Видеоклипы**: поддержка видео для AMG Radio станций
- ⭐ **Избранное**: добавляйте любимые станции с возможностью сортировки drag & drop
- 🔔 **Уведомления**: всплывающие уведомления при смене трека и станции
- 📍 **Системный трей**: быстрый доступ и работа в фоне
- 🎚️ **HLS и MP3**: поддержка обоих форматов стриминга
- 🔊 **Управление громкостью**: с сохранением настроек
- 💾 **Автосохранение**: запоминает последнюю станцию и настройки
- 🖥️ **Кроссплатформенность**: Windows, Linux, macOS

## 📥 Установка

### Готовые сборки

Скачайте последнюю версию для вашей платформы из [Releases](https://github.com/Klipsik/internet-radio/releases):

| Платформа | Формат | Файл |
|-----------|--------|------|
| **Windows** | Установщик NSIS | `internet-radio_x.x.x_x64-setup.exe` |
| **Windows** | MSI | `internet-radio_x.x.x_x64_en-US.msi` |
| **Linux** | DEB (Debian/Ubuntu) | `internet-radio_x.x.x_amd64.deb` |
| **Linux** | RPM (Fedora/RHEL) | `internet-radio-x.x.x-1.x86_64.rpm` |
| **Linux** | AppImage (универсальный) | `internet-radio_x.x.x_amd64.AppImage` |
| **macOS** | DMG (Apple Silicon) | `internet-radio_x.x.x_aarch64.dmg` |
| **macOS** | DMG (Intel) | `internet-radio_x.x.x_x64.dmg` |

### Системные требования

**Linux (Debian/Ubuntu)**:
```bash
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-2
```

**Linux (Fedora/RHEL)**:
```bash
sudo dnf install webkit2gtk4.1 gtk3 libappindicator-gtk3 librsvg2
```

**macOS**: macOS 11 Big Sur или новее (Apple Silicon и Intel)

## 🛠️ Разработка

### Требования

- [Bun](https://bun.sh/) — JavaScript runtime
- [Rust](https://rustup.rs/) — для компиляции Tauri backend
- Системные зависимости для Tauri:

**Linux (Debian/Ubuntu)**:
```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget \
  libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev
```

**Windows**: Visual Studio Build Tools с компонентами C++

### Запуск в режиме разработки

```bash
# Установка зависимостей
bun install

# Запуск dev сервера
bun run tauri:dev
```

## 📦 Сборка

```bash
# Сборка для текущей платформы
bun run tauri:build
```

Готовые файлы будут в `src-tauri/target/release/bundle/`

## 🏗️ Архитектура

Приложение использует паттерн **Strategy** для источников радио, что позволяет легко добавлять новые сайты.

```
radio/
├── src/                        # Frontend (JavaScript)
│   ├── main.js                 # Точка входа
│   ├── sources/                # Источники радио (расширяемо)
│   │   ├── RadioSource.js      # Базовый класс
│   │   ├── AmgSource.js        # AMG Radio
│   │   ├── Ru101Source.js      # 101.ru
│   │   └── index.js            # Фабрика источников
│   ├── services/               # Сервисы
│   │   ├── amgService.js       # AMG метаданные
│   │   └── audioService.js     # Аудио плеер
│   ├── stores/                 # Состояние
│   │   └── appStore.js         # Глобальный store
│   └── utils/                  # Утилиты
│       └── helpers.js
├── src-tauri/                  # Backend (Rust)
│   ├── src/
│   │   ├── main.rs             # Tauri команды
│   │   ├── models/             # Модели данных
│   │   ├── services/           # Сервис станций
│   │   └── sources/            # Источники (trait RadioSourceTrait)
│   │       ├── mod.rs          # Интерфейс источника
│   │       ├── amg.rs          # AMG Radio
│   │       └── ru101.rs        # 101.ru
│   └── tauri.conf.json
├── public/                     # Статические файлы
└── index.html                  # Главная страница
```

### Добавление нового источника

См. [src/sources/README.md](src/sources/README.md) — пошаговая инструкция.

## 🔧 Технологии

- **Frontend**: Vanilla JavaScript, Vite
- **Backend**: Rust, Tauri 2.0
- **Парсинг**: scraper (Rust), reqwest
- **Аудио**: HTML5 Audio, HLS.js

## 📄 Лицензия

[MIT](LICENSE) © Klips

## 📬 Контакты

- Email: klipsik@mail.ru
- Telegram: [@Klips31](https://t.me/Klips31)
