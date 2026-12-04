# Slack Bot Setup Guide / Slack 机器人接入指南

This bot uses **Slack Socket Mode**, so it runs directly on your laptop or internal machine — **no public IP, domain, HTTPS certificate, or ngrok required**.

---

## Step 1: Create the Slack App from Manifest (1 min)

1. Open [https://api.slack.com/apps](https://api.slack.com/apps) and click **Create New App → From a manifest**.
2. Choose your Workspace and switch to the **YAML** tab.
3. Paste the full contents of [`slack-app-manifest.yaml`](slack-app-manifest.yaml) and click **Next → Create**.

> The manifest already enables Socket Mode, Messages Tab DMs (`messages_tab_read_only_enabled: false`), and all required scopes (`app_mentions:read`, `channels:history`, `groups:history`, `im:history`, `chat:write`, `files:read`, `files:write`, `reactions:write`).

---

## Step 2: Generate Tokens & Install to Workspace (1 min)

1. **App-Level Token (`SLACK_APP_TOKEN`)**:
   - Go to **Basic Information → App-Level Tokens → Generate Token and Scopes**.
   - Name it e.g. `socket-token`, add scope **`connections:write`**, and copy the **`xapp-...`** token.
2. **Bot Token (`SLACK_BOT_TOKEN`)**:
   - Go to **OAuth & Permissions → Install to Workspace → Allow**.
   - Copy the **`xoxb-...`** Bot User OAuth Token.

---

## Step 3: Configure `.env` & Start (1 min)

```bash
cp .env.example .env
```

Fill in `.env`:

```env
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_CHANNEL_ID=C0123456789   # Optional: dedicated review channel
PROFILE_NAME=Your Brand
PROFILE_HANDLE=@yourhandle
```

Start the service:

```bash
npm start
```

When you see:

```text
[Server] 推特双端预览已启动: http://127.0.0.1:8765/
[Slack] Socket Mode 握手完成 (hello received)
```

Invite the bot to your channel by typing `/invite @X-Preview` in Slack — you're live!
