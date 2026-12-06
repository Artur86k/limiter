// Generates listening test signals for Auto Recovery (not part of the extension).
//   node tests/make-test-signals.js
// Writes to tests/audio/:
//   stimulus_<f>k.wav            1 kHz bed at -10 dBFS + <f> kHz bursts (peak sum 0 dBFS),
//                                burst lengths 0.05 ... 300 ms, one per second
//   processed_<f>k_auto-off.wav  the stimulus through limiter-worklet.js, Auto Recovery off
//   processed_<f>k_auto-on.wav   ... Auto Recovery on
//   bass_tones*.wav              40/60/100/150 Hz tones at 0 dBFS, 2 s each (limited by 6 dB)
//   bass_bed*.wav                60 Hz bed at -10 dBFS + 10 kHz bursts (as stimulus, bass bed)
//   markers.txt                  burst start times
// It also prints the harmonic distortion (THD) the limiter adds to sustained
// bass tones, Auto Recovery off vs on, for several Min Recovery settings.
// Limiter settings: threshold -6 dB, ratio inf, knee 0, makeup 0, min recovery 50 ms.
// Listen to the 1 kHz tone right after each burst: it dips and comes back. With
// Auto Recovery on, short bursts recover fast and long bursts recover slowly.
const fs = require('fs');
const path = require('path');
const SR = 48000;
global.sampleRate = SR;
let Proc;
global.AudioWorkletProcessor = class { constructor() { this.port = { postMessage() {}, onmessage: null }; } };
global.registerProcessor = (n, c) => { Proc = c; };
eval(fs.readFileSync(path.join(__dirname, '..', 'limiter-worklet.js'), 'utf8'));

// --- AnalyserNode emulation (Web Audio spec) ---
const N = 2048;
const win = new Float64Array(N);
for (let i = 0; i < N; i++) { const a = 0.16, a0 = (1 - a) / 2, a1 = 0.5, a2 = a / 2; win[i] = a0 - a1 * Math.cos(2 * Math.PI * i / N) + a2 * Math.cos(4 * Math.PI * i / N); }
function fftMag(x) {
  const re = Float64Array.from(x, (v, i) => v * win[i]), im = new Float64Array(N);
  for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < N; i += len) { let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) { const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
  }
  const m = new Float64Array(N / 2); for (let k = 0; k < N / 2; k++) m[k] = Math.hypot(re[k], im[k]) / N; return m;
}
function makeAnalyser() {
  const smooth = new Float64Array(N / 2);
  return (last) => { // last: Float64Array(N) newest samples
    const mag = fftMag(last);
    const bytes = new Uint8Array(N / 2);
    for (let k = 0; k < N / 2; k++) {
      smooth[k] = 0.3 * smooth[k] + 0.7 * mag[k];
      const db = 20 * Math.log10(smooth[k] || 1e-30);
      bytes[k] = Math.max(0, Math.min(255, Math.floor(255 / 70 * (db + 100))));
    }
    let ss = 0; for (let i = 0; i < N; i++) ss += last[i] * last[i];
    const rms = Math.sqrt(ss / N);
    // processor.js math
    let ws = 0, tm = 0; for (let i = 0; i < bytes.length; i++) { const mg = bytes[i] / 255; ws += (i * SR / (2 * bytes.length)) * mg; tm += mg; }
    const centroid = tm > 0 ? ws / tm : 0;
    const lowBins = Math.floor((200 * bytes.length) / (SR / 2));
    let le = 0; for (let i = 0; i < lowBins; i++) le += bytes[i] / 255; le /= Math.max(lowBins, 1);
    return { centroid, lowEnergy: le, rms };
  };
}


const WIDTHS_MS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 300];
const PERIOD = SR; // one burst per second, first at 1 s
const TOTAL = SR * (WIDTHS_MS.length + 2);

function stimulus(hf, bedHz = 1000) {
  const bedA = Math.pow(10, -10 / 20), hfA = 1 - bedA;
  const x = new Float32Array(TOTAL);
  const fade = Math.round(0.010 * SR); // 10 ms fade in/out of the whole file
  for (let n = 0; n < TOTAL; n++) {
    const k = n - SR; // time since first burst slot
    const slot = Math.floor(k / PERIOD), inSlot = k - slot * PERIOD;
    // Continuous 1 kHz bed; slots start on whole seconds, where the bed is at a
    // crest, so bed + burst (also starting at a crest) peaks at 0 dBFS.
    let v = bedA * Math.cos(2 * Math.PI * bedHz * n / SR);
    if (k >= 0 && slot < WIDTHS_MS.length) {
      const w = Math.max(1, Math.round(WIDTHS_MS[slot] * SR / 1000));
      if (inSlot < w) v += hfA * Math.cos(2 * Math.PI * hf * inSlot / SR);
    }
    const g = Math.min(1, n / fade, (TOTAL - 1 - n) / fade);
    x[n] = v * g;
  }
  return x;
}

