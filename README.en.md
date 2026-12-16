<div align="center">

# SofaKTV

**Turn your living-room computer into a subscription-free home karaoke box**

Embedded Web TV Player · Phone QR Song Queue · YouTube & Bilibili Sources · Real-Time Vocal Reduction & Pitch Shift

[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-blue)](#-quick-start)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-green)](#0-prerequisites-one-time-setup)

[中文](README.md) | **English**

</div>

---

> [!NOTE]
> **SofaKTV** is a fork & expansion of [HuanchenCai/ktv](https://github.com/HuanchenCai/ktv), focused on a lightweight "open a browser and sing" living-room experience. No external `mpv` window or NAS/cloud storage setup is required—just connect your computer to speakers/mixer + microphones and start singing.

---

## ✨ Key Features

- **🖥️ Embedded Web TV Stage (`/tv`)**: Open directly in Chrome, Edge, Firefox, or Safari to play MVs, show a scannable QR code, fly danmaku comments, render crowd-reaction animations, and display dual-line lyrics with a sleek fullscreen glass dock.
- **📱 Zero-App Phone Remote & Song Queue**: Guests scan the TV QR code on the same Wi-Fi to search songs, bump tracks to Play Next, and control playback, vocal reduction, key shift, and lyrics from their phones.
- **🌐 Dual Online Sources (YouTube + Bilibili) & Auto-Cache**:
  - **YouTube** works great worldwide (optionally reuse your local browser cookies via `yt-dlp` for ad-free high quality); **Bilibili** works directly in mainland China without a proxy.
  - `auto_cache` is enabled by default: played tracks are cached locally into `library/yt-cache` (40 GB cap by default, oldest evicted automatically) for instant playback next time.
  - Still supports local video folders and OpenList (Baidu Netdisk / NAS / WebDAV / SMB) libraries.
- **🎙️ Real-Time Spectral Vocal Reduction, Pitch Shift & 300% Volume Boost (Web Audio)**:
  - Built-in `AudioWorklet` real-time STFT center-vocal suppressor targeted strictly at the vocal core band so kick/bass and cymbals stay full and crisp. Supports Gentle / Deep presets, **Auto-Inst** across songs, and instant toggle mid-song.
  - Real-time `-6` to `+6` semitone key shifting, automatic Left/Right channel detection for dual-channel KTV tracks, and **0%–300% output boost** with a protective limiter for quiet videos.
- **🎬 Video Lead for Burned-In Lyric MVs (`0.0s ~ +4.0s`)**: When singing regular music videos that have burned-in lyrics appearing slightly late, advance a silent visual overlay ahead of audio without touching or interrupting audio playback.
- **💬 Smart Lyrics & Living-Room Party FX**:
  - Automatic synced LRC matching with multi-candidate switching, timing offset adjustment, or plain-text/LRC lyrics pasted straight from a phone to the TV screen.
  - Guests can set a display name (**`🎤 Name`**), send flying danmaku and full-screen party reactions (applause, petals, confetti, fire, etc. with SFX), view session history & end-of-song score cards, and submit track/audio **`💬 Feedback`** directly to the host's `/admin` page.
- **🔀 Fair Queue Shuffle & Idle Radio**: Queue persists in SQLite and resumes automatically; shuffle prioritizes cached tracks and interleaves singers fairly; optional **Idle Radio** plays cached MVs when idle; destructive "Clear Queue" buttons are removed from both phone and host views to prevent accidental wipes.
- **🔐 Optional Room Passcode & Wi-Fi Dual QR**: Configure `wifi` in `config.json` to display a step-by-step Wi-Fi + Queue dual QR, or set up remote tunnel access with guest/admin passcodes (see [docs/remote-party.md](docs/remote-party.md)).
- **🌍 One-Click Bilingual UI (`EN / 中`)**: Defaults to Chinese and lets you switch between English and Chinese anytime via the top-right `EN / 中` button (remembered per device).
- **🏷️ Custom Room Name & Short LAN URL**:
  - Set `"room_name"` in `config.json` (defaults to `SofaKTV`).
  - On macOS, automatically advertises `ktv.local` via built-in `dns-sd` without renaming your Mac.

---

## 🚀 Quick Start

### 0. Prerequisites (One-Time Setup)

- **Node.js >= 22** (required): install the LTS package from [nodejs.org](https://nodejs.org/), or run `brew install node` / `winget install OpenJS.NodeJS.LTS`
- **Git** (used for automatic updates): macOS `xcode-select --install` (or Homebrew); Windows [Git for Windows](https://git-scm.com/download/win)
- **yt-dlp** (required for YouTube / Bilibili search & caching):
  - macOS: `brew install yt-dlp`
  - Windows: `winget install yt-dlp.yt-dlp`
  - Linux: see [yt-dlp installation](https://github.com/yt-dlp/yt-dlp#installation)
- **ffmpeg** (recommended for audio stream probing & muxing):
  - macOS: `brew install ffmpeg`
  - Windows: `winget install Gyan.FFmpeg`
- **OpenList / mpv** (both optional: only needed if you mount cloud storage via OpenList or prefer legacy `mpv` window mode)

---

### 1. One-Click Install & Launch (Recommended)

If you prefer not to use the terminal day-to-day, you only need to clone the repository once—after that, **double-click the launcher icon to check for updates and start automatically**:

1. **Clone the repository once** (in Terminal / PowerShell):
   ```bash
   git clone https://github.com/XinTongBUPT/SofaKTV.git
   ```
   > ⚠️ **Do not use "Download ZIP"**: ZIP archives lack the `.git` folder, so automatic updates on launch won't work.
2. **Create a desktop shortcut**:
   - **macOS**: Open the `SofaKTV` folder, right-click **`Start-SofaKTV-Mac.command`** → **Make Alias**, and drag the alias to your Desktop. (If macOS prompts on first launch, right-click the file → **Open** once.)
   - **Windows**: Open the `SofaKTV` folder, right-click **`Start-SofaKTV-Windows.bat`** → **Send to → Desktop (create shortcut)**. (If SmartScreen prompts, click **More info → Run anyway**.)
3. **Daily Singing & Auto-Update**:
   - **Start**: Double-click your desktop shortcut. On the very first run it installs dependencies and builds the web UI (~1 min), then opens `/tv` in your default browser.
   - **Update to latest**: Whenever updates are pushed to GitHub, **close the running window and double-click the shortcut again**—it runs `git pull`, rebuilds if needed, and starts the new version.
   - **Stop**: Simply close the terminal/console window.

> [!TIP]
> **No sound on the very first song?**  
> Modern browsers (Chrome / Edge / Firefox / Safari) block unmuted autoplay before a user interaction. When `/tv` shows "Click to Unlock Audio & Play", click once on the TV page. To allow phones to start music completely hands-free in the future, allow Sound / Auto-Play for `localhost:8080` or `ktv.local` in your browser site settings (Chrome/Edge: click the icon left of the URL bar → Sound: Allow; Safari: Settings → Websites → Auto-Play → Allow All Auto-Play).

---

### 2. Command-Line Usage (For Developers)

```bash
git clone https://github.com/XinTongBUPT/SofaKTV.git
cd SofaKTV
npm run setup     # use npm run setup:openlist if you also want OpenList
npm start
```

On first launch, `config.json` is automatically created from `config.example.json` (`playback_mode: "web"`, port `8080`, YouTube + Bilibili search enabled).

Startup logs print your local and LAN URLs:
- **Host / TV Screen**: `http://localhost:8080/tv`
- **Phone Remote / Queue**: Scan the QR code on `/tv`, or visit `http://<LAN-IP>:8080` (on macOS also `http://ktv.local:8080`)
- **Admin Dashboard**: `http://localhost:8080/admin`
- **`/tv` Keyboard Shortcuts**: `Space` Play/Pause · `F` Fullscreen · `N` Next · `V` Toggle Vocals · `L` Toggle Lyrics · `Q` Toggle Fullscreen QR

> [!NOTE]
> **Why does the `/tv` screen have fewer buttons than the phone UI?**  
> `/tv` is designed as an **unobstructed living-room stage screen**, keeping only essential live controls (playback, vocal reduction, L/R channels, key shift, lyric timing offset, video lead, volume, and the quick-queue sidebar). Full remote tools—such as the **3-band EQ, full lyric candidate picker, manual line-by-line prompter, paste-to-TV custom lyrics, Stop/Reload, Sing History, and Downloads monitor**—live in the phone UI (`/search` · `/queue` · `/now`) so guests can control everything from the couch without interrupting the TV.  
> If you prefer operating everything directly from your computer, click **🎵 Sing** in the top navigation bar (or open `http://localhost:8080/now`) to access the full remote view.

---

## ⚙️ Configuration (`config.json`)

Customize the git-ignored `config.json` in the project root as needed:

```json
{
  "room_name": "SofaKTV",
  "http_port": 8080,
  "playback_mode": "web",
  "online": {
    "enabled": true,
    "youtube_enabled": true,
    "bilibili_enabled": true,
    "cookies_from_browser": "",
    "auto_cache": true,
    "cache_max_gb": 40
  }
}
```

- **`room_name`**: Customize the top-left header and browser title (e.g., your own living-room name).
- **`online.cookies_from_browser`**: Optionally pass `"chrome"`, `"edge"`, `"firefox"`, or `"safari"` (macOS) to `yt-dlp` to reuse browser cookies (such as YouTube Premium). Leave `""` if not needed.
- **`online.proxy`**: Optional HTTP proxy URL for `yt-dlp`, e.g. `"http://127.0.0.1:7890"`.

---

## 🍎 macOS Tip: Open `http://ktv.local` Without `:8080`

1. macOS allows non-root processes to bind port `80`, though built-in idle Apache (`httpd`) may already be listening on port `80`. Disable it once if needed:
   ```bash
   sudo apachectl stop && sudo launchctl unload -w /System/Library/LaunchDaemons/org.apache.httpd.plist
   ```
2. Set `"http_port": 80` in `config.json` and restart `npm start` (no `sudo` required).
3. Any iPhone, iPad, or Mac on the same Wi-Fi can simply visit **`http://ktv.local`** (or **`http://ktv.local/tv`** for the big screen).

---

## 🛠️ Development & Test Commands

```bash
npm start            # Production start
npm run dev          # Backend watch mode
cd web && npm run dev # Frontend Vite dev server
npm run build:web    # Rebuild frontend bundle
npm run typecheck    # Backend TypeScript check
npm test             # Run Vitest suite
```

---

## 🙏 Credits & Disclaimer

- Upstream project: [HuanchenCai/ktv](https://github.com/HuanchenCai/ktv)
- **Copyright Notice**: SofaKTV is a self-hosted local/LAN playback tool and does not store or distribute any copyrighted audio/video media. Users are solely responsible for ensuring lawful use of local files and third-party media sources.
