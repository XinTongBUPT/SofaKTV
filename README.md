<div align="center">

# SofaKTV

**把客厅电脑变成免订阅的家庭 KTV 包厢**

网页内嵌大屏播放 · 手机扫码点歌 · YouTube / B站双音源 · 实时消音与升降调

[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-blue)](#-快速开始)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-green)](#0-前置依赖只需装一次)

**中文** | [English](README.en.md)

</div>

---

> [!NOTE]
> **SofaKTV** 基于 [HuanchenCai/ktv](https://github.com/HuanchenCai/ktv) 二次开发扩展，专注于「打开浏览器即唱」的轻量客厅体验：不再强制依赖外部 `mpv` 窗口和网盘部署，连接上电脑音响/混声器与麦克风就能开唱。

---

## ✨ 核心特性

- **🖥️ 网页内嵌大屏（`/tv`）**：直接用 Chrome / Edge / Firefox / Safari 打开即可播放 MV、显示二维码、飘弹幕、播放互动特效和双行歌词，支持全屏悬浮胶囊控制台。
- **📱 手机免装 App 扫码点歌**：同 Wi-Fi 下手机扫码即开点歌台，支持搜索、置顶、插播、遥控播放/消音/升降调/调歌词。
- **🌐 YouTube + B站双在线音源 & 自动秒播缓存**：
  - 海外推荐 **YouTube**（可选读取本地浏览器 Cookie 免广告直出高画质）；国内可直连 **B站（Bilibili）** 免代理搜 KTV/伴奏。
  - 默认开启 `auto_cache`：点过的歌后台自动缓存进 `library/yt-cache`（默认上限 40GB，自动淘汰最旧缓存），下次点同一首即刻秒播。
  - 同时兼容本地视频文件夹与 OpenList（百度网盘 / NAS / WebDAV / SMB）曲库。
- **🎙️ 实时频谱消音 & 升降调 & 300% 音量增益（Web Audio）**：
  - 内置 `AudioWorklet` 实时 STFT 中置人声消除（仅针对人声核心频段衰减，保留低频鼓点与高频镲片细节），支持温和/深度两档、**自动伴奏**记忆与播唱期间一键切换。
  - 支持 `-6` 到 `+6` 半音实时升降调、双声道 KTV 片源左右声道自动识别，以及带防爆音限幅器的 **0% ~ 300% 音量增益**（解决部分在线 MV 声音偏小的问题）。
- **🎬 非 KTV 带字 MV 画面提前**：遇到网上搜到自带歌词字幕但非 KTV 版的 MV（字幕出现偏晚），可直接调 `0.0s ~ +4.0s` 让静音画面层提前显示，音频完全不受影响，无需找外挂歌词也能直接跟唱。
- **💬 歌词与客厅互动**：
  - 自动匹配同步 LRC 歌词，支持手机端切换候选版本、时间偏移微调，或直接粘贴纯文本歌词投屏步进。
  - 手机端可设定点歌署名（**`🎤 设昵称`**）、发送弹幕与全屏撒花/鼓掌/喝彩互动特效（带动画与音效），曲终自动生成趣味演唱评分卡与已唱历史回顾；随时可通过 **`💬 反馈`** 向主机的 `/admin` 后台提交歌曲/音质反馈。
- **🔀 公平智能打乱队列 & 暖场轮播**：队列存入 SQLite 断点续播，优先安排已缓存曲目减少等待并按点歌人轮转穿插（防止连霸麦位）；支持无人点歌时开启**暖场轮播**；已移除手机端与主屏的一键清空队列按钮防止误触。
- **🔐 远程聚会口令 & Wi-Fi 双二维码（可选）**：支持在 `config.json` 配置 Wi-Fi 自动生成「① 连 Wi-Fi ② 扫码点歌」双二维码；如需配合公网隧道让朋友用手机流量进房，见 [便携聚会与远程访问指南](docs/remote-party.md)。
- **🌍 中 / 英文界面一键切换**：默认中文界面，顶部右上角提供 **`EN / 中`** 按钮随时一键切换中英文（每台设备各自记忆选择）。
- **🏷️ 自定义包厢名称 & 局域网短域名**：
  - 可在 `config.json` 自定义 `"room_name"`（默认 `SofaKTV`）。
  - macOS 下自动通过自带 `dns-sd` 广播 `ktv.local`（不修改电脑原有主机名）。

---

## 🚀 快速开始

### 0. 前置依赖（只需装一次）

- **Node.js >= 22**（必需）：去 [nodejs.org](https://nodejs.org/) 下载安装 LTS 安装包，或命令行 `brew install node` / `winget install OpenJS.NodeJS.LTS`
- **Git**（用于一键自动更新）：macOS 运行 `xcode-select --install` 或装 Homebrew 自带；Windows 安装 [Git for Windows](https://git-scm.com/download/win)
- **yt-dlp**（YouTube / B站搜歌与缓存必需）
  - macOS: `brew install yt-dlp`
  - Windows: `winget install yt-dlp.yt-dlp`
  - Linux: 参考 [yt-dlp 官方安装](https://github.com/yt-dlp/yt-dlp#installation)
- **ffmpeg**（推荐安装，用于视频音频流探测与处理）
  - macOS: `brew install ffmpeg`
  - Windows: `winget install Gyan.FFmpeg`
- **OpenList / mpv**（均已改为可选：仅当你使用网盘挂载曲库或想切回传统 `mpv` 独立窗口模式时才需要）

---

### 1. 一键安装与启动（推荐）

如果你不习惯使用命令行，可以尝试一键安装与启动——只需首次将仓库克隆到本地，以后**双击桌面图标即可自动检查更新并启动**：

1. **首次下载仓库**（打开终端 / PowerShell 执行一次）：
   ```bash
   git clone https://github.com/XinTongBUPT/SofaKTV.git
   ```
   > ⚠️ **请勿直接下载 ZIP 压缩包**：ZIP 包不含 `.git` 目录，无法在启动时自动拉取后续更新。
2. **创建桌面快捷方式**：
   - **macOS**：打开 `SofaKTV` 文件夹，右键 **`Start-SofaKTV-Mac.command`** →「制作替身」，把替身拖到桌面。（首次若遇到系统安全提示，右键该文件 → 点「打开」一次即可）
   - **Windows**：打开 `SofaKTV` 文件夹，右键 **`Start-SofaKTV-Windows.bat`** →「发送到 → 桌面快捷方式」。（若弹出 SmartScreen 提示，点「更多信息 → 仍要运行」）
3. **日常开唱 & 自动更新**：
   - **启动**：双击桌面快捷方式，首次启动会自动安装依赖并构建页面（约 1 分钟），就绪后会自动在浏览器打开 `/tv` 大屏。
   - **更新到最新版**：有新版本发布时，**先关闭当前运行窗口，再重新双击快捷方式**即可自动 `git pull` 并按需更新启动。
   - **关闭服务**：直接关闭运行窗口即可。

> [!TIP]
> **首次播放没有自动出声怎么办？**  
> 现代浏览器（Chrome / Edge / Firefox / Safari）默认会拦截未经页面点击的带声音自动播放。首次打开 `/tv` 大屏后，如果手机点了歌大屏弹出「点击解锁声音并播放」，在电脑上点一下画面即可；若想以后全程免点按直接手机开唱，可在浏览器把该站点（如 `localhost:8080` 或 `ktv.local`）设为**允许声音 / 允许自动播放**（Chrome/Edge 点地址栏左侧设置图标 → 声音设为允许；Safari 在「设置 → 网站 → 自动播放」设为允许所有自动播放）。

---

### 2. 命令行方式（开发者适用）

```bash
git clone https://github.com/XinTongBUPT/SofaKTV.git
cd SofaKTV
npm run setup     # 如需 OpenList 网盘支持改用 npm run setup:openlist
npm start
```

首次启动会自动从 `config.example.json` 复制生成 `config.json`（默认启用 `playback_mode: "web"`、监听 `8080` 端口、开启 YouTube + B站搜索）。

启动后在终端可以看到本机和局域网地址：
- **电脑主屏 / TV 模式**：浏览器打开 `http://localhost:8080/tv`
- **手机扫码点歌**：用手机扫描大屏上的二维码，或访问同 Wi-Fi 地址 `http://<局域网IP>:8080`（macOS 下可直接访问 `http://ktv.local:8080`）
- **管理后台**：`http://localhost:8080/admin`
- **`/tv` 大屏快捷键**：`空格` 暂停/继续 · `F` 全屏 · `N` 切歌 · `V` 原唱/消音 · `L` 歌词开关 · `Q` 全屏二维码开关

> [!NOTE]
> **为什么电脑 `/tv` 大屏的按钮比手机端少？**  
> `/tv` 的定位是**客厅电视/投影播放画面**，刻意保持界面简洁、不遮挡 MV 与歌词（仅保留常用播控、消音、声道、升降调、歌词时间偏移、画面提前与点歌侧栏）；而 **3 段均衡器 EQ、歌词候选版本列表、纯文本逐句翻页、贴大段歌词投屏、停止/重开、已唱回顾与下载进度** 等进阶操控均放在手机遥控端（`/search` · `/queue` · `/now`），方便多位朋友在沙发上各自点歌互不打扰。  
> 如果你直接在电脑前使用，点击顶部导航的 **🎵 点歌**（或访问 `http://localhost:8080/now`）即可打开与手机完全一致的完整控制台。

---

## ⚙️ 常用配置（`config.json`）

首次启动后可根据需要修改项目根目录的 `config.json`（该文件已被 `.gitignore` 忽略，不会上传到 Git）：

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

- **`room_name`**：自定义左上角标题与浏览器标题（如改成自己家的客厅名字）。
- **`online.cookies_from_browser`**：如希望复用浏览器登录态（如 YouTube Premium），可填 `"chrome"`、`"edge"`、`"firefox"` 或 macOS 下的 `"safari"`（支持 yt-dlp 支持的任意浏览器）；国内或不登录直接留空 `""` 即可。
- **`online.proxy`**：如本地网络需要代理访问 YouTube，可填 `"http://127.0.0.1:7890"`。

---

## 🍎 macOS 进阶技巧：直接输入 `http://ktv.local`（省去 `:8080`）

1. macOS 默认允许普通进程绑定 `80` 端口，但系统自带的空闲 Apache (`httpd`) 可能占用了 `80` 端口。在终端执行一次以下命令将其停用：
   ```bash
   sudo apachectl stop && sudo launchctl unload -w /System/Library/LaunchDaemons/org.apache.httpd.plist
   ```
2. 将 `config.json` 中的 `"http_port"` 改为 `80` 后重启 `npm start`（无需 `sudo`）。
3. 同一 Wi-Fi 下的 iPhone / iPad / Mac 浏览器地址栏直接输入 **`ktv.local`** 即可点歌，大屏直接输入 **`ktv.local/tv`**。

---

## 🛠️ 开发与测试命令

```bash
npm start            # 生产启动
npm run dev          # 后端热重载开发模式
cd web && npm run dev # 前端 Vite 开发模式
npm run build:web    # 重新构建前端
npm run typecheck    # TypeScript 类型检查
npm test             # 运行 Vitest 测试套件
```

---

## 🙏 致谢与说明

- 上游项目：[HuanchenCai/ktv](https://github.com/HuanchenCai/ktv)
- **版权与使用声明**：SofaKTV 仅为本地与局域网自部署播放工具，不存储、不分发任何音视频内容；用户请自行合规使用本地文件及第三方音视频来源。
