#!/usr/bin/env node
/**
 * 推特双端预览 · 统一本地服务 + Slack Socket Mode 自动回复 Bot
 * 零外部 npm 依赖（直接用 Node 22 内置 fetch + WebSocket + 本地 Playwright）
 *
 * 功能：
 *  1. http://127.0.0.1:8765 托管极简双端预览网页（支持 MP4 Range 播放）
 *  2. POST /api/slack/send 接收网页「发到 Slack」一键推送预览图到指定频道
 *  3. Slack Socket Mode 常驻监听：
 *     - 在 SLACK_CHANNEL_ID 指定频道直接发文案 + 图/视频，自动在同条 Thread 回复双端预览图
 *     - 在任意频道 @推特双端预览，自动在同条 Thread 回复双端预览图
 *     - 私信 Bot 发文案 + 图/视频，私下回复双端预览图
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderDualPreview } = require('./render_slack_preview');

// ================= 1. 读取 .env =================
function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  const env = { ...process.env };
  if (fs.existsSync(envPath)) {
    for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!env[k]) env[k] = v;
    }
  }
  return env;
}

const ENV = loadEnv();
const PORT = Number(ENV.PORT || 8765);
const SLACK_BOT_TOKEN = (ENV.SLACK_BOT_TOKEN || '').trim();
const SLACK_APP_TOKEN = (ENV.SLACK_APP_TOKEN || '').trim();
const SLACK_CHANNEL_ID = (ENV.SLACK_CHANNEL_ID || '').trim();
const DEFAULT_THEME = ENV.PREVIEW_THEME === 'dark' ? 'dark' : 'light';
const PROFILE = {
  name: (ENV.PROFILE_NAME || '').trim(),
  handle: (ENV.PROFILE_HANDLE || '').trim(),
  avatar: (ENV.PROFILE_AVATAR || '').trim()
};

let botConnected = false;
let botUserId = '';

// ================= 2. Slack Web API 封装（新版 3 步文件上传，零废弃接口） =================
async function slackPost(method, body, token = SLACK_BOT_TOKEN, isForm = false) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (isForm) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
    payload = new URLSearchParams(body).toString();
  } else {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`https://slack.com/api/${method}`, { method: 'POST', headers, body: payload });
  const data = await res.json();
  if (!data.ok) throw new Error(`Slack ${method} 失败: ${data.error || JSON.stringify(data)}`);
  return data;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function uploadPngToSlack({ pngBuffer, filename, title, channelId, threadTs, initialComment, replyBroadcast = false }) {
  // Step 1: 申请上传 URL
  const up = await slackPost('files.getUploadURLExternal', {
    filename,
    length: String(pngBuffer.length)
  }, SLACK_BOT_TOKEN, true);

  // Step 2: 上传二进制 PNG
  const putRes = await fetch(up.upload_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: pngBuffer
  });
  if (!putRes.ok) throw new Error(`Slack 上传文件字节失败: HTTP ${putRes.status}`);

  // Step 3A: 频道内「回复 Thread + 同时发送到频道」模式
  // Slack 的 files.completeUploadExternal 不支持 reply_broadcast，需先完成私有上传，再用 chat.postMessage(reply_broadcast: true) + slack_file 图片块投递
  if (threadTs && replyBroadcast) {
    await slackPost('files.completeUploadExternal', {
      files: [{ id: up.file_id, title }]
    });

    // 等 Slack 异步生成图片元数据（通常 0.5~1.5s），避免 image block 报 invalid_blocks
    for (let i = 0; i < 8; i++) {
      await sleep(i === 0 ? 600 : 700);
      try {
        const info = await slackPost('files.info', { file: up.file_id }, SLACK_BOT_TOKEN, true);
        if (info.file && (info.file.thumb_360 || info.file.original_w)) {
          break;
        }
      } catch {}
    }

    const blocks = [];
    if (initialComment) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: initialComment } });
    }
    blocks.push({
      type: 'image',
      title: { type: 'plain_text', text: title },
      slack_file: { id: up.file_id },
      alt_text: title
    });

    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await slackPost('chat.postMessage', {
          channel: channelId,
          thread_ts: threadTs,
          reply_broadcast: true,
          text: initialComment || title,
          blocks
        });
      } catch (err) {
        lastErr = err;
        await sleep(900);
      }
    }
    console.warn(`[Slack] reply_broadcast 图片块发送失败 (${lastErr?.message})，回退为直接发送到频道...`);
    // 回退：重新上传并直接发到频道主消息流，确保频道内可见
    return await uploadPngToSlack({ pngBuffer, filename, title, channelId, threadTs: undefined, initialComment, replyBroadcast: false });
  }

  // Step 3B: 普通上传（私信 / 网页一键发频道）
  const completeBody = {
    files: [{ id: up.file_id, title }],
    channel_id: channelId
  };
  if (threadTs) completeBody.thread_ts = threadTs;
  if (initialComment) completeBody.initial_comment = initialComment;
  return await slackPost('files.completeUploadExternal', completeBody);
}

async function addReaction(channel, timestamp, name) {
  try { await slackPost('reactions.add', { channel, timestamp, name }); } catch {}
}
async function removeReaction(channel, timestamp, name) {
  try { await slackPost('reactions.remove', { channel, timestamp, name }); } catch {}
}

// 清洗 Slack 文本里的 <@UXXXX> 提及、链接包装和 HTML 实体
function cleanSlackText(raw) {
  if (!raw) return '';
  let s = raw
    .replace(/<@[A-Z0-9]+(\|[^>]+)?>/g, '') // 去掉 @Bot 提及
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$1') // 还原带别名链接
    .replace(/<(https?:\/\/[^>]+)>/g, '$1') // 还原裸链接
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
  return s;
}

// ================= 3. Slack Socket Mode 自动监听 Bot =================
const seenEvents = new Set();
const seenMessages = new Set(); // 按 channel:ts 去重，防止专属频道里同时 @Bot 触发 message + app_mention 双重回复
let renderQueue = Promise.resolve(); // 串行渲染避免同时拉起多个 Chrome

async function handleSlackEvent(event) {
  if (!event) return;
  // 忽略机器人自己及编辑/删除消息（允许普通消息、file_share、app_mention）
  if (event.bot_id || (botUserId && event.user === botUserId)) return;
  if (event.subtype && event.subtype !== 'file_share') return;

  const isMention = event.type === 'app_mention';
  const isDm = event.channel_type === 'im';
  const isWatchedChannel = SLACK_CHANNEL_ID && event.channel === SLACK_CHANNEL_ID;
  const isThreadReply = Boolean(event.thread_ts && event.thread_ts !== event.ts);

  // 触发规则：
  // 1) @Bot 随时触发（包括 Thread 里 @Bot，不限纯文/纯图/图文/视频）
  // 2) 私信 Bot 随时触发（不限纯文/纯图/图文/视频）
  // 3) 专属评审频道里的顶层新消息：必须同时包含「文案 + 图/视频」才自动触发（纯文字讨论或随手发截图不打扰）
  if (!isMention && !isDm) {
    if (!isWatchedChannel || isThreadReply) return;
  }

  let text = cleanSlackText(event.text || '');
  const files = Array.isArray(event.files) ? event.files : [];
  const validFiles = files.filter(f => f.mimetype && (f.mimetype.startsWith('image/') || f.mimetype.startsWith('video/')));

  // 支持消息里写 #dark / #纯黑 / #深色 / --dark 临时切深色预览
  let theme = DEFAULT_THEME;
  if (/(^|\s)(#dark|#纯黑|#深色|--dark)(\s|$)/i.test(text)) {
    theme = 'dark';
    text = text.replace(/(^|\s)(#dark|#纯黑|#深色|--dark)(\s|$)/gi, ' ').trim();
  }

  // 专属频道未 @Bot 时，收紧为必须「文案 + 图/视频」同时存在才自动触发
  if (!isMention && !isDm) {
    if (!validFiles.length || !text.length) return;
  } else {
    // @Bot 或私信：至少有文案或图/视频之一即可触发
    if (!validFiles.length && !text.length) return;
  }

  // 按 channel:ts 去重（放在过滤条件之后，防止专属频道里对纯文/纯图 @Bot 时被先到达的 message 事件误拦截）
  const msgKey = `${event.channel}:${event.ts}`;
  if (seenMessages.has(msgKey)) return;
  seenMessages.add(msgKey);
  if (seenMessages.size > 500) seenMessages.delete(seenMessages.values().next().value);

  console.log(`[Slack] 收到预览请求 channel=${event.channel} files=${validFiles.length} textLen=${text.length}`);
  await addReaction(event.channel, event.ts, 'eyes');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsim-'));
  try {
    // 优先 1 个视频，否则最多 4 张图
    const vidFile = validFiles.find(f => f.mimetype.startsWith('video/'));
    const chosen = vidFile ? [vidFile] : validFiles.filter(f => f.mimetype.startsWith('image/')).slice(0, 4);

    const localMedia = [];
    for (let i = 0; i < chosen.length; i++) {
      const f = chosen[i];
      const dlUrl = f.url_private_download || f.url_private;
      if (!dlUrl) continue;
      const r = await fetch(dlUrl, { headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` } });
      if (!r.ok) throw new Error(`下载 Slack 附件失败: HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      const ext = path.extname(f.name || '') || (f.mimetype.startsWith('video/') ? '.mp4' : '.png');
      const fp = path.join(tmpDir, `media_${i}${ext}`);
      fs.writeFileSync(fp, buf);
      localMedia.push(fp);
    }

    const pngBuffer = await renderDualPreview({ text, mediaFiles: localMedia, theme, profile: PROFILE });
    await uploadPngToSlack({
      pngBuffer,
      filename: `X双端预览_${Date.now()}.png`,
      title: 'X 手机端 + 网页端双端第一眼预览',
      channelId: event.channel,
      threadTs: event.thread_ts || event.ts,
      initialComment: '手机端（左）+ 网页端（右）实际刷到的第一眼效果 👇',
      replyBroadcast: !isDm
    });
    await removeReaction(event.channel, event.ts, 'eyes');
    await addReaction(event.channel, event.ts, 'white_check_mark');
    console.log(`[Slack] 已回复双端预览图到 thread=${event.thread_ts || event.ts}`);
  } catch (err) {
    console.error('[Slack] 处理失败:', err.message);
    await removeReaction(event.channel, event.ts, 'eyes');
    await addReaction(event.channel, event.ts, 'x');
    try {
      await slackPost('chat.postMessage', {
        channel: event.channel,
        thread_ts: event.thread_ts || event.ts,
        text: `生成双端预览失败：${err.message}`
      });
    } catch {}
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function startSocketMode() {
  if (!SLACK_BOT_TOKEN || !SLACK_APP_TOKEN) {
    console.log('[Slack] 未检测到完整 Token（需在 .env 填写 SLACK_BOT_TOKEN 与 SLACK_APP_TOKEN），当前仅启用本地网页预览。');
    return;
  }
  try {
    const auth = await slackPost('auth.test', {});
    botUserId = auth.user_id || '';
    console.log(`[Slack] Bot 身份已验证: ${auth.user} (${botUserId}) @ ${auth.team}`);
  } catch (err) {
    console.error('[Slack] Bot Token 验证失败:', err.message);
    return;
  }

  let retryMs = 2000;
  async function connect() {
    let settled = false;
    function scheduleReconnect(reason) {
      if (settled) return;
      settled = true;
      botConnected = false;
      console.log(`[Slack] ${reason}，${retryMs / 1000}s 后自动重连...`);
      setTimeout(connect, retryMs);
      retryMs = Math.min(30000, retryMs * 2);
    }

    try {
      const open = await slackPost('apps.connections.open', {}, SLACK_APP_TOKEN, true);
      const ws = new WebSocket(open.url);

      ws.addEventListener('open', () => {
        botConnected = true;
        retryMs = 2000;
        console.log('[Slack] Socket Mode 已连接，正在监听频道消息、私信与 @提及...');
      });

      ws.addEventListener('message', ev => {
        let env;
        try { env = JSON.parse(String(ev.data)); } catch { return; }
        if (env.envelope_id) {
          try { ws.send(JSON.stringify({ envelope_id: env.envelope_id })); } catch {}
        }
        if (env.type === 'hello') {
          botConnected = true;
          console.log('[Slack] Socket Mode 握手完成 (hello received)');
          return;
        }
        if (env.type === 'disconnect') {
          console.log('[Slack] 收到重连指令，重新建立 Socket...');
          try { ws.close(); } catch {}
          scheduleReconnect('收到 Slack disconnect');
          return;
        }
        if (env.type === 'events_api' && env.payload) {
          const eid = env.payload.event_id;
          if (eid) {
            if (seenEvents.has(eid)) return;
            seenEvents.add(eid);
            if (seenEvents.size > 500) seenEvents.delete(seenEvents.values().next().value);
          }
          renderQueue = renderQueue.then(() => handleSlackEvent(env.payload.event)).catch(console.error);
        }
      });

      ws.addEventListener('close', ev => {
        scheduleReconnect(`Socket 连接断开 (code=${ev.code})`);
      });

      ws.addEventListener('error', err => {
        const detail = err?.error?.cause?.message || err?.error?.message || err?.message || String(err);
        console.error('[Slack] Socket 错误:', detail);
        try { ws.close(); } catch {}
        scheduleReconnect('Socket 出错');
      });
    } catch (err) {
      scheduleReconnect(`Socket 连接失败: ${err.message}`);
    }
  }
  connect();
}

// ================= 4. 本地 HTTP 服务（静态文件 + Range 视频流 + 一键推 Slack API） =================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8'
};

function readJsonBody(req, maxBytes = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('JSON 格式无效')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = decodeURIComponent(urlObj.pathname);

  // API: 查询 Slack 状态与自定义 Profile
  if (req.method === 'GET' && pathname === '/api/slack/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      configured: Boolean(SLACK_BOT_TOKEN),
      socketConfigured: Boolean(SLACK_BOT_TOKEN && SLACK_APP_TOKEN),
      botConnected,
      channelId: SLACK_CHANNEL_ID,
      profile: PROFILE
    }));
    return;
  }

  // API: 网页模拟器一键推送双端预览图到 Slack
  if (req.method === 'POST' && pathname === '/api/slack/send') {
    try {
      if (!SLACK_BOT_TOKEN) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '尚未配置 .env 中的 SLACK_BOT_TOKEN，请先按 SLACK_SETUP.md 填入后重启服务' }));
        return;
      }
      const body = await readJsonBody(req);
      const channelId = (body.channelId || SLACK_CHANNEL_ID || '').trim();
      if (!channelId) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '未指定目标频道 ID（请在 .env 填 SLACK_CHANNEL_ID 或弹窗输入）' }));
        return;
      }
      const b64 = String(body.pngBase64 || '').replace(/^data:image\/png;base64,/, '');
      if (!b64) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '缺少预览图数据' }));
        return;
      }
      const pngBuffer = Buffer.from(b64, 'base64');
      const previewSnippet = (body.text || '').trim().split('\n')[0].slice(0, 60);
      await uploadPngToSlack({
        pngBuffer,
        filename: `X双端预览_${Date.now()}.png`,
        title: previewSnippet || 'X 双端预览',
        channelId,
        initialComment: body.text ? `待发布推文双端预览：\n>${previewSnippet}${previewSnippet.length >= 60 ? '…' : ''}` : '待发布推文双端预览 👇'
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, channelId }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // 静态文件服务（禁止访问 .env）
  const relPath = pathname === '/' ? '/index.html' : pathname;
  if (relPath.includes('..') || path.basename(relPath).startsWith('.env')) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  const fullPath = path.join(__dirname, relPath);
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }

  const stat = fs.statSync(fullPath);
  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';

  // 支持 Range 请求（保证 Chrome 播放/定位 MP4 首帧顺滑无报错）
  if (req.headers.range) {
    const m = req.headers.range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': mime
      });
      fs.createReadStream(fullPath, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Content-Type': mime
  });
  fs.createReadStream(fullPath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Server] 推特双端预览已启动: http://127.0.0.1:${PORT}/`);
  startSocketMode();
});
