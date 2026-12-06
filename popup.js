// Simple popup controller

let isActive = false;

// UI Elements
const powerBtn = document.getElementById('powerBtn');
const powerText = document.getElementById('powerText');
const statusEl = document.getElementById('status');

const satLevelSlider = document.getElementById('satLevel');
const kneeWidthSlider = document.getElementById('kneeWidth');
const ratioSlider = document.getElementById('ratio');
const ratioValueEl = document.getElementById('ratioValue');

// Ratio slider positions. 0 stands for infinity (limiting) in settings and messages.
const RATIO_STEPS = [1, 1.5, 2, 3, 4, 6, 8, 10, 20, 0];

function currentRatio() {
  return RATIO_STEPS[parseInt(ratioSlider.value)] ?? 0;
}

function ratioIndex(r) {
  const i = RATIO_STEPS.indexOf(r === undefined ? 0 : r);
  return i >= 0 ? i : RATIO_STEPS.length - 1;
}

function formatRatio(r) {
  return r === 0 ? '∞:1' : `${r}:1`;
}

// Fraction of the level above the threshold that is removed (1 = limiting).
function ratioSlope(r) {
  return r >= 1 ? 1 - 1 / r : 1;
}

// Where a 0 dBFS input lands on the static curve (before makeup): this is
// also the output ceiling. threshold x slope, unless a wide soft knee still
// reaches 0 dBFS (threshold > -knee/2), where the knee bends it lower.
// Same formula as ceilingDb() in limiter-worklet.js.
function ceilingDb(threshold, knee, ratio) {
  const slope = ratioSlope(ratio);
  if (knee > 0 && -threshold < knee / 2) {
    const x = knee / 2 - threshold;
    return -slope * x * x / (2 * knee);
  }
  return threshold * slope;
}

// Makeup gain that brings a 0 dBFS input back to 0 dBFS (Normalize Output).
function normalizedGain(threshold, ratio, knee) {
  return -ceilingDb(threshold, knee, ratio);
}

function setRatio(r) {
  ratioSlider.value = ratioIndex(r);
  ratioValueEl.textContent = formatRatio(currentRatio());
}
const outputGainSlider = document.getElementById('outputGain');
const minRecoverySlider = document.getElementById('minRecovery');
const autoGainCheckbox = document.getElementById('autoGain');
const autoRecoveryCheckbox = document.getElementById('autoRecovery');
const recLabelEl = document.getElementById('recLabel');

document.getElementById('version').textContent = 'v' + chrome.runtime.getManifest().version;

// With Auto Recovery the slider is the minimum (adaptation only lengthens it);
// without it, it is the recovery time itself.
// Makeup Gain value; marked "(auto)" while Normalize Output sets it.
function showGain(value) {
  gainValueEl.textContent = `+${parseFloat(value).toFixed(1)} dB` + (autoGainCheckbox.checked ? ' (auto)' : '');
}

function updateRecoveryLabel() {
  recLabelEl.textContent = autoRecoveryCheckbox.checked ? 'Min Recovery Time' : 'Recovery Time';
}

// Presets
const presetSelect = document.getElementById('presetSelect');
const userPresetsGroup = document.getElementById('userPresetsGroup');
const savePresetBtn = document.getElementById('savePresetBtn');
const deletePresetBtn = document.getElementById('deletePresetBtn');
const cancelPresetBtn = document.getElementById('cancelPresetBtn');
const presetNameInput = document.getElementById('presetName');

const metersEl = document.getElementById('meters');

const meterEls = {
  inL:  { bar: document.getElementById('inBarL'),  peak: document.getElementById('inPeakL'),  db: document.getElementById('inDbL') },
  inR:  { bar: document.getElementById('inBarR'),  peak: document.getElementById('inPeakR'),  db: document.getElementById('inDbR') },
  outL: { bar: document.getElementById('outBarL'), peak: document.getElementById('outPeakL'), db: document.getElementById('outDbL') },
  outR: { bar: document.getElementById('outBarR'), peak: document.getElementById('outPeakR'), db: document.getElementById('outDbR') }
};

// Each track: gradient bar, a cover that slides off it, then the peak layer.
for (const k in meterEls) {
  const cover = document.createElement('div');
  cover.className = 'meter-cover';
  meterEls[k].peak.before(cover);
  meterEls[k].cover = cover;
  meterEls[k].bar.style.visibility = 'hidden'; // silent until the first level
}
// What is currently on screen, so the DOM is written only on change.
const meterView = {};
function clearMeterView(k) {
  meterView[k] = { bar: null, peak: null, text: null, red: null, textTime: 0 };
}
for (const k in meterEls) clearMeterView(k);
const METER_TEXT_INTERVAL_MS = 60; // dB readouts: ~16 updates/s while falling

// Red peak ticks: 2 device pixels wide, positioned on whole device pixels.
let tickDpr = 1;
let trackWidth = 0; // CSS px; all four tracks have the same width
function updateTickGeometry() {
  tickDpr = window.devicePixelRatio || 1;
  layoutSliderTicks();
  document.documentElement.style.setProperty('--tick-w', `${2 / tickDpr}px`);
  trackWidth = meterEls.inL.peak.parentElement.getBoundingClientRect().width;
  for (const k in meterEls) meterView[k].peak = null; // re-place on next update
}
function tickOffsetPx(pct) {
  if (window.devicePixelRatio !== tickDpr) updateTickGeometry(); // other monitor
  return Math.round((pct / 100) * trackWidth * tickDpr) / tickDpr; // whole device px
}
window.addEventListener('resize', updateTickGeometry);

