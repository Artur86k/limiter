# TODO

## Audit 2026-12-05 — pre-build fixes

> **Status: implemented 2026-12-05 (v1.2.0).** All blockers, should-fix, and
> packaging items below are done. The perf gain-computer is implemented and
> verified: output is bit-identical to the old code (max gain diff 1.4e-14 dB
> over a full param/envelope sweep) and ~5.9x faster in a Node proxy benchmark.
> Lookahead slider removed (fixed 1.5 ms internally); preset system added
> (Smooth / Aggressive / Voice / Music + user presets). iframes are now
> processed (allFrames injection + per-frame messaging).

### Blockers

- [x] **iframe audio never processed.** `interceptor.js`/`bridge.js` run with
  `all_frames: true`, but `popup.js` injects `processor.js` via
  `executeScript` without `allFrames: true` → top frame only. Embedded players
  (YouTube/SoundCloud embeds, ads) stay unlimited, and every iframe's bridge
  also answers `tabs.sendMessage` with `{error:'no processor'}` after 1 s
  (response race). Fix: `allFrames: true` in the injection target, or drop the
  iframe claim from the readme.
- [x] **`bridge.js` 1-second timeout false-fails `start`.** Worklet loading +
  creating a chain per media element can exceed 1 s on pages with many
  players; the bridge then answers `{error:'no processor'}` and the real
  response is dropped. Make the timeout action-dependent (much longer for
  `start`, or none).
- [x] **Autoplay-policy hole → possible silence.** `activate()` resumes
  `audioContext` *before* it is created (it is created inside
  `processMediaElement`). After `createMediaElementSource`, a suspended
  context routes the element's audio nowhere. Resume (and await) after chain
  creation, and check `state === 'running'`.
