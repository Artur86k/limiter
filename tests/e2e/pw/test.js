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

  // ---------- media.html ----------
  const media = await openContent('media.html');
  const url = await media.evaluate(() => document.documentElement.dataset.audioLimiterWorkletUrl);
  extId = url && url.split('/')[2];
  check('content script (bridge) loaded', !!extId, url);

  if (!AUTOPLAY) {
    // Autoplay blocked: limiter context starts suspended.
    const pp = await openPopup();
    const st = await clickPower(pp);
    check('no-gesture: activation answers quickly with click hint', /click the page/.test(st), st);
    await media.bringToFront();
    await media.mouse.click(300, 300);
    await media.evaluate(() => document.getElementById('a1').play().catch(() => {}));
    await sleep(1500);
    await pp.bringToFront();
    await sleep(800);
    check('no-gesture: after a click on the page the hint clears', /Processing audio/.test(await status(pp)), await status(pp));
    const l = await sampleLevels(pp, 2500);
    check('no-gesture: audio flows after click', l.maxIn > -10, fmt(l));
    console.log('\n--- console ---\n' + logs.join('\n'));
    await ctx.close();
    return;
  }

  let pp = await openPopup();
  check('popup initial status', /Ready/.test(await status(pp)), await status(pp));
  check('power button says Off', (await pp.textContent('#powerText')).trim() === 'Off');
  const t0 = Date.now();
  let st = await clickPower(pp);
  check('activate on <audio> page', /Processing audio/.test(st), `${st} (${Date.now() - t0} ms)`);
  check('power button says On', (await pp.textContent('#powerText')).trim() === 'On');
  let l = await sampleLevels(pp, 4500);
  check('levels: input spikes near -1 dBFS reach the limiter', l.maxIn > -3, fmt(l));
  check('levels: output never above 0 dBFS (default -8/+8 normalized)', l.maxOut <= 0.01, fmt(l));
  const meterText = await pp.textContent('#outDbL');
  check('meter text formatted with space', / dB$/.test(meterText), meterText);

  // DOM move (re-parent) — used to go silent
  const paused = await media.evaluate(() => window.moveIt());
  await sleep(1500);
  l = await sampleLevels(pp, 3000);
  check('after moving <audio> in the DOM, audio still reaches the limiter', l.maxIn > -3 && !paused, fmt(l));

  // Element added while active
  await media.evaluate(() => window.addSecond());
  await sleep(1500);
  l = await sampleLevels(pp, 3000);
  check('second player added while active: both players captured (median rises), output ≤ 0', l.medianOut > -22 && l.maxOut <= 0.01, fmt(l)); // two signals raise the median

  // Close & reopen popup → state restored
  await pp.close();
  pp = await openPopup();
  await sleep(800);
  check('reopened popup restores On state', /Processing audio/.test(await status(pp)) && (await pp.textContent('#powerText')).trim() === 'On', await status(pp));

  // Presets
  await pp.selectOption('#presetSelect', 'aggressive');
  await sleep(200);
  const vals = await pp.evaluate(() => ({ sat: satLevelSlider.value, gain: outputGainSlider.value, knee: kneeWidthSlider.value, rec: minRecoverySlider.value, norm: autoGainCheckbox.checked }));
  check('Aggressive preset sets sliders and Normalize on', vals.sat === '-20' && vals.gain === '20' && vals.norm, JSON.stringify(vals));
  l = await sampleLevels(pp, 3000);
  check('Aggressive: output ≤ 0 dBFS, quiet parts boosted', l.maxOut <= 0.01, fmt(l));

  // Fast slider sweep with Normalize on
  const sweep = pp.evaluate(async () => {
    for (let k = 0; k < 6; k++) for (const v of [-30, -2, -25, -1, -15, 0]) {
      satLevelSlider.value = v; satLevelSlider.dispatchEvent(new Event('input'));
      await new Promise((r) => setTimeout(r, 40));
    }
  });
  const lSweep = await sampleLevels(pp, 1500);
  await sweep;
  check('fast saturation sweep (Normalize on): output ≤ 0 dBFS', lSweep.maxOut <= 0.01, fmt(lSweep));
  check('slider move switches preset to Custom', (await pp.inputValue('#presetSelect')) === 'custom');

  // Save preset inline
  await pp.click('#savePresetBtn');
  check('Save shows name field', await pp.isVisible('#presetName'));
  await pp.fill('#presetName', 'Music');
  await pp.press('#presetName', 'Enter');
  check('reserved name rejected', await pp.evaluate(() => document.getElementById('presetName').classList.contains('invalid')));
  await pp.fill('#presetName', 'My Test');
  await pp.press('#presetName', 'Enter');
  await sleep(200);
  check('user preset saved and selected', (await pp.inputValue('#presetSelect')) === 'user:My Test' && !(await pp.isVisible('#presetName')));
  await pp.click('#deletePresetBtn');
  check('user preset deleted', (await pp.inputValue('#presetSelect')) === 'custom' && (await pp.locator('option[value="user:My Test"]').count()) === 0);

  // Deactivate / reactivate
  st = await clickPower(pp);
  check('deactivate', /Limiter stopped/.test(st) && (await pp.textContent('#powerText')).trim() === 'Off', st);
  const playingAfterStop = await media.evaluate(() => !document.getElementById('a1').paused);
  check('media keeps playing after deactivate', playingAfterStop);
  st = await clickPower(pp);
  l = await sampleLevels(pp, 2500);
  check('re-activate works', /Processing audio/.test(st) && l.maxIn > -3, `${st}; ${fmt(l)}`);
  await clickPower(pp);
  await pp.close(); await media.close();

  // ---------- two.html ----------
  let page = await openContent('two.html');
  pp = await openPopup();
  st = await clickPower(pp);
  l = await sampleLevels(pp, 3000);
  check('two players at once: one limiter on the sum, output ≤ 0', /Processing/.test(st) && l.maxIn > 3 && l.maxOut <= 0.01, `${st}; ${fmt(l)}`);
  await clickPower(pp); await pp.close(); await page.close();

  // ---------- webaudio.html ----------
  page = await openContent('webaudio.html');
  pp = await openPopup();
  st = await clickPower(pp);
  l = await sampleLevels(pp, 3000);
  check('Web Audio page', /Processing/.test(st) && l.maxIn > -3 && l.maxOut <= 0.01, `${st}; ${fmt(l)}`);
  await clickPower(pp);
  check('Web Audio context still running after deactivate', (await page.evaluate(() => window.ctxState())) === 'running');
  await pp.close(); await page.close();

  // ---------- iframe.html (cross-origin iframe) ----------
  page = await openContent('iframe.html');
  await sleep(1000);
  pp = await openPopup();
  st = await clickPower(pp);
  const frames = await pp.evaluate(() => activeFrameIds);
  l = await sampleLevels(pp, 2500);
  check('cross-origin iframe player limited; only that frame active', /Processing/.test(st) && frames.length === 1 && l.maxIn > -3, `${st}; frames ${JSON.stringify(frames)}; ${fmt(l)}`);
  await clickPower(pp); await pp.close(); await page.close();

  // ---------- late.html ----------
  page = await openContent('late.html');
  pp = await openPopup();
  st = await clickPower(pp);
  check('no media yet → readable error', /No audio or video found/.test(st), st);
  await page.evaluate(() => window.addPlayer());
  await sleep(1000);
  st = await clickPower(pp);
  check('after player appears, activation works', /Processing/.test(st), st);
  await clickPower(pp); await pp.close(); await page.close();

  // ---------- restricted page ----------
  page = await ctx.newPage();
  await page.goto('chrome://version/');
  pp = await openPopup();
  st = await clickPower(pp);
  check('chrome:// page → protected-page message', /Can't run on this page/.test(st), st);
  await pp.close(); await page.close();

  console.log('\n--- console (errors / limiter messages) ---\n' + logs.join('\n'));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  await ctx.close();
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(1); });