let meterRafId = null;
let meterGeneration = 0;
const METER_KEYS = ['inL', 'inR', 'outL', 'outR'];
const POLL_INTERVAL_MS = 33;
const MIN_FRAME_MS = 12;

const peakState = {
  inL:  { value: -Infinity, time: 0 },
  inR:  { value: -Infinity, time: 0 },
  outL: { value: -Infinity, time: 0 },
  outR: { value: -Infinity, time: 0 }
};
const PEAK_HOLD_MS = 900; // red ticks hold the highest level this long, then fall

// Bar hold state — instant rise, hold, then smooth decay
const barState = {
  inL:  { value: -Infinity, time: 0 },
  inR:  { value: -Infinity, time: 0 },
  outL: { value: -Infinity, time: 0 },
  outR: { value: -Infinity, time: 0 }
};
const BAR_HOLD_MS = 80;
const BAR_DECAY_DB_PER_SEC = 120;

const satValueEl = document.getElementById('satValue');
const kneeValueEl = document.getElementById('kneeValue');
const gainValueEl = document.getElementById('gainValue');
const recValueEl = document.getElementById('recValue');

// Transfer plot
const plotCanvas = document.getElementById('plotCanvas');
const pCtx = plotCanvas.getContext('2d');
let plotW = 0, plotH = 0;

const P_IN  = { MIN: -80, MAX: 0 };
const P_OUT = { MIN: -80, MAX: 0 };
const P_PAD = { L: 26, R: 10, T: 10, B: 14 };

let lastLevels = null;

// L and R level dots: elements over the canvas (see .plot-dot)
const plotDots = ['#10b981', '#f59e0b'].map((color) => {
  const d = document.createElement('div');
  d.className = 'plot-dot';
  d.style.background = color;
  plotCanvas.after(d);
  return { el: d, x: null, y: null, shown: false };
});

function placeDot(dot, inDb) {
  const outDb = transferOut(inDb);
  const show = !(inDb <= -80 && outDb <= -80);
  if (show !== dot.shown) {
    dot.shown = show;
    dot.el.style.visibility = show ? 'visible' : 'hidden';
  }
  if (!show) return;
  const x = Math.round(pX(Math.max(P_IN.MIN, Math.min(P_IN.MAX, inDb))) * 4) / 4;
  const y = Math.round(pY(Math.max(P_OUT.MIN, Math.min(P_OUT.MAX, outDb))) * 4) / 4;
  if (x !== dot.x || y !== dot.y) {
    dot.x = x;
    dot.y = y;
    dot.el.style.transform = `translate(${x}px, ${y}px)`;
  }
}

// Per frame: only the dots move; the canvas is left alone.
function placeDots(levels) {
  placeDot(plotDots[0], levels ? levels.inL : -Infinity);
  placeDot(plotDots[1], levels ? levels.inR : -Infinity);
}

function initPlot() {
  const dpr = window.devicePixelRatio || 1;
  const rect = plotCanvas.getBoundingClientRect();
  plotCanvas.width = rect.width * dpr;
  plotCanvas.height = rect.height * dpr;
  pCtx.scale(dpr, dpr);
  plotW = rect.width;
  plotH = rect.height;
}

function pX(db) {
  return P_PAD.L + ((db - P_IN.MIN) / (P_IN.MAX - P_IN.MIN)) * (plotW - P_PAD.L - P_PAD.R);
}
function pY(db) {
  return P_PAD.T + ((P_OUT.MAX - db) / (P_OUT.MAX - P_OUT.MIN)) * (plotH - P_PAD.T - P_PAD.B);
}

function transferOut(inDb) {
  const p = currentParams();
  const sat = p.saturationLevel, knee = p.kneeWidth, slope = ratioSlope(p.ratio);
  let out;
  if (knee > 0 && Math.abs(inDb - sat) <= knee / 2) {
    const x = inDb - (sat - knee / 2);
    out = inDb - slope * (x * x) / (2 * knee);
  } else if (inDb > sat) {
    out = inDb - slope * (inDb - sat);
  } else {
    out = inDb;
  }
  out = Math.min(out, ceilingDb(sat, knee, p.ratio)); // where a 0 dBFS input lands
  return Math.min(out + p.outputGain, 0);
}