- [x] **Manifest gaps.** No `minimum_chrome_version` —
  `content_scripts.world: "MAIN"` requires Chrome 111+, and on older Chrome
  the extension silently does nothing. `activeTab` is redundant with
  `<all_urls>` (and PRIVACY.md's stated justification for it is inaccurate).
  Bump version when shipping fixes.

### Should fix

- [x] **Clicks on live parameter changes** (`limiter-worklet.js`): moving
  Lookahead jumps the ring-buffer read index mid-stream (discontinuity);
  Output Gain steps gain instantly. Smooth both (ramp the delay read or apply
  on next activation; fade gain changes over a few ms).
- [x] **Double-started rAF loops:** calling `activate()` twice (popup state
  desync) runs `startProcessingLoop` per chain again — two spectral loops
  posting to each worklet. Add a per-chain guard.
- [x] **Perf: gain computer without per-sample dB math** — see detailed plan
  in the next section of this file.
- [x] **Minor leaks:** `processedElements`/`mediaSourceCache` hold strong
  refs to removed media elements forever (Map keyed by element, never cleaned
  on removal).

### Store packaging

- [x] **Junk in the folder (~2.4 MB that would ship in the zip):** `.git/`,
  `.claude/`, `TODO.md`, `codex session.txt`, `bg_image.jpg`, promo tiles,
  `Screenshot_SC/YT.png`. The build needs only: `manifest.json`,
  `popup.html/js`, `interceptor.js`, `bridge.js`, `processor.js`,
  `limiter-worklet.js`, 3 icons. `.gitignore` now excludes the marketing/dev
  files, so a git-based export is clean — but a direct folder zip still
  contains them; zip only the file set above (or `git archive`) when building.
- [x] **Stale readme:** documents `webext.js`, which doesn't exist; the
  iframe-support claim is wrong until the iframe blocker above is fixed.

### Notes (accepted risk / cosmetic)

- The MAIN-world `postMessage` protocol is unauthenticated — any page script
  can forge `audioLimiter_toPage` messages (can only toggle its own tab's
  limiter; low risk, but a shared secret via the bridge would close it).
- Popup transfer plot caps the curve at 0 dB while the worklet can output
  above 0 dBFS — cosmetic mismatch with the +10 dB meter scale.
- `<all_urls>` + document_start MAIN-world injection on every page will draw
  store-review scrutiny; PRIVACY.md is fine, but the listing needs a strong
  purpose justification. DRM pages (Netflix etc.) can't work — already
  documented.

---

## Performance: gain computer without per-sample dB math

Ported from the ESP32-S3 version of this limiter (pdm_mic project,
`esp32s3-pdm-mic-stream/main/limiter.c`, 2026-11-11). There the same change
cut the limiter from 30 % to 3.5 % of a 240 MHz core at 48 kHz, with output
equal to the old code within 1 LSB (gain difference < 0.00001 dB).

Rules (keep them):
- **dB only for parameters and the UI.** Convert thresholds / gains to linear
  once per block (or when a parameter changes), never per sample.
- **Gain is still computed on every sample.** No block-rate or interpolated
  gain: a stepped gain in transients creates spurs and widens the spectrum.
- Same curve as now (instant attack, soft knee, `gr = sat - envDb` above it).

- [x] `limiter-worklet.js` `process()`: replace the per-sample
      `20 * Math.log10(envelope)` (line ~126) and
      `Math.pow(10, gainReductionDb / 20)` (line ~140) with a linear-domain
      gain computer. Per block:
      ```js
      const loLin  = 10 ** ((sat - knee / 2) / 20);   // knee start
      const hiLin  = 10 ** ((sat + knee / 2) / 20);   // knee end
      const satLin = 10 ** (sat / 20);
      const kk     = Math.LOG2E * Math.LN10 / 20 / (2 * knee); // log2(g) = -over^2 * kk
      ```
      per sample:
      ```js
      let g;
      if (env >= hiLin)      g = outGainLin * satLin / env;          // one divide
      else if (env > loLin)  { const over = 20 * Math.log10(env) - (sat - knee / 2);
                               g = outGainLin * 2 ** (-over * over * kk); }   // knee zone only
      else                   g = outGainLin;
      ```
      `knee <= 0`: hard knee, `g = env > satLin ? outGainLin * satLin / env : outGainLin`.
      In C the knee zone uses fast log2/exp2 (bit tricks + polynomial,
      error ~1e-7); in JS `Math.log10` / `**` in the knee only is enough.
- [x] Meters: the gain-reduction / level meters may stay in dB, but convert
      once per block (track the min gain / max peak in linear, then one log).
- [x] Ring buffer index: `(writeIndex + 1) % maxDelaySamples` per sample ->
      `if (++writeIndex === maxDelaySamples) writeIndex = 0`.
- [x] Verify: run old and new `process()` offline on the same audio (speech +
      quiet floor so the envelope passes through the knee) and compare: max
      output difference, max gain difference in dB, and the largest
      sample-to-sample gain step (must be identical, i.e. no new steps).
- [x] Measure before/after (e.g. `performance.now()` around `process()` over
      a few thousand blocks, or the DevTools performance panel on the
      AudioWorklet thread). Done in Node: ~5.9x faster (41.8 ms vs 248.2 ms
      over 20k blocks); confirm on the real AudioWorklet thread if desired.

Note: the adaptive parts (hold timer, peakRate, centroid / lowEnergy release)
are cheap per-sample arithmetic; the hold calculation on attack runs only on
new peaks and can stay.

---

## Review 2026-12-06 — fixes on top of the 1.2.0 audit (still v1.2.0, unreleased)

Implemented; needs a manual browser test before upload (see checklist below).

- [x] **Silence after DOM moves (regression from the leak fix).** Releasing a
  media element on removal disconnected its source and forgot it; a page that
  re-inserts the element (re-parenting, theater mode) could never capture it
  again (`createMediaElementSource` throws once used) → silent. Replaced with
  one shared `mediaBus` per frame: sources are captured once and stay on the
  bus; activation only re-routes the bus. Also limits the summed mix (several
  players no longer exceed the ceiling) and runs one chain/FFT loop instead of
  one per element.
- [x] **Activation hang without user gesture.** `await audioContext.resume()`
  could wait until the user clicks the page (bridge then timed out after 15 s).
  Now waits ≤ 300 ms, resumes on the first pointerdown/keydown, and the popup
  shows "click the page once to start audio" while suspended.
- [x] **Presets vs Normalize Output.** Presets left Normalize on with a gain
  ≠ |sat|, and three of four peaked at −6 dBFS. Built-ins are now normalized
  (Smooth −6/6/400, Music −10/6/200, Voice −14/3/120, Aggressive −20/1/50);
  applying a preset sets Normalize to match.
- [x] **Meter stalls on dead frames.** Only frames where `start` succeeded are
  polled/stopped; frames without audio are dropped.
- [x] **prompt()/alert() in popup** → inline name field (Enter / Escape).
- [x] **"Receiving end does not exist" on tabs opened before install/update.**
  Popup injects `bridge.js` too (guarded; replaces an orphaned copy).
  Raw errors are mapped to readable messages.
- [x] **Per-tab state keys leaked in storage.local** → state is read from the
  frames via `executeScript` on popup open; old keys are removed.
- [x] **Overshoot while dragging with Normalize on** (sat smoothed in dB,
  gain in linear). Both now glide in dB in lockstep within each block.
- [x] **Pre-existing ~0.05 dB overshoot** (envelope release inside the
  lookahead window) → per-sample ceiling guard. Offline test with random
  parameter jumps: max output exactly 0.00 dBFS (was +0.05).
- [x] **5.1 sources lost the centre channel** → worklet input is
  `channelCountMode: 'explicit'`, speakers down-mix to stereo.
- [x] UI text: subtitle, status messages, On/Off button, `−∞ dB` / `-12.3 dB`
  spacing. Store description, manifest description, PRIVACY.md, readme updated.

### Manual test checklist (before upload)
1. Load unpacked; no errors on `chrome://extensions`.
2. YouTube: turn on, play, toggle theater mode / miniplayer → audio continues
   and stays limited; turn off/on repeatedly.
3. Tab opened *before* reloading the extension → turning on works (no reload).
4. Page never clicked (autoplay video) → status shows the click hint; click
   page → audio, status changes to "Processing audio ✓".
5. SoundCloud (Web Audio) and a page with an embedded YouTube iframe.
6. Presets: each applies live; Normalize toggles to match; save/rename/delete
   a user preset with Enter/Escape; reserved names rejected.
7. Drag saturation fast with Normalize on → OUT meter never above 0.0 dB.
8. Close and reopen popup → On state and meters restored.
9. chrome:// page and Web Store page → "Can't run on this page…".
10. Known limitation to watch: media from another origin without CORS plays
    silent through Web Audio (browser rule); check a few sites.

- [x] **CPU of popup and page.** Measured per Chrome process (Playwright
  Chromium, 145 Hz display loop, software GPU, so absolute values are high):

  | State | before | after |
  |---|---|---|
  | popup open, limiter on (all processes) | 57 % | 16–18 % |
  | popup renderer | 28.9 % | 2.6–6 % |
  | GPU process (popup open) | 14 % | 3–6.5 % |
  | popup layouts per 10 s | 1877 | 135 |
  | page main thread, limiter on | 4.5 % | 1.6 % |
  | GPU process, popup closed | 1.8 % | 0 % |

  Popup: plot canvas drawn only when a setting changes, L/R dots are elements
  moved with transform; meter bars/peak ticks move with transform (a cover
  slides off a fixed gradient), DOM written only on change, dB readouts at
  most ~16/s while falling (at once when rising); redraws capped at ~70/s.
  Page: spectral loop is a 33 ms timer instead of rAF (an rAF loop renders a
  page frame every display refresh), skipped while Auto Recovery is off; it
  now also keeps running in background tabs playing audio (was frozen).
  Auto Recovery at 30 Hz spectral updates matches 60 Hz within ~6 ms.
  Script: scratchpad pw/cpu.js.

### Feature ideas (not started)
Per-site "always on"; arm with no sources yet (catch players that appear
later); icon badge; gain-reduction meter; bypass/A-B button; tooltips;
keyboard shortcut (needs a service worker); Edge store; localisation;
spectral analysis inside the worklet (would drop the AnalyserNode and the
main-thread loop entirely).

### Automated browser test 2026-12-06 (Playwright Chromium 149, unpacked limiter-store)
All checks pass: `<audio>` page, DOM move, late-added player, two players
(+5 dB summed in → 0.00 dB out), Web Audio page, cross-origin iframe,
presets/Normalize/save/delete, fast slider sweep (out ≤ 0.00 dB), popup
reopen restores state, on/off/on, no-media error, chrome:// error, YouTube
(activate, theater mode on/off, 7 on/off rounds), Wikimedia .ogg.
Found + fixed: sandboxed iframes (YouTube) received 'start' and stalled
activation ~16 s on the bridge timeout → popup now only targets frames where
processor.js ran (it evaluates to `true`); activation ~330 ms.
Not covered: the "click the page once" hint (headless Chromium did not block
autoplay); tabs opened before an extension update; branded Chrome.

### 2026-12-06 — UI additions
- [x] Version shown next to the title (read from the manifest).
- [x] Lookahead 1.5 → 0.5 ms (hold stays ≥ 5 ms; ceiling guard unchanged).
- [x] **Auto Recovery** switch under Normalize Output (default on = previous
  behaviour). Off: fixed 5 ms hold, recovery exactly as set; the slider label
  changes "Min Recovery Time" → "Recovery Time". Saved in settings and in
  user presets (older presets load as on).
- [x] Labels renamed: Saturation Level → **Threshold**, Output Gain →
  **Makeup Gain** (value shows "(auto)" while Normalize Output sets it).
  Internal/storage names unchanged (`saturationLevel`, `outputGain`).
- [x] **Ratio** control (1, 1.5, 2, 3, 4, 6, 8, 10, 20, ∞ : 1; default ∞ =
  previous limiter). Compressor into a ceiling: output is capped at the level
  a 0 dBFS input reaches (threshold × (1 − 1/R)); Normalize sets makeup to
  match. Ceiling glides in lockstep with makeup gain. Offline: static curve
  matches the Giannoulis soft-knee formula (6e-7 dB); random threshold+ratio
  jumps with +6 dBFS input → max out 0.000 dBFS. Popup compacted to 590 px
  (Chrome limit 600).
- [x] **Stale page code detection.** A tab keeps the processor/worklet from
  when the limiter was first turned on there; after an extension update or
  reload the new popup talked to old code (e.g. Ratio ignored → output stuck
  at the threshold). The popup now fingerprints processor.js + worklet
  (SHA-256), passes it to the page, and if a frame runs a different copy it
  shows "The extension was updated. Reload this page to use the new version."
- [x] Popup width 450 → 346 px (÷1.3); plot 138 px so a two-line status still fits under Chrome's 600 px popup limit.
- [x] Built-in presets use Ratio: Smooth -18/2:1/+9, Music -21/3:1/+14, Voice -24/6:1/+20, Aggressive -20/∞/+20 (all normalized, dropdown ordered gentle → strong).
- [x] **Auto Recovery rework (dual release).** Test proposed by the user:
  1 kHz bed −10 dBFS + 10/15/20 kHz bursts 0.05–300 ms (peak 0 dBFS) showed
  the old spectral adaptation did nothing (recovery ~22–27 ms to −3 dB at
  every width, on = off). Added a slow envelope (charges with τ≈50 ms toward
  the held peak only while the signal is within 6 dB of it; recovers 5× the
  set time); limiter follows max(fast, slow). Now: ≤20 ms bursts recover at
  the set time; 100 ms → 49 ms, 300 ms → 158 ms to −3 dB, identical at
  10/15/20 kHz. Bass click (2 ms, 100 Hz) stays fast (120 vs 107 ms).
  Ceiling/ratio tests still exact (0.000 dBFS). Scripts: scratchpad
  autorec2.js (HF bursts), autorec.js (LF bursts).
- [x] Bass test (tests/make-test-signals.js → tests/audio/bass_*.wav): THD the
  limiter adds to sustained 0 dBFS tones held 6 dB down, Auto Recovery off → on:
  min recovery 10 ms: 40 Hz 6.87 → 0.01 %, 60 Hz 2.09 → 0.07 %, 100 Hz 3.56 →
  0.01 %, 150 Hz 1.07 → 0.02 %; at 50 ms: 2.01/0.52/0.93/0.26 % → ≤ 0.01 %.
  60 Hz bed + bursts: short bursts recover fast, 100/300 ms bursts slowly.
- [x] **Meters: no lost peaks, display-rate animation.** processor.js kept only
  the latest 16 ms worklet report, so the ~33 ms popup poll dropped short peaks
  (test: 3 ms 0 dBFS clicks every ~0.7 s; the meter showed 0–1 of 11–28).
  Now processor.js keeps the max since the last getLevels (reset on read; only
  while polled, so no stale peak on popup open), and the popup polls at ~30/s
  without blocking while bars, red peak ticks and the plot animate every frame.
  Same test: 28/28 clicks shown. Regression suite unchanged (28/29, known
  flaky second-player check). Diagram: tests/diagram/index.html.
- [x] **Knee range 0–30 dB** (was 0–6, step now 0.5, major ticks every 10).
  A knee can now reach 0 dBFS (threshold > −knee/2), so the ceiling is defined
  as where a 0 dBFS input lands on the curve (ceilingDb() in worklet and popup,
  = threshold × slope whenever the knee ends below 0 dBFS, so presets are
  unchanged); Normalize Output uses it and re-normalizes when the knee moves.
  E.g. −6 dB, ∞:1, knee 30: makeup +7.3 dB (old formula would give +6 and
  peaks at −1.35 dB). Tests: curve vs reference ≤ 1e-6 dB for knees 0–30,
  normalized 0 dBFS → 0.000 dB, random jumps incl. knee up to +6 dBFS input:
  max 0.000 dBFS; browser suite unchanged (28/29, known flaky check).
- [x] **Spotify (and other off-DOM players) could not be enabled.** Spotify's
  web player plays through a `<video>` that is never added to the DOM
  (Widevine-encrypted MSE `blob:`), so `querySelectorAll` found nothing:
  "No audio or video found". Web Audio *can* process it (measured −0.2 dBFS
  through a MediaElementSource). interceptor.js now patches
  `HTMLMediaElement.prototype.play` to register every element that plays
  (WeakRefs); processor.js captures those on activation, and while active
  captures any element as it starts playing. Needs a page reload after the
  extension update (interceptor runs at document_start). Test page
  detached.html: v1.1.1 fails ("No audio sources found"), new passes 5/5;
  regression suite unchanged.
- [x] Status box is always one line (22 px, the height of the power button
  row): a message longer than the box scrolls sideways to its end, pauses and
  scrolls back (30 px/s, cycle ≥ 4 s); full text also as a tooltip; with
  reduced motion it is cut with an ellipsis instead. Popup height constant at
  581 px. 4 of 12 messages scroll (by 5–70 px), plus raw browser errors.
- [x] Meter sliver: at fractional display scaling (e.g. 125 %) the
  transform-moved cover rounded differently from the gradient bar, leaving a
  1 px coloured line along some tracks at silence. Cover now overlaps the
  track by 1 px top and bottom (clipped), and the bar is hidden at −∞.
- [x] Popup size 352 × 584 px (multiples of 8). Tried to remove a 1–2 px
  see-through strip at the popup's right edge (Windows, fractional scaling);
  it did not help, and other extensions' popups show the same strip: it is
  Chrome's popup frame, not the page. Size kept (layout fits, content 581 px).
- [x] Red peak ticks 2 device pixels wide at any display scaling (were 2 CSS
  px = 3 px at 150 %, blurred to ~4 px by sub-pixel transform moves). Width
  2/devicePixelRatio CSS px, moved with `left` rounded to whole device pixels
  (Chrome snaps box edges to physical pixels); tracks use `contain: layout
  paint` so a tick move lays out only its track (layout time 0.24 % of a
  core). Headless Chrome can't capture real device pixels: verify by eye.
- [x] Red peak tick hold 600 → 900 ms.
- [x] Plot: the knee region of the curve (threshold ± knee/2) is drawn in a cyan close to the curve's blue when knee > 0 (cut off at the 0 dBFS edge); replaced first try with edge ticks.
- [x] Vertical gaps ~1.2x smaller (window padding 10 → 8 px top/bottom, section and control spacing 8/6 → 7/5 px, toggle gap 14 → 12 px); fixed height dropped, popup 584 → 561 px.
- [x] Sliders audited: tracks (302 × 6 px) and handles identical on all five
  (Makeup Gain's handle grey while Normalize Output is on, by design). Ticks
  made consistent: always at both ends (major), Ratio's 10 stops all major,
  Min Recovery majors at 1/500/1000 ms (had no end tick, no majors); minor
  ticks #334155 (were #2a3548, darker than the track), major #4b5b73; ticks
  centred and on whole device pixels (1 px minor / 2 px major, scaled by DPR)
  instead of fractional positions that rendered 1–2 px wide.
- [x] Manual release check (2026-12-06): Spotify, Twitch, YouTube and SoundCloud work in the user's Chrome (Twitch and SoundCloud also confirmed by screenshots: processing, meters, output peaks ≤ 0 dBFS).
- [x] Netflix title-page trailer: processing, meters and curve correct (user screenshot, 2026-12-06). Full protected Netflix playback still unverified.
- [x] Preset knees matched to their ratios: Smooth 18, Music 12, Voice 8, Aggressive 2 dB (were 6/6/4/1); makeup gains unchanged and still exactly normalized.
- [x] Real-site run in the test browser (2026-12-06): YouTube with all four presets — processing, output ≤ 0 dBFS (Aggressive peaks exactly 0.0). SoundCloud asks a fresh browser to sign in, so it was checked by the user instead.
- [x] Live streams (WebRTC voice, e.g. ChatGPT voice mode): showed
  "Processing" with silent meters, because createMediaElementSource gives
  silence for an element with a MediaStream srcObject (and the voice played
  unprocessed). Now tapped with createMediaStreamSource while on; the real
  element is muted, the page keeps its own `muted`/volume through an
  instance property that drives the tap's gain; all undone when off.
  Verified on a local srcObject stream (old: −∞, new: −0.9 in / 0.0 out;
  page mute/unmute followed). A real WebRTC loopback sends no packets in the
  test browser, so ChatGPT itself needs the user's check.
- [x] Hi-res DAC (user's ESS SABRE runs at 384 kHz in Windows): our media
  context ran at 384 kHz (8x the limiter work, 48 kHz voice resampled), and
  ChatGPT/claude.ai voice broke up. Our own context now runs at 48 kHz when
  the device rate is above 96 kHz (Chrome resamples the output). Mic
  recordings in ChatGPT voice: 9 ticks in 12 s of speech with the limiter on
  vs 208 with it off — the rest comes from the pages' own 384 kHz playback
  (claude.ai uses a main-thread ScriptProcessorNode).
- [x] Closed page AudioContexts (voice assistants open/close one per
  session) are skipped and forgotten instead of failing activation with
  "No execution context available" and piling up.
- [ ] Optional: create page AudioContexts at 48 kHz on >96 kHz devices
  (interceptor) to fix the pages' own 384 kHz breakups even when off.
  Changes page audio setup while the limiter is off, so not done yet.
- [x] Live-stream taps moved to their own context (latencyHint 'playback',
  48 kHz): the default interactive buffer ran dry now and then while the
  stream was handed over from Chrome's call playback (intermittent clicks
  in ChatGPT voice, also at 48 kHz device rate). User: "sounds good".
- [x] Plot dots flickered to ~−73 dB: with the bursty stream context, a poll
  with no new report read −100 for that chain and another (quiet) page
  context won the max. A poll with no new report now repeats the last values.
