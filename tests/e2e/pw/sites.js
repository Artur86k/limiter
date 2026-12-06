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

  const SITES = JSON.parse(process.env.SITES);
  const PRESETS = ['smooth', 'music', 'voice', 'aggressive'];
  fs.mkdirSync('../sites', { recursive: true });
  for (const site of SITES) {
    const page = await ctx.newPage(); watch(page, site.name);
    await page.setViewportSize({ width: 1280, height: 800 });
    try { await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (e) { console.log(site.name, 'goto', e.message.split('\n')[0]); }
    await sleep(4000);
    // decline optional cookies if a consent dialog shows
    for (const t of ['Reject all', 'Reject All', 'Tout refuser', 'Отклонить все', 'Reject']) {
      const b = page.getByRole('button', { name: t, exact: true }).first();
      if (await b.isVisible().catch(() => false)) { await b.click().catch(() => {}); await sleep(2500); break; }
    }
    if (site.click) { const c = page.locator(site.click).first(); if (await c.isVisible().catch(() => false)) await c.click().catch(() => {}); }
    await sleep(3000);
    const media = await page.evaluate(() => [...document.querySelectorAll('video,audio')].map(m => ({ tag: m.tagName, paused: m.paused, t: m.currentTime.toFixed(1), muted: m.muted })));
    if (!extId) extId = (await page.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl || '')).split('/')[2];
    console.log(`== ${site.name}: media ${JSON.stringify(media)}`);
    await page.screenshot({ path: `../sites/${site.name}_page.png` });
    const pp = await openPopup();
    await pp.setViewportSize({ width: 352, height: 561 });
    const st = await clickPower(pp);
    console.log(`   status: ${st}`);
    for (const pr of PRESETS) {
      await pp.selectOption('#presetSelect', pr).catch(async () => { await pp.selectOption('select', pr); });
      await sleep(5000);
      const v = await pp.evaluate(() => [...document.querySelectorAll('.meter-db')].map(e => e.textContent.trim()).join(' | '));
      console.log(`   ${pr.padEnd(10)} meters IN L/R, OUT L/R: ${v}  status: ${await status(pp)}`);
      await pp.screenshot({ path: `../sites/${site.name}_${pr}.png` });
    }
    await clickPower(pp);
    await pp.close(); await page.close();
  }
  console.log(logs.filter(l => /limiter|Limiter|PAGEERROR/.test(l) && !/youtube|soundcloud/i.test(l)).slice(0, 10).join('\n'));
  await ctx.close();
})();