function drawPlot(levels) {
  const w = plotW, h = plotH;
  if (!w || !h) return;

  pCtx.clearRect(0, 0, w, h);

  // Plot area bounds
  const areaL = P_PAD.L, areaT = P_PAD.T;
  const areaR = w - P_PAD.R, areaB = h - P_PAD.B;

  // Grid
  pCtx.lineWidth = 1;
  pCtx.font = '9px Courier New';
  pCtx.textBaseline = 'middle';

  for (let db = P_IN.MIN; db <= P_IN.MAX; db += 10) {
    const x = Math.round(pX(db)) + 0.5;
    pCtx.strokeStyle = (db === 0) ? '#334155' : '#1a2235';
    pCtx.beginPath(); pCtx.moveTo(x, areaT); pCtx.lineTo(x, areaB); pCtx.stroke();
    // X label
    if (db % 20 === 0) {
      pCtx.fillStyle = '#475569';
      pCtx.textAlign = 'center';
      pCtx.fillText(db, x, areaB + 10);
    }
  }

  for (let db = P_OUT.MIN; db <= P_OUT.MAX; db += 10) {
    const y = Math.round(pY(db)) + 0.5;
    pCtx.strokeStyle = (db === 0) ? '#334155' : '#1a2235';
    pCtx.beginPath(); pCtx.moveTo(areaL, y); pCtx.lineTo(areaR, y); pCtx.stroke();
    // Y label
    if (db % 20 === 0) {
      pCtx.fillStyle = '#475569';
      pCtx.textAlign = 'right';
      pCtx.fillText(db, areaL - 3, y);
    }
  }

  // Axis labels
  pCtx.fillStyle = '#475569';
  pCtx.font = 'italic 8px sans-serif';
  pCtx.textAlign = 'center';
  pCtx.textBaseline = 'middle';
  pCtx.fillText('input', (pX(-20) + pX(0)) / 2, areaB + 10);
  pCtx.textAlign = 'right';
  pCtx.fillText('out', areaL - 3, (pY(-20) + pY(0)) / 2);

  // Clip to plot area for curves and dots
  pCtx.save();
  pCtx.beginPath();
  const cm = 3; // clip margin for dots/lines at edges
  pCtx.rect(areaL - cm, areaT - cm, areaR - areaL + cm * 2, areaB - areaT + cm);
  pCtx.clip();

  // Unity reference line (dashed)
  pCtx.strokeStyle = '#1e3a2a';
  pCtx.lineWidth = 1;
  pCtx.setLineDash([3, 3]);
  pCtx.beginPath();
  pCtx.moveTo(pX(-80), pY(-80));
  pCtx.lineTo(pX(0), pY(0));
  pCtx.stroke();
  pCtx.setLineDash([]);

  // Transfer curve
  pCtx.strokeStyle = '#3b82f6';
  pCtx.lineWidth = 1;
  pCtx.beginPath();
  for (let inDb = P_IN.MIN; inDb <= P_IN.MAX; inDb += 0.5) {
    const x = pX(inDb);
    const y = pY(transferOut(inDb));
    if (inDb === P_IN.MIN) pCtx.moveTo(x, y);
    else pCtx.lineTo(x, y);
  }
  pCtx.stroke();

  // Knee region (threshold ± knee/2) drawn over the curve in a cyan close to
  // the curve's blue (a hint, not a highlight), when the
  // knee is not 0; a part beyond the plot's 0 dBFS edge is simply cut off.
  const { saturationLevel: thr, kneeWidth: knee } = currentParams();
  const kneeLo = Math.max(thr - knee / 2, P_IN.MIN);
  const kneeHi = Math.min(thr + knee / 2, P_IN.MAX);
  if (knee > 0 && kneeHi > kneeLo) {
    pCtx.strokeStyle = '#3fb4d4';
    pCtx.lineWidth = 1;
    pCtx.beginPath();
    const steps = Math.max(2, Math.ceil((kneeHi - kneeLo) / 0.25));
    for (let i = 0; i <= steps; i++) {
      const inDb = kneeLo + (kneeHi - kneeLo) * i / steps;
      const x = pX(inDb);
      const y = pY(transferOut(inDb));
      if (i === 0) pCtx.moveTo(x, y);
      else pCtx.lineTo(x, y);
    }
    pCtx.stroke();
  }

  pCtx.restore();

  // The curve may have changed: put the dots back on it.
  placeDots(levels);
}

// Persist slider values
function saveSettings() {
  chrome.storage.local.set({
    saturationLevel: parseFloat(satLevelSlider.value),
    kneeWidth: parseFloat(kneeWidthSlider.value),
    ratio: currentRatio(),
    outputGain: parseFloat(outputGainSlider.value),
    minRecovery: parseInt(minRecoverySlider.value),
    autoGain: autoGainCheckbox.checked,
    autoRecovery: autoRecoveryCheckbox.checked
  });
}

function applySettings(s) {
  if (s.saturationLevel !== undefined) {
    satLevelSlider.value = s.saturationLevel;
    satValueEl.textContent = `${parseFloat(s.saturationLevel).toFixed(1)} dB`;
  }
  if (s.kneeWidth !== undefined) {
    kneeWidthSlider.value = s.kneeWidth;
    kneeValueEl.textContent = `${parseFloat(s.kneeWidth).toFixed(1)} dB`;
  }
  if (s.ratio !== undefined) setRatio(s.ratio);
  if (s.outputGain !== undefined) {
    outputGainSlider.value = s.outputGain;
    showGain(parseFloat(s.outputGain));
  }
  if (s.minRecovery !== undefined) {
    minRecoverySlider.value = s.minRecovery;
    recValueEl.textContent = `${parseInt(s.minRecovery)} ms`;
  }
}

// --- Status line ------------------------------------------------------------

const STATUS_SCROLL_PX_PER_SEC = 30;

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.title = text; // full text as a tooltip as well
  statusEl.className = 'status-' + kind;
  // Text wider than the box slides to its end, pauses and slides back.
  const box = statusEl.parentElement;
  const style = getComputedStyle(box);
  const room = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const overflow = statusEl.scrollWidth - room;
  if (overflow > 1) {
    const moveSec = overflow / STATUS_SCROLL_PX_PER_SEC;
    statusEl.style.setProperty('--status-shift', `-${Math.ceil(overflow)}px`);
    // 60% of the cycle moves, the rest pauses at the ends; at least 4 s, so a
    // few pixels of overflow drift calmly instead of jittering.
    statusEl.style.setProperty('--status-time', `${Math.max(moveSec / 0.6, 4).toFixed(2)}s`);
    statusEl.classList.add('scrolling');
  }
}

const STATUS_ACTIVE = 'Processing audio ✓';
const STATUS_SUSPENDED = 'Active — click the page once to start audio';

let lastSuspended = null;
function showActiveStatus(suspended) {
  suspended = !!suspended;
  if (suspended === lastSuspended) return;
  lastSuspended = suspended;
  if (suspended) setStatus(STATUS_SUSPENDED, 'warn');
  else setStatus(STATUS_ACTIVE, 'active');
}

