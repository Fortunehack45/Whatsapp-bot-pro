<div align="center">

# ⚡ OmniBot Monorepo
### High-Performance Telegram & WhatsApp Bot with Web Dashboard, 320kbps Music Engine, Media Downloaders, AI & Privacy Superpowers

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-v22+-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Baileys](https://img.shields.io/badge/WhatsApp-Baileys%20Multi--Device-25D366?style=for-the-badge&logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![GrammY](https://img.shields.io/badge/Telegram-GrammY-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://grammy.dev/)
[![Docker](https://img.shields.io/badge/Docker-24%2F7%20Zero--Downtime-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com/)
[![Vercel](https://img.shields.io/badge/Vercel-Serverless%20Ready-000000?style=for-the-badge&logo=vercel&logoColor=white)](https://vercel.com/)

<p align="center">
  <a href="#-web-frontend--linking-dashboard">Web Dashboard</a> •
  <a href="#-key-features">Features</a> •
  <a href="#-architecture">Architecture</a> •
  <a href="#-quick-start">Quick Start</a> •
  <a href="#-command-directory">Commands</a> •
  <a href="#-cloud-deployment-247">24/7 Deployment</a>
</p>

</div>

---

## 🌐 Web Frontend & Linking Dashboard

OmniBot includes a **built-in web dashboard** running on port `3000` (or your cloud URL). No terminal needed to pair your device!

```
┌────────────────────────────────────────────────────────────────┐
│  🤖 OmniBot Dashboard                      [ ● Connected ]     │
├────────────────────────────────┬───────────────────────────────┤
│  📱 Connect WhatsApp           │  ⚡ Live Diagnostics           │
│  [ 8-Digit Code ] [ QR Code ]  │  • Latency: 128 ms             │
│                                │  • Uptime: 2d 14h 22m          │
│  Phone: +2348012345678         │  • RAM: 42.1 MB / 110 MB RSS   │
│  Pairing Code: [ ABCD-1234 ]   │  • AI: OpenRouter (Grok-2)     │
│  [ 📋 Copy Code ]              │  • DM Anti-Delete: Active ✅   │
└────────────────────────────────┴───────────────────────────────┘
```

- **Instant 8-Digit Pairing Code**: Enter your phone number on the web dashboard to receive an 8-digit code with a one-click copy button.
- **Real-Time QR Code**: Live auto-refreshing QR code for one-tap camera scanning.
- **Live Health Diagnostics**: Live round-trip response speed, uptime, RAM consumption, and active modules.

---

## 🌟 Key Features

### 🎵 320kbps Music Engine (Vibra Music API)
- **Native DES Decryption**: Incorporates the exact DES-ECB decryption key (`38346591`) and bitrate selector from [Fortunehack45/Vibra_Music](https://github.com/Fortunehack45/Vibra_Music) to stream and download pristine 320kbps lossless MP3s with cover art and tags.
- **Spotify Link Resolver**: Resolves Spotify tracks via oEmbed and fetches matching high-bitrate audio streams.
- **YouTube Music Extractor**: High-quality Opus and MP3 audio downloads.

### 🎬 Universal Social Video Downloader (yt-dlp)
- Downloads full HD videos without watermarks from:
  - **YouTube** (1080p/4K video & audio)
  - **TikTok** (HD without watermark)
  - **Instagram** (Reels, video posts, carousels)
  - **X (Twitter)** (High-bitrate MP4)
  - **Facebook** (Public videos & reels)

### 🍿 Movie Downloader
- Searches movies across catalogs with automated multi-mirror fallback (`yts.mx`, `yts.lt`, `yts.pm`, `yts.do`).
- Delivers IMDb rating, year, runtime, synopsis, high-res poster, and copyable **magnet links** for 720p, 1080p, and 2160p (4K).

### 📱 Android APK Downloader
- Searches Android apps using the Aptoide public repository.
- Provides package details, version, icon, and direct `.apk` binary file downloads.

### 🚫 WhatsApp DM Anti-Delete (Strict 1-on-1 DMs)
- Automatically caches incoming messages in private DMs.
- When a contact revokes/deletes a message ("Delete for everyone"), the bot detects it, decrypts/recovers the content (text, photos, videos, voice notes, stickers, or documents), and forwards it directly to your private chat (`WA_OWNER_NUMBER`).
- **Excludes group chats** so your private chat is not spammed with deleted group messages.

### 👁️ View-Once Saver & Reaction Trigger
- Intercepts view-once images and videos in groups and DMs.
- **Emoji Reaction Shortcut**: React with ❤️ (love emoji) to any View-Once message to automatically save it and deliver it to your private chat!
- Or reply to any View-Once message with `.save`.

### 🧠 Universal AI Engine (Grok & OpenRouter)
- Native OpenAI-compatible REST integration:
  - **Grok (xAI)**: `grok-2-latest`, `grok-beta`
  - **OpenRouter**: `x-ai/grok-2-1212`, `meta-llama/llama-3.3-70b-instruct`, `deepseek/deepseek-chat`, etc.
  - **Google Gemini**: Native SDK fallback.

### 🏓 Live Diagnostics (`.ping` / `/ping`)
- Calculates real-time round-trip latency in milliseconds.
- Displays server uptime, memory usage, and runtime environment stats.

---

## 🏗️ Architecture

```
OmniBot Monorepo
│
├── packages/
│   └── core/                 # Shared Engine Core
│       ├── cache/            # DmMessageStore (Anti-Delete) & MediaCache (View-Once)
│       ├── services/
│       │   ├── music/        # JioSaavn 320kbps DES + Spotify + YT Music
│       │   ├── media/        # SocialDownloader (yt-dlp) + MovieDownloader + AppDownloader
│       │   ├── ai/           # UniversalAiService (Grok / OpenRouter / Gemini)
│       │   └── news/         # Google News RSS Aggregator
│       └── utils/            # SystemInfo (Latency, Uptime, Memory)
│
├── apps/
│   ├── whatsapp/             # WhatsApp Multi-Device (Baileys)
│   └── telegram/             # Telegram Bot (GrammY)
│
├── api/
│   └── index.ts              # Web Linking Dashboard, Health Checks & Webhooks
│
├── vercel.json               # Vercel Serverless Blueprint
├── Dockerfile                # Production Container for 24/7 Hosting
├── docker-compose.yml        # Self-Hosted VPS Deployment
├── render.yaml               # Render Cloud Blueprint
└── railway.json              # Railway Cloud Blueprint
```

---

## 🚀 Quick Start

### 1. Prerequisites
- Node.js 20+ (Node 22 recommended)
- `python3` and `yt-dlp` installed on system (pre-installed in Docker)

### 2. Installation
```bash
git clone <your-repo-url>
cd Bot
npm install
```

### 3. Environment Setup
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

| Variable | Description | Example / Default |
|---|---|---|
| `BOT_NAME` | Branding name for the bot | `"OmniBot"` |
| `BOT_PREFIX` | WhatsApp command trigger prefix | `"."` |
| `TELEGRAM_BOT_TOKEN` | Bot token from `@BotFather` | `"123456:ABC-DEF..."` |
| `WA_AUTH_METHOD` | WhatsApp linking mode (`pairing` or `qr`) | `"pairing"` |
| `WA_PHONE_NUMBER` | Bot WhatsApp phone number | `"2348012345678"` |
| `WA_OWNER_NUMBER` | Owner phone to receive recovered DMs | `"2348098765432"` |
| `WA_ANTI_DELETE_DM` | Recover deleted DM messages | `"true"` |
| `WA_AUTO_VIEW_STATUS` | Auto-view contact status stories | `"true"` |
| `AI_PROVIDER` | AI engine (`openrouter`, `grok`, `gemini`) | `"openrouter"` |
| `AI_API_KEY` | API Key for OpenRouter, xAI, or Gemini | `"sk-or-v1-..."` |
| `AI_MODEL` | AI Model name | `"x-ai/grok-2-1212"` |
| `PORT` | Web Dashboard and API port | `3000` |

### 4. Build & Launch
```bash
# Build TypeScript
npm run build

# Run Both Bots + Web Dashboard
npm run start:all
```
Open **`http://localhost:3000`** in your browser to view your live dashboard and connect WhatsApp!

---

## 💬 Command Directory

### WhatsApp (`.` prefix by default)

| Command | Usage & Syntax | Description |
|---|---|---|
| **`.ping`** | `.ping` (or `.speed`) | Check latency (ms), uptime, RAM and bot health |
| **`.help`** | `.help` (or `.menu`) | Display categorized command guide |
| **`.play`** | `.play <song title>` | Download 320kbps MP3 (Vibra Music engine) |
| **`.spotify`** | `.spotify <link>` | Download track audio from Spotify URL |
| **`.video`** | `.video <link>` | Universal video downloader (YT, TikTok, IG, FB, X) |
| **`.movie`** | `.movie <title>` | Search movie, get IMDb rating, synopsis & magnets |
| **`.apk`** | `.apk <app name>` | Search & download Android APK app |
| **`❤️ Reaction`** | React ❤️ to View-Once | Secretly saves View-Once media to private chat |
| **`.save`** | Reply to View-Once with `.save` | Decrypts & delivers View-Once to private chat |
| **`[Automatic]`** | Contact deletes DM message | Recovers deleted DM text/media & sends to owner |
| **`.pp`** | `.pp [@mention/reply]` | Download full-res user profile picture |
| **`.lock`** | `.lock` | Lock group chat (admins only can message) |
| **`.unlock`** | `.unlock` | Open group chat to all members |
| **`.kick`** | `.kick @member` | Remove participant from group |
| **`.ai`** | `.ai <question>` | Chat with Grok / OpenRouter AI |
| **`.news`** | `.news [tech/sports/world]` | Latest breaking news headlines |

### Telegram (`/` commands)

| Command | Usage & Syntax | Description |
|---|---|---|
| **`/ping`** | `/ping` | Real-time Telegram API latency & server stats |
| **`/help`** | `/help` or `/start` | Interactive inline button menu |
| **`/commands`**| `/commands` | Complete text reference of all commands |
| **`/music`** | `/music <title>` | Download 320kbps MP3 audio file |
| **`/spotify`**| `/spotify <url>` | Download audio from Spotify track |
| **`/dl`** | `/dl <url>` | Download TikTok, YouTube, IG, FB, X videos |
| **`/movie`** | `/movie <title>` | Movie ratings, synopsis & magnet links |
| **`/apk`** | `/apk <name>` | Search & upload Android APK file directly |
| **`/ai`** | `/ai <question>` | Ask Grok / OpenRouter AI |
| **`/news`** | `/news [category]` | Real-time news headlines |

---

## 🌐 Cloud Deployment (Vercel, Render, Railway, Fly.io, Docker & More)

Choose the hosting setup that fits your workflow:

| Platform | Blueprint / Config | 24/7 WhatsApp WebSocket | Telegram Bot | Dashboard + API | Persistent Storage |
|---|---|---|---|---|---|
| **Render** | [`render.yaml`](./render.yaml) + [`Dockerfile`](./Dockerfile) | ✅ Full 24/7 | ✅ Polling / Webhook | ✅ Built-in | ✅ Persistent Disk (`/app/auth`) or `WA_SESSION_DATA` |
| **Railway** | [`railway.json`](./railway.json) + [`Dockerfile`](./Dockerfile) | ✅ Full 24/7 | ✅ Polling / Webhook | ✅ Built-in | ✅ Railway Volume (`/app/auth`) |
| **Fly.io** | [`fly.toml`](./fly.toml) + [`Dockerfile`](./Dockerfile) | ✅ Full 24/7 | ✅ Polling / Webhook | ✅ Built-in | ✅ Fly Volume (`/app/auth`) |
| **Vercel** | [`vercel.json`](./vercel.json) + `api/index.ts` | ⚠️ Hybrid via `BOT_BACKEND_URL`\* | ✅ Native Webhook (`/api/telegram`) | ✅ Built-in | ✅ Firebase Realtime DB + `WA_SESSION_DATA` |
| **Koyeb / Coolify / CapRover / DO App Platform** | [`Dockerfile`](./Dockerfile) or [`Procfile`](./Procfile) | ✅ Full 24/7 | ✅ Polling / Webhook | ✅ Built-in | ✅ Volume at `DATA_DIR` (`/app/auth`) |
| **Heroku / Buildpacks** | [`Procfile`](./Procfile) (`npm start`) | ✅ Full 24/7 | ✅ Polling / Webhook | ✅ Built-in | ✅ `WA_SESSION_DATA` + Firebase |
| **Self-Hosted VPS / Local** | [`docker-compose.yml`](./docker-compose.yml) / [`ecosystem.config.cjs`](./ecosystem.config.cjs) | ✅ Full 24/7 | ✅ Polling / Webhook | ✅ Built-in | ✅ Local `./auth` directory |

> \* **Note on Vercel Serverless & WhatsApp:** Vercel Serverless Functions freeze immediately after responding to an HTTP request, so they cannot hold an always-on Baileys WebSocket connection 24/7 by themselves. On Vercel, the **Web Dashboard**, **Admin Console (`/admin`)**, **Firebase Cloud Sync**, and **Telegram Bot Webhook (`/api/telegram`)** run natively with zero configuration. For 24/7 WhatsApp bot uptime alongside a Vercel dashboard, deploy the worker to **Render, Railway, Fly.io, Koyeb, or a VPS** and set `BOT_BACKEND_URL=https://<your-worker-url>` in your Vercel Environment Variables — Vercel will automatically proxy live WhatsApp status, pairing, and automation controls to your 24/7 worker!

---

### 1. Deploy on Vercel (Dashboard + Telegram Webhook + Hybrid Proxy)
1. Fork or push this repository to GitHub.
2. Import the project into [Vercel](https://vercel.com/) — Vercel automatically detects `vercel.json`, installs dependencies, builds all workspaces (`npm run build`), and deploys `api/index.ts`.
3. Add your environment variables in **Project Settings → Environment Variables** (e.g., `BOT_NAME`, `AI_API_KEY`, `TELEGRAM_BOT_TOKEN`, `FIREBASE_DATABASE_URL`, `ADMIN_PANEL_SECRET`, and optionally `BOT_BACKEND_URL` pointing to your 24/7 WhatsApp worker).
4. Deploy! Your Web Dashboard is live at `https://<your-project>.vercel.app/`, health checks at `/api/health`, and Telegram webhook at `/api/telegram`.
5. *(Optional Telegram Webhook)* Point Telegram to Vercel:
   ```bash
   curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://<your-project>.vercel.app/api/telegram"
   ```

### 2. Deploy 24/7 on Render
1. Go to [Render](https://render.com/) → **New → Blueprint** and connect this repository.
2. Render automatically reads `render.yaml` and builds the included `Dockerfile` (with Node.js 22, `yt-dlp`, `ffmpeg`, `/api/health` health checks, and a 1GB persistent disk mounted at `/app/auth`).
3. Fill in the secret environment variables (`WA_PHONE_NUMBER`, `WA_OWNER_NUMBER`, `AI_API_KEY`, `TELEGRAM_BOT_TOKEN`, etc.).
4. Open your Render URL in a browser to link WhatsApp via 8-digit pairing code or QR code!
   > **Render Free Tier Tip:** To run on Render's `$0` Free plan, change `plan: starter` to `plan: free`, remove the `disk:` block from `render.yaml`, and save your `WA_SESSION_DATA` (copied from the Dashboard after pairing) + `FIREBASE_DATABASE_URL` in Render's Environment Variables so your session survives restarts.

### 3. Deploy 24/7 on Railway
1. Create a new project on [Railway](https://railway.app/) → **Deploy from GitHub Repo**.
2. Railway automatically detects `railway.json` and `Dockerfile`, builds the production image, and monitors `/api/health`.
3. Add a **Railway Volume** mounted at `/app/auth` (matching `DATA_DIR=/app/auth`) to persist WhatsApp credentials across redeploys.

### 4. Deploy 24/7 on Fly.io
```bash
fly launch --no-deploy
fly volumes create bot_auth --size 1 --region iad
fly secrets set AI_API_KEY="your-key" WA_OWNER_NUMBER="2348012345678"
fly deploy
```
Fly automatically uses `fly.toml` and `Dockerfile` with `min_machines_running = 1` so WhatsApp never sleeps.

### 5. Deploy on Koyeb, Coolify, DigitalOcean App Platform, CapRover, or Heroku
- **Docker-capable hosts (Koyeb, Coolify, CapRover, DO App Platform, Zeabur):** Point directly to this repo's `Dockerfile`, set health check path to `/api/health`, and optionally mount a persistent volume at `/app/auth` (or any path set via `DATA_DIR`).
- **Buildpack / Node hosts (Heroku, Render Native Node, Pterodactyl):** Set Build Command to `npm install && npm run build` and Start Command to `npm start` (uses `Procfile` -> `node dist/server.js`).

### 6. Deploy on Self-Hosted VPS (Docker Compose or PM2)
**With Docker Compose (Recommended — includes `yt-dlp` & `ffmpeg`):**
```bash
cp .env.example .env
# Edit .env with your keys
docker compose up -d --build
docker compose logs -f
```

**With PM2 (Bare Metal Node 20+):**
```bash
npm install
npm run build
npx pm2 start ecosystem.config.cjs
npx pm2 save
```

---

## 🧪 Automated Testing

Run the test suite across all engines:
```bash
npm test
```
```
✔ DmMessageStore caches 1-on-1 DM messages
✔ DmMessageStore strictly rejects group chat messages
✔ UniversalAiService returns configuration guide if no API key is provided
✔ AppDownloader searchApps returns results
✔ JioSaavnService stream selection (320kbps)
✔ JioSaavnService decrypt empty string returns empty
✔ NewsService getLatestNews returns valid articles
✔ MovieDownloader searchMovies returns movie results with magnet links
✔ SystemInfo formatUptime formats durations accurately
✔ SystemInfo getMemoryUsage returns valid MB readings
✔ SystemInfo getStats returns complete snapshot

11 passing (0 failures)
```

---

## 📄 License
Distributed under the **MIT License**. Built with ❤️ for speed, reliability, and privacy.


