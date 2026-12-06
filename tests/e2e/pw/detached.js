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
  const st = await clickPower(pp);
  check('detached new Audio(): limiter starts', /Processing/.test(st), st);
  const lv = async () => pp.evaluate(() => ['inDbL','outDbL'].map(id => document.getElementById(id).textContent));
  await sleep(1500);
  const a = await lv();
  check('detached element is metered', !/∞/.test(a[0]), a.join(' / '));
  const n1 = await page.evaluate(() => window.__audioLimiterProcessor && true);
  await page.evaluate(() => window.startSecond());
  await sleep(2500);
  // the second (click) player is captured if its 0 dBFS clicks reach the input meter
  const peaks = await pp.evaluate(async () => { let mx = -100; const t = performance.now(); while (performance.now() - t < 3000) { const v = parseFloat(document.getElementById('inDbL').textContent.replace('−','-')); if (v > mx) mx = v; await new Promise(r => setTimeout(r, 30)); } return mx; });
  const outMax = await pp.evaluate(async () => { let mx = -100; const t = performance.now(); while (performance.now() - t < 2000) { const v = parseFloat(document.getElementById('outDbL').textContent.replace('−','-')); if (v > mx) mx = v; await new Promise(r => setTimeout(r, 30)); } return mx; });
  check('detached player started while active is captured', peaks > -2, `input peak ${peaks} dB`);
  check('output stays ≤ 0 dB', outMax <= 0.05, `output peak ${outMax} dB`);
  await pp.click('#powerBtn'); await sleep(500);
  const off = await page.evaluate(() => ({ paused: window.second.paused }));
  check('off: players keep playing', !off.paused, JSON.stringify(off));
  console.log(logs.filter(l => /error/i.test(l) && !/404/.test(l)).slice(0, 5).join('\n'));
  await ctx.close();
})();