function setPowerButton(active) {
  powerBtn.classList.toggle('active', active);
  powerBtn.classList.toggle('inactive', !active);
  powerText.textContent = active ? 'On' : 'Off';
  powerBtn.title = active ? 'Turn the limiter off' : 'Turn the limiter on';
}

// Turn raw extension/runtime errors into something a user can act on.
function friendlyError(msg) {
  if (!msg) return 'Failed to start. Make sure the page is playing audio.';
  if (/cannot be scripted|Cannot access|chrome:\/\/|edge:\/\/|chrome-extension:\/\/|extensions gallery|Missing host permission/i.test(msg)) {
    return "Can't run on this page (browser and Web Store pages are protected).";
  }
  if (/no processor|Receiving end does not exist|Could not establish connection|no tab/i.test(msg)) {
    return 'Not ready on this page. Reload the page and try again.';
  }
  return msg;
}

// --- Per-frame targeting --------------------------------------------------
// processor.js is injected into every frame. Messages are addressed per frame
// so responses don't race and level metering can aggregate across frames.

let currentTab = null;
let activeFrameIds = []; // frames where the limiter started successfully

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  return currentTab;
}

// Fingerprint of the page-side code (SHA-256 of processor.js + worklet). The
// popup always loads fresh from disk, but a tab keeps the processor it got
// when the limiter was first turned on there - an older copy after an
// extension update/reload would ignore newer settings (e.g. Ratio).
let buildIdPromise = null;
function getBuildId() {
  if (!buildIdPromise) {
    buildIdPromise = (async () => {
      const texts = await Promise.all(['processor.js', 'limiter-worklet.js'].map(
        (f) => fetch(chrome.runtime.getURL(f)).then((r) => r.text())));
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join('|')));
      return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
    })();
  }
  return buildIdPromise;
}

const STALE_PAGE_ERROR = 'The extension was updated. Reload this page to use the new version.';

// Inject bridge.js (isolated world; covers tabs opened before the extension
// was installed or updated) and processor.js (page world) into all frames.
// Returns { frameIds, error }.
async function injectProcessor() {
  const tab = await refreshTab();
  if (!tab) return { frameIds: [], error: 'no tab' };
  try {
    const build = await getBuildId();
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ['bridge.js']
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: (b) => { window.__audioLimiterBuild = b; },
      args: [build]
    });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ['processor.js'],
      world: 'MAIN'
    });
    // processor.js evaluates to the build id of the copy running in each
    // frame. No result = frame blocks scripts (sandboxed) - skip it, or it
    // would stall 'start'. A different id = an older copy is still loaded.
    const ran = (results || []).filter((r) => r && typeof r.result === 'string' && r.frameId !== undefined);
    if (ran.some((r) => r.result !== build)) return { frameIds: [], error: STALE_PAGE_ERROR };
    const frameIds = ran.map((r) => r.frameId);
    return { frameIds, error: frameIds.length ? null : 'Could not inject processor' };
  } catch (err) {
    console.error('Error injecting script:', err);
    return { frameIds: [], error: err.message };
  }
}

// Ask every frame whether its limiter is running (used when the popup opens).
async function findActiveFrames() {
  const tab = await refreshTab();
  if (!tab) return [];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: () => !!(window.__audioLimiterProcessor && window.__audioLimiterProcessor.active)
    });
    return (results || []).filter((r) => r && r.result === true).map((r) => r.frameId);
  } catch (err) {
    return []; // restricted page
  }
}

// Send to one frame. frameId null/undefined => broadcast to all frames.
async function sendToFrame(message, frameId) {
  if (!currentTab) await refreshTab();
  if (!currentTab) return { error: 'no tab' };
  try {
    const options = (frameId === null || frameId === undefined) ? {} : { frameId };
    return await chrome.tabs.sendMessage(currentTab.id, message, options);
  } catch (err) {
    return { error: err.message };
  }
}

// Send to every active frame (no-op when inactive).
function sendToActiveFrames(message) {
  return Promise.all(activeFrameIds.map((fid) => sendToFrame(message, fid)));
}

// Push parameter changes to the page in one message, so linked changes
// (threshold + normalized makeup gain) reach the limiter together.
function sendParams(params) {
  if (isActive) sendToActiveFrames({ action: 'updateParams', params });
}

// Level meter helpers
function dbToMeterPercent(db) {
  // Map -80 dB .. +10 dB to 0% .. 100%
  const clamped = Math.max(-80, Math.min(10, db));
  return ((clamped + 80) / 90) * 100;
}

function formatDb(db) {
  if (db <= -80) return '−∞ dB';
  return db.toFixed(1) + ' dB';
}

function updatePeak(state, currentDb, now, dt) {
  state.rose = currentDb > state.value;
  if (currentDb >= state.value) {
    state.value = currentDb;
    state.time = now;
  } else if (now - state.time > PEAK_HOLD_MS) {
    // Smooth decay after hold (same rate as bar), never below current
    state.value = Math.max(currentDb, state.value - BAR_DECAY_DB_PER_SEC * dt);
  }
  return state.value;
}

function updateBar(state, currentDb, now, dt) {
  if (currentDb >= state.value) {
    // Instant rise
    state.value = currentDb;
    state.time = now;
  } else if (now - state.time > BAR_HOLD_MS) {
    // Smooth decay after hold
    state.value = Math.max(currentDb, state.value - BAR_DECAY_DB_PER_SEC * dt);
  }
  // During hold: keep state.value unchanged
  return state.value;
}

const roundPct = (p) => Math.round(p * 10) / 10; // 0.1% of the track

