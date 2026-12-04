# x-post-preview

**Real-device-calibrated X (Twitter) iOS + Web dual first-impression feed previewer, with a zero-server Slack Socket Mode bot.**

**基于真机截图校准的 X（Twitter）手机端 + 网页端「第一眼信息流」双端预览工具，内置零公网部署的 Slack Socket Mode 自动回复机器人。**

![X Post Dual Preview](docs/demo-preview.png)

---

## Why / 为什么做这个？

Before publishing a long-form post, carousel, or video on X (Twitter), what your audience actually sees on **first scroll** is very different from the composer box:

- **iOS (390pt)**: Strictly folds at **9 visual lines** (including blank lines) with inline `... Show more` / `... 显示更多`. Putting your hook on line 10 means most mobile readers never see it.
- **Web (600px)**: Uses X's weighted character engine (CJK / Emoji = `2`, URL = `23`, ASCII = `1`), folding around **275 weight** snapped to the nearest sentence boundary with a newline `显示更多`.
- **Multi-image carousel (2–4 images)**: Both iOS and Web crop the first image into a **`~1.175:1`** horizontal card with the second image peeking from the right — wide 16:9 graphics often lose edge text unless checked beforehand.
- **Video first frame**: Shows clean Frame 0 without an intrusive blue play button covering the center of your cover.

This tool lets you check **iOS + Web side-by-side** in a minimal local web UI, via CLI, or directly inside your team's **Slack** review channel.

---

## Features / 核心特性

- **1:1 Calibrated Dual Feed Preview**: Real-time iPhone (390pt) + Web (600px) side-by-side preview in Light & Dark themes.
- **Zero-Framework Frontend**: Single self-contained [`index.html`](index.html) — even works offline by opening directly in a browser.
- **One-Click PNG Export & Slack Push**: Export high-DPI dual preview PNG locally or push directly to a Slack channel.
- **Zero-Server Slack Socket Mode Bot** (`server.js`):
  - No public domain, reverse proxy, or ngrok needed — runs anywhere with outbound WebSocket access (Node.js ≥ 22, zero external runtime dependencies beyond `playwright-core` for headless screenshots).
  - **Dedicated review channel** (`SLACK_CHANNEL_ID`): Automatically replies when a top-level message contains **both copy and image/video** (ignores text-only chats, screenshot-only drops, and thread banter).
  - **On-demand `@X-Preview` / DM**: Mention the bot in any channel (or DM it directly) to preview any combination (text-only, image/video-only, carousel, or video).
  - **Thread + Channel Broadcast**: Replies inside the original post's thread **and** simultaneously broadcasts the preview image to the main channel (`reply_broadcast: true` via Slack `slack_file` image block).
  - **Dark mode on demand**: Add `#dark` or `#纯黑` anywhere in the Slack message to render the pure-black X theme.
- **Headless CLI Renderer** (`render_slack_preview.js`): Scriptable PNG rendering for CI, content pipelines, or custom bots.

---

## Quick Start / 快速开始

### 1. Standalone Web UI (Zero Install)

Simply open [`index.html`](index.html) in Chrome/Safari — paste copy, drag & drop 1–4 images or 1 video, and export PNG immediately.

### 2. Local Server + Slack Bot

**Requirements**: Node.js `>= 22` (uses native `fetch` and `WebSocket`) + Google Chrome / Chromium installed locally.

```bash
git clone https://github.com/hajimiquan-cyber/x-post-preview.git
cd x-post-preview
npm install
cp .env.example .env
```

Edit `.env` to customize your profile name/handle/avatar (and Slack tokens if enabling the bot), then start:

```bash
npm start
```

Open `http://127.0.0.1:8765/` in your browser.

### 3. Headless CLI Rendering

```bash
node render_slack_preview.js \
  --text "Your post copy here" \
  --media ./slide1.png ./slide2.png \
  --theme light \
  --out ./preview.png
```

Supports `--text-file <path>`, `--media <files...>`, `--theme light|dark`, and `--out <path>`.

---

## Slack Bot Setup / 3 分钟接入 Slack

See the step-by-step guide in **[SLACK_SETUP.md](SLACK_SETUP.md)** and the ready-to-import **[slack-app-manifest.yaml](slack-app-manifest.yaml)**.

### Trigger Rules Summary / Slack 触发规则

| Scenario | Auto-Trigger? | Behavior |
| :--- | :---: | :--- |
| Dedicated channel (`SLACK_CHANNEL_ID`): **Copy + 1–4 images or 1 video** | ✅ Auto | Replies in thread + broadcasts to channel |
| Dedicated channel: text-only chat / image-only drop / thread reply | ❌ Ignored | Keeps the channel quiet |
| Any channel with **`@X-Preview`** mention | ✅ Always | Previews any combination (deduplicated) |
| Direct Message to **`@X-Preview`** | ✅ Always | Private dual preview reply |

---

## Configuration (`.env`)

| Variable | Description |
| :--- | :--- |
| `SLACK_BOT_TOKEN` | Slack Bot User OAuth Token (`xoxb-...`) |
| `SLACK_APP_TOKEN` | Slack App-Level Token with `connections:write` (`xapp-...`) |
| `SLACK_CHANNEL_ID` | Optional dedicated channel ID (`C...`) for auto-preview & web one-click push |
| `PREVIEW_THEME` | Default theme: `light` (default) or `dark` |
| `PROFILE_NAME` | Display name shown on the preview card (default: `X Creator`) |
| `PROFILE_HANDLE` | Handle shown on the preview card (default: `@x_creator`) |
| `PROFILE_AVATAR` | Optional avatar URL or relative local image path |
| `PORT` | Local web server port (default: `8765`) |
| `CHROME_PATH` | Optional custom Chrome/Chromium binary path (auto-detected by default) |

---

## License

[MIT](LICENSE)
