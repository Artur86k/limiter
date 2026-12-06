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

  const page = await openContent('clicks.html');
  extId = (await page.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl)).split('/')[2];
  const pp = await openPopup();
  console.log("status:", await clickPower(pp));
  const r = await pp.evaluate(async () => {
    window.__rt = []; const orig = sendToActiveFrames;
    window.sendToActiveFrames = async (m) => { const t = performance.now(); const r = await orig(m); if (m.action === 'getLevels') __rt.push(performance.now() - t); return r; };
    const el = document.getElementById('inDbL'), bar = document.getElementById('inBarL');
    let frames = 0, barChanges = 0, lastW = bar.style.width, prev = -100, rises = 0;
    const t0 = performance.now();
    await new Promise((res) => {
      function f() {
        frames++;
        if (bar.style.width !== lastW) { barChanges++; lastW = bar.style.width; }
        const pv = parseFloat(el.textContent.replace('−', '-')); const v = Number.isNaN(pv) ? -100 : pv;
        if (v > -1 && v > prev + 1) rises++; // a new click lifts the held readout back to ~0 dB if (v > (window.__mx ?? -100)) window.__mx = v;
        prev = v;
        if (performance.now() - t0 < 8000) requestAnimationFrame(f); else res();
      }
      requestAnimationFrame(f);
    });
    return { replies: __rt.length, rtMedian: __rt.sort((a,b)=>a-b)[__rt.length>>1], maxTick: window.__mx, frames, barChanges, rises, secs: (performance.now() - t0) / 1000 };
  });
  console.log(JSON.stringify(r), 'expected clicks ≈', Math.floor(r.secs / 0.7065));
  console.log(logs.filter(l => /error/i.test(l)).slice(0, 5).join('\n'));
  await ctx.close();
})();