function updateMeter(key, levelDb, now, dt) {
  const el = meterEls[key];
  const view = meterView[key];

  const barPct = roundPct(dbToMeterPercent(updateBar(barState[key], levelDb, now, dt)));
  if (barPct !== view.bar) {
    // Hide the gradient entirely at the bottom of the scale (silence).
    if ((barPct > 0) !== (view.bar > 0)) el.bar.style.visibility = barPct > 0 ? '' : 'hidden';
    view.bar = barPct;
    el.cover.style.transform = `translateX(${barPct}%)`;
  }

  const peakDb = updatePeak(peakState[key], levelDb, now, dt);
  const peakPx = tickOffsetPx(dbToMeterPercent(peakDb));
  if (peakPx !== view.peak) {
    view.peak = peakPx;
    el.peak.style.left = `${peakPx}px`;
  }

  // Readout: at once when the peak rises, otherwise at most ~16 times/s.
  const text = formatDb(peakDb);
  if (text !== view.text && (peakState[key].rose || now - view.textTime >= METER_TEXT_INTERVAL_MS)) {
    view.text = text;
    view.textTime = now;
    el.db.textContent = text;
  }
  const red = peakDb > 0;
  if (red !== view.red) {
    view.red = red;
    el.db.style.color = red ? '#ef4444' : '';
  }
}

function resetMeter(key) {
  const el = meterEls[key];
  el.cover.style.transform = 'translateX(0%)';
  el.bar.style.visibility = 'hidden';
  el.peak.style.left = '0px';
  el.db.textContent = formatDb(-Infinity);
  el.db.style.color = '';
  clearMeterView(key);
  peakState[key].value = -Infinity;
  barState[key].value = -Infinity;
  barState[key].time = 0;
}

function startMeterPolling() {
  for (const k in peakState) peakState[k].value = -Infinity;
  for (const k in barState) { barState[k].value = -Infinity; barState[k].time = 0; }
  // Two loops: levels are fetched ~30 times a second (each reply is the peak
  // since the previous poll, so nothing is missed), while bars, peak ticks
  // and the plot are animated every display frame from the latest reply.
  const generation = ++meterGeneration;
  let lastFrame = performance.now();
  let lastPollSent = 0;
  let pollInFlight = false;
  let levels = null; // latest reply; the "current level" between replies

  async function fetchLevels(now) {
    pollInFlight = true;
    lastPollSent = now;
    try {
      const responses = await sendToActiveFrames({ action: 'getLevels' });
      if (generation !== meterGeneration || !isActive) return;
      const resp = aggregateLevels(responses);
      if (resp && !resp.error) {
        levels = resp;
        lastLevels = resp;
        // Feed every reply at once, so a peak that is shorter than a frame
        // still raises the bar and the tick.
        const t = performance.now();
        for (const k of METER_KEYS) updateMeter(k, resp[k], t, 0);
        showActiveStatus(resp.suspended);
      }
    } finally {
      pollInFlight = false;
    }
  }

  function frame() {
    if (generation !== meterGeneration || !isActive) return;
    meterRafId = requestAnimationFrame(frame);
    const now = performance.now();
    if (!pollInFlight && now - lastPollSent >= POLL_INTERVAL_MS) fetchLevels(now);
    // At most ~60-70 redraws/s: on 120/144 Hz screens every other frame.
    if (now - lastFrame < MIN_FRAME_MS) return;
    const dt = Math.min((now - lastFrame) / 1000, 0.1);
    lastFrame = now;
    if (levels) {
      for (const k of METER_KEYS) updateMeter(k, levels[k], now, dt);
      placeDots(levels);
    }
  }

  meterRafId = requestAnimationFrame(frame);
}

// Max across frames (a frame with no audio reports -100 dB).
function aggregateLevels(responses) {
  let inL = -100, inR = -100, outL = -100, outR = -100;
  let any = false, suspended = false;
  for (const r of responses) {
    if (r && !r.error) {
      any = true;
      if (r.inL > inL) inL = r.inL;
      if (r.inR > inR) inR = r.inR;
      if (r.outL > outL) outL = r.outL;
      if (r.outR > outR) outR = r.outR;
      if (r.suspended) suspended = true;
    }
  }
  return any ? { inL, inR, outL, outR, suspended } : { error: 'no levels' };
}

function stopMeterPolling() {
  meterGeneration++; // ignore replies still in flight
  if (meterRafId) {
    cancelAnimationFrame(meterRafId);
    meterRafId = null;
  }
  for (const k in meterEls) resetMeter(k);
  lastLevels = null;
  drawPlot(null);
}

function enterActiveState(suspended) {
  isActive = true;
  setPowerButton(true);
  lastSuspended = null;
  showActiveStatus(suspended);
  startMeterPolling();
}

// Power button
let busy = false;
powerBtn.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  try {
    if (!isActive) await activateLimiter();
    else await deactivateLimiter();
  } finally {
    busy = false;
  }
});

async function activateLimiter() {
  setStatus('Starting…', 'inactive');

  // Inject the bridge + processor into every frame
  const { frameIds, error } = await injectProcessor();
  if (!frameIds.length) {
    setStatus(friendlyError(error), 'error');
    return;
  }

  // Start in each frame; keep only the frames that found audio, so meters
  // never wait on frames without a limiter (e.g. reloading ad iframes).
  const params = currentParams();
  const results = await Promise.all(
    frameIds.map((fid) => sendToFrame({ action: 'start', params }, fid))
  );
  const started = frameIds.filter((fid, i) => results[i] && results[i].success);

  if (started.length) {
    activeFrameIds = started;
    enterActiveState(results.some((r) => r && r.success && r.suspended));
  } else {
    activeFrameIds = [];
    // Prefer a specific error from the top frame (frameId 0), then any.
    const top = results[frameIds.indexOf(0)];
    const firstErr = (top && top.error) ? top : results.find((r) => r && r.error);
    setStatus(friendlyError(firstErr && firstErr.error), 'error');
  }
}