// Sustained bass tones: 0.5 s silence, then each tone 2 s at 0 dBFS + 0.5 s gap.
const TONES = [40, 60, 100, 150];
const TONE_LEN = 2 * SR, GAP = SR / 2;
function bassTones() {
  const x = new Float32Array(GAP + TONES.length * (TONE_LEN + GAP));
  const fade = Math.round(0.02 * SR);
  TONES.forEach((f, i) => {
    const s0 = GAP + i * (TONE_LEN + GAP);
    for (let n = 0; n < TONE_LEN; n++) {
      const g = Math.min(1, n / fade, (TONE_LEN - 1 - n) / fade);
      x[s0 + n] = g * Math.sin(2 * Math.PI * f * n / SR);
    }
  });
  return x;
}

// THD of tone i in y: harmonics 2..10 over H1, from the steady second second
// of the tone (exactly 1 s = whole number of cycles, so no window needed).
function thd(y, i) {
  const f = TONES[i], s0 = GAP + i * (TONE_LEN + GAP) + SR / 2;
  const amp = (h) => { let re = 0, im = 0; for (let n = 0; n < SR; n++) { const a = 2 * Math.PI * f * h * n / SR; re += y[s0 + n] * Math.cos(a); im += y[s0 + n] * Math.sin(a); } return Math.hypot(re, im) * 2 / SR; };
  const h1 = amp(1); let sum = 0; for (let h = 2; h <= 10; h++) sum += amp(h) ** 2;
  return { thdPct: 100 * Math.sqrt(sum) / h1, levelDb: 20 * Math.log10(h1) };
}

function processSignal(x, auto, minRecovery = 50) {
  const p = new Proc();
  p.port.onmessage({ data: { type: 'params', saturationLevel: -6, kneeWidth: 0, outputGain: 0, lookaheadMs: 0.5, minRecovery, autoRecovery: auto, ratio: 0 } });
  const analyse = makeAnalyser();
  const hist = new Float64Array(N); let hpos = 0, nextFrame = 800;
  const y = new Float32Array(x.length);
  const L = new Float32Array(128), oL = new Float32Array(128), oR = new Float32Array(128);
  for (let s0 = 0; s0 + 128 <= x.length; s0 += 128) {
    for (let i = 0; i < 128; i++) { L[i] = x[s0 + i]; hist[hpos] = L[i]; hpos = (hpos + 1) % N; }
    if (s0 >= nextFrame) { // like processor.js: spectral data at ~60 Hz
      nextFrame += 800;
      const last = new Float64Array(N); for (let i = 0; i < N; i++) last[i] = hist[(hpos + i) % N];
      p.port.onmessage({ data: { type: 'spectral', ...analyse(last) } });
    }
    p.process([[L, L]], [[oL, oR]]);
    y.set(oL, s0);
  }
  return y;
}

function writeWav(file, x) {
  const n = x.length, b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 4, 28);
  b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.max(-1, Math.min(1, x[i])) * 32767);
    b.writeInt16LE(v, 44 + i * 4); b.writeInt16LE(v, 46 + i * 4);
  }
  fs.writeFileSync(file, b);
}

const outDir = path.join(__dirname, 'audio');
fs.mkdirSync(outDir, { recursive: true });
for (const hf of [10000, 15000, 20000]) {
  const k = hf / 1000 + 'k';
  const x = stimulus(hf);
  writeWav(path.join(outDir, `stimulus_${k}.wav`), x);
  writeWav(path.join(outDir, `processed_${k}_auto-off.wav`), processSignal(x, false));
  writeWav(path.join(outDir, `processed_${k}_auto-on.wav`), processSignal(x, true));
  console.log('written', k);
}
// Bass bed + bursts, and sustained bass tones
{
  const x = stimulus(10000, 60);
  writeWav(path.join(outDir, 'bass_bed_stimulus.wav'), x);
  writeWav(path.join(outDir, 'bass_bed_processed_auto-off.wav'), processSignal(x, false));
  writeWav(path.join(outDir, 'bass_bed_processed_auto-on.wav'), processSignal(x, true));
  const t = bassTones();
  writeWav(path.join(outDir, 'bass_tones_stimulus.wav'), t);
  writeWav(path.join(outDir, 'bass_tones_processed_auto-off.wav'), processSignal(t, false));
  writeWav(path.join(outDir, 'bass_tones_processed_auto-on.wav'), processSignal(t, true));
  console.log('written bass files');
  console.log('');
  console.log('THD added to sustained 0 dBFS tones (threshold -6 dB, inf:1), Auto Recovery off / on:');
  console.log('min recovery | ' + TONES.map((f) => `${f} Hz`.padStart(15)).join(' | '));
  for (const mr of [10, 20, 50, 150, 500]) {
    const off = processSignal(t, false, mr), on = processSignal(t, true, mr);
    console.log(`${String(mr).padStart(9)} ms | ` + TONES.map((f, i) => `${thd(off, i).thdPct.toFixed(2).padStart(6)} / ${thd(on, i).thdPct.toFixed(2).padEnd(6)}`).join(' | ') + '   (%)');
  }
  const off = processSignal(t, false, 50), on = processSignal(t, true, 50);
  console.log('output level dBFS (50 ms):   ' + TONES.map((f, i) => `${thd(off, i).levelDb.toFixed(1)} / ${thd(on, i).levelDb.toFixed(1)}`).join(' | '));
}

const markers = WIDTHS_MS.map((w, i) => `${(1 + i).toFixed(1)} s  burst ${w} ms`).join('\n');
fs.writeFileSync(path.join(outDir, 'markers.txt'), markers + '\n');
console.log(markers);
