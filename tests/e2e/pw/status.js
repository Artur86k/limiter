// End-to-end test of the Adaptive Audio Limiter in Playwright Chromium.
const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const EXE = path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1228/chrome-win64/chrome.exe');
const EXT = process.argv[2];
const AUTOPLAY = process.argv[3] !== 'noautoplay';
const BASE = 'http://localhost:18765/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

// Make the popup (opened as a tab) target the tab opened just before it.
const INIT = `(() => {
  if (!globalThis.chrome || !chrome.tabs) return;
  const orig = chrome.tabs.query.bind(chrome.tabs);
  const patched = async (q) => {
    if (q && q.active && q.currentWindow) {
      const me = await chrome.tabs.getCurrent();
      const all = (await orig({})).filter(t => !me || t.id !== me.id).sort((a,b) => b.id - a.id);
      return all.length ? [all[0]] : [];
    }
    return orig(q);
  };
  try { chrome.tabs.query = patched; } catch (e) {}
  if (chrome.tabs.query !== patched) Object.defineProperty(chrome.tabs, 'query', { value: patched });
})();`;

(async () => {
  const userDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'limtest-'));
  const args = [
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--headless=new',
  ];
  if (AUTOPLAY) args.push('--autoplay-policy=no-user-gesture-required');
  const ctx = await chromium.launchPersistentContext(userDir, {
    executablePath: EXE, headless: false, args, viewport: { width: 900, height: 700 },
  });

  const logs = [];
  const watch = (page, label) => {
    page.on('console', (m) => { if (m.type() === 'error' || /Limiter|limiter/.test(m.text())) logs.push(`[${label}] ${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => logs.push(`[${label}] PAGEERROR: ${e.message}`));
  };

  async function openContent(file) {
    const p = await ctx.newPage();
    watch(p, file);
    await p.goto(BASE + file);
    await sleep(800);
    return p;
  }

  let extId = null;
  async function openPopup() {
    const p = await ctx.newPage();
    watch(p, 'popup');
    await p.addInitScript(INIT);
    await p.goto(`chrome-extension://${extId}/popup.html`);
    await sleep(600);
    return p;
  }
  const status = (pp) => pp.textContent('#status');
  async function clickPower(pp) {
    await pp.click('#powerBtn');
    await pp.waitForFunction(() => !/Starting/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
    await sleep(300);
    return status(pp);
  }

  const page = await openContent('detached.html');
  extId = (await page.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl)).split('/')[2];
  const pp = await openPopup();
  await pp.setViewportSize({ width: 346, height: 600 });
  const msgs = ['Ready — click the power button to start','Starting…','Processing audio ✓','Active — click the page once to start audio','Limiter stopped',
    'Failed to start. Make sure the page is playing audio.',"Can't run on this page (browser and Web Store pages are protected).",
    'Not ready on this page. Reload the page and try again.','The extension was updated. Reload this page to use the new version.',
    'No audio or video found. Start playback and try again.','No audio sources found on this page',
    "Failed to execute 'createMediaElementSource' on 'AudioContext': HTMLMediaElement already connected previously to a different MediaElementSourceNode."];
  const r = await pp.evaluate((msgs) => {
    const st = document.getElementById('status'), bar = st.parentElement;
    return msgs.map(m => { setStatus(m, 'error'); const lines = Math.round(st.scrollHeight / 12);
      return { bar: bar.getBoundingClientRect().height, lines, cut: st.classList.contains('scrolling') ? 'SCROLLS ' + st.style.getPropertyValue('--status-shift') + ' / ' + st.style.getPropertyValue('--status-time') : 'fits', body: document.body.scrollHeight, m: m.slice(0, 48) }; });
  }, msgs);
  for (const x of r) console.log(`bar ${x.bar}px  lines ${x.lines}  ${x.cut}  popup ${x.body}px  ${x.m}`);
  await pp.evaluate(() => setStatus('The extension was updated. Reload this page to use the new version.', 'error'));
  await pp.screenshot({ path: '../status.png', clip: { x: 0, y: 0, width: 346, height: 90 } });
  await sleep(4000);
  await pp.screenshot({ path: '../status2.png', clip: { x: 0, y: 0, width: 346, height: 90 } });
  await ctx.close();
})();