async function deactivateLimiter() {
  await sendToActiveFrames({ action: 'stop' });

  isActive = false;
  activeFrameIds = [];
  stopMeterPolling();
  setPowerButton(false);
  setStatus('Limiter stopped', 'inactive');
}

// Mouse wheel on sliders — snap to whole increments
const wheelSteps = {
  satLevel: 1,
  kneeWidth: 1,
  ratio: 1,
  outputGain: 1,
  minRecovery: 10
};

document.querySelectorAll('input[type="range"]').forEach(slider => {
  slider.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = wheelSteps[slider.id] || 1;
    const min = parseFloat(slider.min);
    const max = parseFloat(slider.max);
    const cur = parseFloat(slider.value);
    // Snap to next whole step in scroll direction
    // e.g. 1.9 up→2, 2 up→3, 1.9 down→1, 1 down→0
    const rounded = Math.round(cur / step) * step;
    let newVal;
    if (e.deltaY < 0) {
      newVal = (rounded > cur + 0.001) ? rounded : rounded + step;
    } else {
      newVal = (rounded < cur - 0.001) ? rounded : rounded - step;
    }
    slider.value = Math.min(max, Math.max(min, newVal));
    slider.dispatchEvent(new Event('input'));
  }, { passive: false });
});

// Slider events - send params to page in real time
satLevelSlider.addEventListener('input', (e) => {
  const value = parseFloat(e.target.value);
  satValueEl.textContent = `${value.toFixed(1)} dB`;
  const changed = { saturationLevel: value };
  if (autoGainCheckbox.checked) changed.outputGain = applyAutoGain();
  saveSettings();
  drawPlot(lastLevels);
  sendParams(changed);
});

kneeWidthSlider.addEventListener('input', (e) => {
  const value = parseFloat(e.target.value);
  kneeValueEl.textContent = `${value.toFixed(1)} dB`;
  const changed = { kneeWidth: value };
  // A wide knee can reach 0 dBFS and lower the ceiling: re-normalize.
  if (autoGainCheckbox.checked) changed.outputGain = applyAutoGain();
  saveSettings();
  drawPlot(lastLevels);
  sendParams(changed);
});

// Normalize Output: set Makeup Gain from threshold and ratio; returns it.
function applyAutoGain() {
  const gain = normalizedGain(parseFloat(satLevelSlider.value), currentRatio(), parseFloat(kneeWidthSlider.value));
  outputGainSlider.value = gain;
  showGain(gain);
  return gain;
}

ratioSlider.addEventListener('input', () => {
  const ratio = currentRatio();
  ratioValueEl.textContent = formatRatio(ratio);
  const changed = { ratio };
  if (autoGainCheckbox.checked) changed.outputGain = applyAutoGain();
  saveSettings();
  drawPlot(lastLevels);
  sendParams(changed);
});

autoGainCheckbox.addEventListener('change', () => {
  if (autoGainCheckbox.checked) sendParams({ outputGain: applyAutoGain() });
  outputGainSlider.classList.toggle('thumb-muted', autoGainCheckbox.checked);
  showGain(outputGainSlider.value);
  saveSettings();
  drawPlot(lastLevels);
});

outputGainSlider.addEventListener('input', (e) => {
  if (autoGainCheckbox.checked) {
    autoGainCheckbox.checked = false;
    outputGainSlider.classList.remove('thumb-muted');
  }
  const value = parseFloat(e.target.value);
  showGain(value);
  saveSettings();
  drawPlot(lastLevels);
  sendParams({ outputGain: value });
});

autoRecoveryCheckbox.addEventListener('change', () => {
  updateRecoveryLabel();
  saveSettings();
  sendParams({ autoRecovery: autoRecoveryCheckbox.checked });
});

minRecoverySlider.addEventListener('input', (e) => {
  const value = parseInt(e.target.value);
  recValueEl.textContent = `${value} ms`;
  saveSettings();
  sendParams({ minRecovery: value });
});

// Build dB scale: tick lines between L/R, numbers between INPUT/OUTPUT
function buildMeterScale() {
  // Tick lines between L and R channels
  document.querySelectorAll('[data-ticks]').forEach(track => {
    // Major ticks: -80, -70, ..., 0, +10
    for (let db = -80; db <= 10; db += 10) {
      const pct = ((db + 80) / 90) * 100;
      const tick = document.createElement('div');
      tick.className = 'meter-tick';
      tick.style.left = pct + '%';
      track.appendChild(tick);
    }
    // Minor ticks: -75, -65, ..., -5, +5
    for (let db = -75; db <= 5; db += 10) {
      const pct = ((db + 80) / 90) * 100;
      const tick = document.createElement('div');
      tick.className = 'meter-tick meter-tick-minor';
      tick.style.left = pct + '%';
      track.appendChild(tick);
    }
  });

  // Number labels between INPUT and OUTPUT
  const scaleEl = document.getElementById('meterScale');
  for (let db = -80; db <= 0; db += 10) {
    const pct = ((db + 80) / 90) * 100;
    const label = document.createElement('span');
    label.className = 'meter-scale-label';
    label.style.left = pct + '%';
    label.style.color = '#10b981';
    label.textContent = db;
    scaleEl.appendChild(label);
  }
  // Label at +10 dB (red)
  const label10 = document.createElement('span');
  label10.className = 'meter-scale-label';
  label10.style.left = '100%';
  label10.style.color = '#ef4444';
  label10.textContent = '+10';
  scaleEl.appendChild(label10);
}

