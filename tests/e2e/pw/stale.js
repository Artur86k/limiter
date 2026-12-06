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
  async function sampleLevels(pp, ms) {
    return pp.evaluate(async (ms) => {
      const out = { maxIn: -100, maxOut: -100, minOutLoud: 100, n: 0, outs: [] };
      const end = performance.now() + ms;
      while (performance.now() < end) {
        const rs = await sendToActiveFrames({ action: 'getLevels' });
        for (const r of rs) if (r && !r.error) {
          out.n++;
          out.maxIn = Math.max(out.maxIn, r.inL, r.inR);
          out.maxOut = Math.max(out.maxOut, r.outL, r.outR);
          out.outs.push(Math.max(r.outL, r.outR));
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      out.outs.sort((a, b) => a - b);
      out.medianOut = out.outs[Math.floor(out.outs.length / 2)];
      delete out.outs;
      return out;
    }, ms);
  }
  const fmt = (l) => `in max ${l.maxIn.toFixed(2)} dB, out max ${l.maxOut.toFixed(2)} dB, out median ${l.medianOut?.toFixed(1)} dB, ${l.n} samples`;

  // 1) same build: on, off, on again works
  let media = await openContent('media.html');
  extId = (await media.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl)).split('/')[2];
  let pp = await openPopup();
  let st = await clickPower(pp); check('fresh page: activates', /Processing/.test(st), st);
  st = await clickPower(pp); st = await clickPower(pp); check('same build: off/on still works', /Processing/.test(st), st);
  await clickPower(pp); await pp.close(); await media.close();
  // 2) page holds an old processor (v1.1.1 style: flag = true)
  media = await openContent('media.html');
  await media.evaluate(() => { window.__audioLimiterProcessor = true; });
  pp = await openPopup();
  st = await clickPower(pp); check('old copy (v1.1.1) in page → reload message', /Reload this page/.test(st), st);
  await pp.close(); await media.close();
  // 3) old 1.2.0 dev copy without build id
  media = await openContent('media.html');
  await media.evaluate(() => { window.__audioLimiterProcessor = { active: false }; });
  pp = await openPopup();
  st = await clickPower(pp); check('older dev copy (no build id) → reload message', /Reload this page/.test(st), st);
  // 4) after reload → works
  await media.reload(); await sleep(800);
  st = await clickPower(pp); check('after page reload → activates', /Processing/.test(st), st);
  await ctx.close();
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(1); });
