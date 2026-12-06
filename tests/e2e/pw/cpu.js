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
  const userDir = global.__ud = fs.mkdtempSync(path.join(require('os').tmpdir(), 'limtest-'));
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

  const { execSync } = require('child_process');
  function snap() {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*limtest-*' } | ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($p) { $t = if ($_.CommandLine -match '--type=([a-z-]+)') { $matches[1] } else { 'browser' }; $u = if ($_.CommandLine -match '--utility-sub-type=([a-zA-Z.]+)') { $matches[1] } else { '' }; "$($_.ProcessId)|$t|$u|$($p.TotalProcessorTime.TotalSeconds)" } }`;
    const out = execSync('powershell -NoProfile -EncodedCommand ' + Buffer.from(ps, 'utf16le').toString('base64')).toString().trim().split(/\r?\n/);
    const m = {}; for (const l of out) { const [pid, t, u, s] = l.split('|'); m[pid] = { t: u ? u.split('.').pop() : t, s: +s }; } return m;
  }
  async function measure(label, secs, pages) {
    const cdps = [];
    for (const [name, p] of pages) { const c = await p.context().newCDPSession(p); await c.send('Performance.enable'); cdps.push([name, c, (await c.send('Performance.getMetrics')).metrics]); }
    const a = snap(); const t0 = Date.now(); await sleep(secs * 1000); const b = snap(); const dt = (Date.now() - t0) / 1000;
    const per = {}; let total = 0;
    for (const pid in b) { const d = b[pid].s - (a[pid] ? a[pid].s : 0); const k = b[pid].t + (b[pid].t === 'renderer' ? '#' + pid : ''); per[k] = (per[k] || 0) + d; total += d; }
    console.log(`\n== ${label}: total ${(100 * total / dt).toFixed(2)}% of one core`);
    for (const k of Object.keys(per).sort((x, y) => per[y] - per[x])) if (per[k] / dt > 0.0005) console.log(`   ${k.padEnd(22)} ${(100 * per[k] / dt).toFixed(2)}%`);
    for (const [name, c, m0] of cdps) {
      const m1 = (await c.send('Performance.getMetrics')).metrics; const g = (ms, n) => (ms.find(x => x.name === n) || {}).value || 0;
      const f = (n) => (100 * (g(m1, n) - g(m0, n)) / dt).toFixed(2) + '%';
      console.log(`   [${name} main thread] task ${f('TaskDuration')}  script ${f('ScriptDuration')}  style ${f('RecalcStyleDuration')}  layout ${f('LayoutDuration')}  (layouts ${g(m1,'LayoutCount')-g(m0,'LayoutCount')}, style recalcs ${g(m1,'RecalcStyleCount')-g(m0,'RecalcStyleCount')})`);
    }
  }
  const page = await openContent('media.html');
  extId = (await page.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl)).split('/')[2];
  await measure('baseline: page playing, never activated', 8, [['page', page]]);
  let pp = await openPopup();
  await pp.setViewportSize({ width: 346, height: 600 });
  console.log('status:', await clickPower(pp));
  await sleep(1500);
  const fps = await pp.evaluate(() => new Promise(r => { let n = 0; const t = performance.now(); (function f() { n++; if (performance.now() - t < 2000) requestAnimationFrame(f); else r(n / 2); })(); }));
  console.log('popup rAF rate', fps, '/s');
  await measure('A: limiter on, popup open', 10, [['popup', pp], ['page', page]]);
  await pp.close();
  await measure('B: limiter on, popup closed', 10, [['page', page]]);
  pp = await openPopup(); await clickPower(pp); console.log('status:', await pp.textContent('#status'));
  await pp.close();
  await measure('C: limiter off (captured, bypassed), popup closed', 10, [['page', page]]);
  await ctx.close();
})();