// Ticks under a slider: one every `interval`, major ones every `majorInterval`
// and always at both ends. Positioned by layoutSliderTicks().
const sliderTicks = []; // { container, ticks: [{ el, frac, major }] }

function addSliderTicks(slider, interval, majorInterval) {
  const min = parseFloat(slider.min);
  const max = parseFloat(slider.max);
  const eps = interval * 0.001;
  const values = [min];
  for (let v = Math.ceil(min / interval) * interval; v <= max + eps; v += interval) {
    if (v > min + eps && v < max - eps) values.push(v);
  }
  values.push(max);
  const container = document.createElement('div');
  container.className = 'slider-ticks';
  const ticks = values.map((v) => {
    const major = v === min || v === max ||
      Math.abs(Math.round(v / majorInterval) * majorInterval - v) < eps;
    const el = document.createElement('div');
    el.className = major ? 'slider-tick slider-tick-major' : 'slider-tick';
    container.appendChild(el);
    return { el, frac: (v - min) / (max - min), major };
  });
  slider.after(container);
  sliderTicks.push({ container, ticks });
}

// Place ticks on whole device pixels (1 px minor, 2 px major, at any display
// scaling), centred on the value, so they all look equally sharp.
function layoutSliderTicks() {
  const dpr = window.devicePixelRatio || 1;
  const minorW = Math.max(1, Math.round(dpr)) / dpr;
  const majorW = Math.max(2, Math.round(2 * dpr)) / dpr;
  for (const { container, ticks } of sliderTicks) {
    const width = container.getBoundingClientRect().width;
    for (const t of ticks) {
      const w = t.major ? majorW : minorW;
      t.el.style.width = `${w}px`;
      t.el.style.left = `${Math.round((t.frac * width - w / 2) * dpr) / dpr}px`;
    }
  }
}

function buildSliderTicks() {
  addSliderTicks(satLevelSlider, 1, 10);
  addSliderTicks(kneeWidthSlider, 1, 10);
  addSliderTicks(ratioSlider, 1, 1);         // every position is a real stop
  addSliderTicks(outputGainSlider, 1, 10);
  addSliderTicks(minRecoverySlider, 100, 500);
  layoutSliderTicks();
}

// --- Presets ---------------------------------------------------------------
// Built-in presets go from gentle compression to hard limiting (ratio 0 =
// infinite). All are normalized (makeup gain = |threshold| * (1 - 1/ratio)),
// so they all peak at 0 dBFS; they differ in how much quiet passages are
// raised and how hard and fast the loud ones are held down.

// Knee widens as the ratio gets gentler: a soft, wide knee makes gentle
// compression transparent; a limiter wants a nearly hard knee. Every knee
// stays below 2 × |threshold|, so the makeup gains remain exactly normalized.
const BUILTIN_PRESETS = {
  smooth:     { saturationLevel: -18, kneeWidth: 18, ratio: 2, outputGain: 9,  minRecovery: 300, autoRecovery: true },
  music:      { saturationLevel: -21, kneeWidth: 12, ratio: 3, outputGain: 14, minRecovery: 200, autoRecovery: true },
  voice:      { saturationLevel: -24, kneeWidth: 8, ratio: 6, outputGain: 20, minRecovery: 120, autoRecovery: true },
  aggressive: { saturationLevel: -20, kneeWidth: 2, ratio: 0, outputGain: 20, minRecovery: 50,  autoRecovery: true },
};

let userPresets = {};

function currentParams() {
  return {
    saturationLevel: parseFloat(satLevelSlider.value),
    kneeWidth: parseFloat(kneeWidthSlider.value),
    ratio: currentRatio(),
    // Exact normalized gain (the slider rounds to 0.1 dB).
    outputGain: autoGainCheckbox.checked
      ? normalizedGain(parseFloat(satLevelSlider.value), currentRatio(), parseFloat(kneeWidthSlider.value))
      : parseFloat(outputGainSlider.value),
    minRecovery: parseInt(minRecoverySlider.value),
    autoRecovery: autoRecoveryCheckbox.checked,
  };
}

function paramsEqual(a, b) {
  return !!a && !!b &&
    Math.abs(a.saturationLevel - b.saturationLevel) < 1e-6 &&
    Math.abs(a.kneeWidth - b.kneeWidth) < 1e-6 &&
    (a.ratio || 0) === (b.ratio || 0) &&
    Math.abs(a.outputGain - b.outputGain) < 1e-6 &&
    Math.abs(a.minRecovery - b.minRecovery) < 1e-6 &&
    (a.autoRecovery !== false) === (b.autoRecovery !== false);
}

function isNormalized(p) {
  return Math.abs(p.outputGain - normalizedGain(p.saturationLevel, p.ratio || 0, p.kneeWidth)) < 0.05;
}

function setSliders(p) {
  satLevelSlider.value = p.saturationLevel;
  kneeWidthSlider.value = p.kneeWidth;
  setRatio(p.ratio || 0);
  outputGainSlider.value = p.outputGain;
  minRecoverySlider.value = p.minRecovery;
  satValueEl.textContent = `${parseFloat(p.saturationLevel).toFixed(1)} dB`;
  kneeValueEl.textContent = `${parseFloat(p.kneeWidth).toFixed(1)} dB`;
  showGain(parseFloat(p.outputGain));
  recValueEl.textContent = `${parseInt(p.minRecovery)} ms`;
  autoRecoveryCheckbox.checked = p.autoRecovery !== false; // older presets: on
  updateRecoveryLabel();
}

