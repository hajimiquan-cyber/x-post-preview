#!/usr/bin/env node
/**
 * Headless Dual-End Preview Renderer (shared by CLI & Slack Bot)
 *
 * Usage:
 *   node render_slack_preview.js --text "Your post copy" --media img1.png img2.png --out preview.png
 *   node render_slack_preview.js --text-file post.txt --media clip.mp4 --theme dark --out preview.png
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    'playwright-core',
    'playwright',
    path.join(os.homedir(), 'node_modules', 'playwright-core')
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {}
  }
  throw new Error('playwright-core not found. Run `npm install` first.');
}

function detectChromeExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser'
          ];
  return candidates.find(p => p && fs.existsSync(p)) || undefined;
}

const { chromium } = loadPlaywright();
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v']);

async function renderDualPreview({ text = '', mediaFiles = [], theme = 'light', profile = null, outPath = null } = {}) {
  const executablePath = detectChromeExecutable();
  const launchOpts = {
    args: ['--allow-file-access-from-files', '--no-sandbox']
  };
  if (executablePath) launchOpts.executablePath = executablePath;

  const browser = await chromium.launch(launchOpts);
  try {
    const page = await browser.newPage({ viewport: { width: 1140, height: 920 }, deviceScaleFactor: 2 });
    const htmlUrl = 'file://' + path.resolve(__dirname, 'index.html') + '?headless=1';
    await page.goto(htmlUrl, { waitUntil: 'networkidle' });

    const mediaPayload = mediaFiles.map(fp => {
      const abs = path.resolve(fp);
      const ext = path.extname(abs).toLowerCase();
      const isVid = VIDEO_EXTS.has(ext);
      return {
        kind: isVid ? 'video' : 'image',
        name: path.basename(abs),
        src: 'file://' + abs,
        w: 1920,
        h: 1080
      };
    });

    const profilePayload = profile ? { ...profile } : null;
    if (profilePayload && profilePayload.avatar && !/^https?:|^data:|^file:/i.test(profilePayload.avatar)) {
      const absAv = path.resolve(__dirname, profilePayload.avatar);
      if (fs.existsSync(absAv)) profilePayload.avatar = 'file://' + absAv;
    }

    await page.evaluate(async ({ text, media, theme, profile }) => {
      const resolved = [];
      for (const m of media) {
        if (m.kind === 'image') {
          const dim = await new Promise(res => {
            const im = new Image();
            im.onload = () => res({ w: im.naturalWidth, h: im.naturalHeight });
            im.onerror = () => res({ w: m.w, h: m.h });
            im.src = m.src;
          });
          resolved.push({ ...m, ...dim });
        } else {
          const dim = await new Promise(res => {
            const v = document.createElement('video');
            v.preload = 'metadata';
            v.onloadedmetadata = () => res({ w: v.videoWidth || m.w, h: v.videoHeight || m.h, duration: v.duration || 0 });
            v.onerror = () => res({ w: m.w, h: m.h, duration: 0 });
            v.src = m.src;
          });
          resolved.push({ ...m, ...dim });
        }
      }
      window.setPreviewPost({ text, media: resolved, theme, profile });
    }, { text, media: mediaPayload, theme, profile: profilePayload });

    // Wait for images to decode and video frames to settle on frame 0
    await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('#stage img'));
      await Promise.all(imgs.map(i => i.complete ? Promise.resolve() : new Promise(r => { i.onload = r; i.onerror = r; })));
      const vids = Array.from(document.querySelectorAll('#stage video'));
      await Promise.all(vids.map(v => new Promise(r => {
        const done = () => setTimeout(r, 120);
        if (v.readyState >= 2) { try { v.currentTime = 0.05; } catch {} done(); return; }
        v.addEventListener('loadeddata', () => { try { v.currentTime = 0.05; } catch {} done(); }, { once: true });
        setTimeout(r, 2500);
      })));
    });
    await page.waitForTimeout(250);

    const stage = await page.$('#stage');
    const pngBuffer = await stage.screenshot(outPath ? { path: path.resolve(outPath) } : {});
    return pngBuffer;
  } finally {
    await browser.close();
  }
}

module.exports = { renderDualPreview };

if (require.main === module) {
  const args = { text: '', textFile: '', media: [], theme: 'light', out: 'slack_preview.png' };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === '--text') args.text = process.argv[++i] || '';
    else if (a === '--text-file') args.textFile = process.argv[++i] || '';
    else if (a === '--theme') args.theme = process.argv[++i] || 'light';
    else if (a === '--out') args.out = process.argv[++i] || 'slack_preview.png';
    else if (a === '--media') {
      while (process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) args.media.push(process.argv[++i]);
    }
  }
  if (args.textFile) args.text = fs.readFileSync(args.textFile, 'utf8').trim();
  renderDualPreview({ text: args.text, mediaFiles: args.media, theme: args.theme, outPath: args.out })
    .then(() => console.log('Saved:', path.resolve(args.out)))
    .catch(err => { console.error(err); process.exit(1); });
}
