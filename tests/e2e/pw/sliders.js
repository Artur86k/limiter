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
    executablePath: EXE, headless: false, args, viewport: { width: 900, height: 700 }, deviceScaleFactor: 1.5,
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
  await pp.setViewportSize({ width: 352, height: 600 });
  const r = await pp.evaluate(() => [...document.querySelectorAll('input[type=range]')].map(el => {
    const rc = el.getBoundingClientRect(), th = getComputedStyle(el, '::-webkit-slider-thumb');
    const ticks = [...el.nextElementSibling.querySelectorAll('.slider-tick')];
    const tr = ticks.map(t => t.getBoundingClientRect());
    const cont = el.nextElementSibling.getBoundingClientRect();
    return { id: el.id, range: `${el.min}..${el.max} step ${el.step}`, slider: `${rc.width.toFixed(1)}x${rc.height}`, trackBg: getComputedStyle(el).backgroundColor,
      thumb: `${th.width}x${th.height} ${th.backgroundColor}`, muted: el.classList.contains('thumb-muted'),
      ticks: ticks.length, majors: ticks.filter(t => t.classList.contains('slider-tick-major')).length,
      tickColors: [...new Set(ticks.map(t => getComputedStyle(t).backgroundColor))].join(' / '),
      tickSizes: [...new Set(tr.map(t => `${t.width}x${t.height}`))].join(' / '),
      firstTick: (tr[0].left - cont.left).toFixed(2), lastTickFromRight: (cont.right - tr[tr.length-1].left).toFixed(2),
      fractionalLefts: tr.filter(t => Math.abs(t.left - Math.round(t.left)) > 0.01).length };
  }));
  console.table(r);
  const box = await pp.locator(".control-panel").boundingBox(); await pp.screenshot({ path: "../sliders.png", clip: box });
  await ctx.close();
})();