function renderUserPresets() {
  while (userPresetsGroup.firstChild) userPresetsGroup.removeChild(userPresetsGroup.firstChild);
  const names = Object.keys(userPresets);
  userPresetsGroup.hidden = names.length === 0;
  for (const name of names) {
    const opt = document.createElement('option');
    opt.value = 'user:' + name;
    opt.textContent = name;
    userPresetsGroup.appendChild(opt);
  }
}

// Save is enabled only in Custom mode; Delete only for user presets.
function updatePresetButtons(selectedKey) {
  const isCustom = selectedKey === 'custom';
  savePresetBtn.disabled = !isCustom;
  deletePresetBtn.disabled = isCustom || !selectedKey.startsWith('user:');
}

function markCustom() {
  presetSelect.value = 'custom';
  updatePresetButtons('custom');
}

function applyPreset(key) {
  let p = null;
  if (key.startsWith('user:')) p = userPresets[key.slice(5)];
  else p = BUILTIN_PRESETS[key];
  if (!p) return;
  setSliders(p);
  // Normalize Output follows the preset: on when its gain matches |saturation|.
  autoGainCheckbox.checked = isNormalized(p);
  outputGainSlider.classList.toggle('thumb-muted', autoGainCheckbox.checked);
  showGain(p.outputGain);
  saveSettings();
  drawPlot(lastLevels);
  updatePresetButtons(key);
  sendParams(currentParams());
}

function detectMatchingPreset() {
  const p = currentParams();
  for (const [key, bp] of Object.entries(BUILTIN_PRESETS)) {
    if (paramsEqual(p, bp)) return key;
  }
  for (const [name, up] of Object.entries(userPresets)) {
    if (paramsEqual(p, up)) return 'user:' + name;
  }
  return 'custom';
}

presetSelect.addEventListener('change', () => {
  const key = presetSelect.value;
  if (key === 'custom') { updatePresetButtons('custom'); return; }
  applyPreset(key);
});

// Naming a new preset happens inline (prompt()/alert() are unreliable in
// extension popups): Save shows a name field, Save again / Enter confirms,
// Cancel / Escape aborts.
let naming = false;

function setNaming(on) {
  naming = on;
  presetSelect.hidden = on;
  deletePresetBtn.hidden = on;
  presetNameInput.hidden = !on;
  cancelPresetBtn.hidden = !on;
  presetNameInput.classList.remove('invalid');
  presetNameInput.title = '';
  if (on) {
    presetNameInput.value = '';
    presetNameInput.focus();
  }
}

function presetNameError(name) {
  if (!name) return 'Enter a name';
  const lower = name.toLowerCase();
  if (lower === 'custom' || BUILTIN_PRESETS[lower]) return 'That name is used by a built-in preset';
  return null;
}

function confirmPresetName() {
  const name = presetNameInput.value.trim();
  const err = presetNameError(name);
  if (err) {
    presetNameInput.classList.add('invalid');
    presetNameInput.title = err;
    presetNameInput.placeholder = err;
    presetNameInput.value = '';
    presetNameInput.focus();
    return;
  }
  userPresets[name] = currentParams();
  chrome.storage.local.set({ userPresets });
  renderUserPresets();
  setNaming(false);
  presetNameInput.placeholder = 'Name for this preset';
  presetSelect.value = 'user:' + name;
  updatePresetButtons(presetSelect.value);
}

savePresetBtn.addEventListener('click', () => {
  if (!naming) setNaming(true);
  else confirmPresetName();
});

cancelPresetBtn.addEventListener('click', () => setNaming(false));

presetNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); confirmPresetName(); }
  else if (e.key === 'Escape') { e.preventDefault(); setNaming(false); }
});

presetNameInput.addEventListener('input', () => {
  presetNameInput.classList.remove('invalid');
});

deletePresetBtn.addEventListener('click', () => {
  const key = presetSelect.value;
  if (!key.startsWith('user:')) return;
  delete userPresets[key.slice(5)];
  chrome.storage.local.set({ userPresets });
  renderUserPresets();
  markCustom();
});

// Any manual slider/checkbox change switches to Custom and enables Save.
document.querySelectorAll('input[type="range"]').forEach((s) => s.addEventListener('input', markCustom));
autoGainCheckbox.addEventListener('change', markCustom);
autoRecoveryCheckbox.addEventListener('change', markCustom);

window.addEventListener('load', async () => {
  const stored = await chrome.storage.local.get(null);
  applySettings(stored);
  if (stored.autoGain !== undefined) autoGainCheckbox.checked = stored.autoGain;
  outputGainSlider.classList.toggle('thumb-muted', autoGainCheckbox.checked);
  showGain(outputGainSlider.value);
  if (stored.autoRecovery !== undefined) autoRecoveryCheckbox.checked = stored.autoRecovery;
  updateRecoveryLabel();

  // Drop per-tab state keys written by a pre-release build (no longer used).
  const staleKeys = Object.keys(stored).filter((k) => k.startsWith('limiterState_'));
  if (staleKeys.length) chrome.storage.local.remove(staleKeys);

  // Presets: render user list and preselect whichever matches current settings.
  userPresets = stored.userPresets || {};
  renderUserPresets();
  const matching = detectMatchingPreset();
  presetSelect.value = matching;
  updatePresetButtons(matching);

  buildMeterScale();
  buildSliderTicks();
  initPlot();
  updateTickGeometry();
  drawPlot(null);

  // Restore active state if the limiter is running in this tab.
  const frames = await findActiveFrames();
  if (frames.length && !isActive) {
    activeFrameIds = frames;
    const statuses = await sendToActiveFrames({ action: 'status' });
    enterActiveState(statuses.some((s) => s && s.suspended));
  }
});
