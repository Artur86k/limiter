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

  const page = await openContent('stream.html');
  await page.waitForFunction(() => window.remoteReady, null, { timeout: 15000 });
  await sleep(1500);
  extId = (await page.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl)).split('/')[2];
  const pp = await openPopup();
  const meters = () => pp.evaluate(() => [...document.querySelectorAll('.meter-db')].map(e => e.textContent.trim()).join(' | '));
  console.log('power on :', await clickPower(pp));
  await sleep(3000); console.log('meters on :', await meters());
  const mute = () => page.evaluate(() => { const a = document.getElementById('a'); return `page sees muted=${a.muted}, real muted=${Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'muted').get.call(a)}`; });
  console.log('while on :', await mute());
  await page.evaluate(() => { document.getElementById('a').muted = true; }); await sleep(1500);
  console.log('page mutes:', await mute(), '| meters', await meters());
  await page.evaluate(() => { document.getElementById('a').muted = false; }); await sleep(1500);
  console.log('page unmutes:', await mute(), '| meters', await meters());
  console.log('power off:', await clickPower(pp));
  console.log('while off:', await mute());
  console.log('power on again:', await clickPower(pp)); await sleep(2500); console.log('meters on :', await meters());
  console.log(logs.filter(l => /PAGEERROR|error/.test(l)).slice(0, 5).join('\n'));
  await ctx.close();
})();
