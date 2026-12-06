# Adaptive Audio Limiter — Chrome Extension

A sample-accurate audio limiter for web pages, built on the AudioWorklet API. Processes all page audio in real-time with adaptive spectral-aware recovery.

![Screenshot](screenshot.png)

## Architecture

```
<audio>/<video> -> MediaElementSource -+
<audio>/<video> -> MediaElementSource -+-> mediaBus -> inputAnalyser -> AudioWorkletNode -> destination
                                                       (spectral,       (per-sample: envelope,
                                                        main thread)     lookahead, gain, metering)

page AudioContext: nodes connected to destination are rerouted -> inputAnalyser -> AudioWorkletNode -> destination
```

All media elements in a frame are summed into one bus and limited together, so the output ceiling holds even when several players sound at once. Each page-owned Web Audio context gets its own chain.

- **AudioWorkletProcessor** (`limiter-worklet.js`): runs on the audio thread — ring buffer lookahead delay, per-sample envelope follower (instant attack, adaptive hold, exponential decay), hard/soft knee gain reduction with adjustable ratio and a ceiling, makeup gain, and stereo level metering.
- **Processor** (`processor.js`): injected into every frame of the page (MAIN world) when the limiter is turned on — creates AudioWorkletNode chains, routes media elements and Web Audio contexts through the limiter, runs a 30 Hz timer-driven spectral analysis loop (FFT centroid, low-energy ratio, RMS; only while Auto Recovery is on, and still running in background tabs that play audio) and sends results to the worklet for adaptive hold/recovery.
- **Interceptor** (`interceptor.js`): patches `AudioContext` constructors and `AudioNode.connect` at `document_start` to track all page Web Audio contexts and destination connections, and `HTMLMediaElement.play` to register media elements that play outside the DOM (e.g. Spotify's web player uses a detached, DRM-protected `<video>`). Elements playing a live stream (`srcObject`, e.g. a WebRTC voice call) are tapped with `createMediaStreamSource` while the limiter is on, because `createMediaElementSource` yields silence for them; the element is muted meanwhile, while the page still sees and controls its own `muted` value and volume.
- **Bridge** (`bridge.js`): content script in ISOLATED world, relays `chrome.runtime` messages to the MAIN world processor via `postMessage`, and exposes the worklet URL via a DOM data attribute. The popup also injects it on demand, so tabs opened before the extension was installed or updated work without a reload.
- **Popup** (`popup.html`, `popup.js`): UI with meters, transfer curve plot, presets, sliders, and Normalize Output toggle. No processing logic.

## Files

| File | World | Role |
|------|-------|------|
| `interceptor.js` | MAIN (content script) | Patches AudioContext/connect/play to track page audio graphs and off-DOM players |
| `bridge.js` | ISOLATED (content script) | Message relay between extension and page |
| `processor.js` | MAIN (injected) | Creates AudioWorkletNode chains, routes audio, spectral analysis loop |
| `limiter-worklet.js` | AudioWorklet thread | Sample-accurate limiter DSP |
| `popup.html` / `popup.js` | Extension popup | UI, meters, parameter control |
| `manifest.json` | — | Extension manifest (MV3) |

## Installation

1. Clone this repo
2. Open `chrome://extensions/`
3. Enable **Developer mode**
4. Click **Load unpacked** and select the repo folder

## Usage

1. Open a page with audio (YouTube, SoundCloud, any HTML5 player)
2. Click the extension icon
3. Click the power button (**Off** → **On**)
4. Adjust sliders — changes apply in real-time
5. Close the popup — the limiter keeps running

## Parameters

UI names map to internal names: Threshold = `saturationLevel`, Makeup Gain = `outputGain`, Ratio = `ratio` (0 = ∞), Min Recovery Time = `minRecovery`, Normalize Output = `autoGain`.

| Parameter | Range | Default | Description |
|-----------|-------|---------|-------------|
| **Threshold** | -30 to 0 dB | -8 dB | Level where limiting begins |
| **Knee** | 0 to 30 dB | 6 dB | Soft knee width (0 = hard knee). A knee wider than twice the threshold's distance from 0 dBFS bends the 0 dBFS point too: the ceiling and Normalize Output follow it, so the loudest peaks still land at exactly 0 dB |
| **Ratio** | 1, 1.5, 2, 3, 4, 6, 8, 10, 20, ∞ : 1 | ∞:1 | Compression above the threshold. ∞:1 = limiter. The output is always capped at the level a 0 dBFS input reaches, so louder input (e.g. several players) cannot exceed it |
| **Makeup Gain** | 0 to +30 dB | +8 dB | Gain after limiting; shows "(auto)" while Normalize Output sets it |
| **Min Recovery Time** / **Recovery Time** | 1 to 1000 ms | 150 ms | Envelope decay time after a peak. With Auto Recovery on it is the minimum (spectral analysis stretches it up to 5×); with it off it is used exactly |
| **Auto Recovery** | on/off | on | Program-dependent recovery: short peaks recover at the set time, sustained loud passages up to 5× slower (dual-release detector, see below); bass-heavy material also recovers slower. Off = fixed 5 ms hold, recovery exactly as set |
| **Normalize Output** | on/off | on | Sets Makeup Gain to −Threshold × (1 − 1/Ratio), so peaks reach 0 dBFS |

Lookahead is fixed at 0.5 ms internally and is no longer a user control: a constant delay keeps the ring buffer stable and avoids clicks when parameters change while audio is playing.

### Presets

The dropdown offers four built-in presets — **Smooth**, **Music**, **Voice**, and **Aggressive** (gentlest to strongest). The first three compress (2:1 to 6:1), Aggressive is a hard limiter (∞:1). All are normalized (Makeup Gain = −Threshold × (1 − 1/Ratio)), so they peak at 0 dBFS and differ in how much quiet passages are raised and how hard and fast loud ones are held down. Move any slider to switch to **Custom**, then click **Save**, type a name and press Enter to store your own preset (kept in local storage); **Delete** removes it. Selecting a preset applies it immediately, even while the limiter is running, and sets Normalize Output to match the preset.

| Preset | Threshold | Ratio | Knee | Makeup gain | Min recovery |
|--------|-----------|-------|------|-------------|--------------|
| Smooth | -18 dB | 2:1 | 18 dB | +9 dB | 300 ms |
| Music | -21 dB | 3:1 | 12 dB | +14 dB | 200 ms |
| Voice | -24 dB | 6:1 | 8 dB | +20 dB | 120 ms |
| Aggressive | -20 dB | ∞:1 | 2 dB | +20 dB | 50 ms |

## How It Works

- The envelope follower uses instant attack with hold (at least 5 ms, longer than the 0.5 ms lookahead) to prevent overshooting; with Auto Recovery the hold adapts to the material.
- Auto Recovery adds a slow detector next to the fast one (dual release). It charges toward the held peak level with a ~50 ms time constant, but only while the signal is within 6 dB of that level, and recovers 5× slower than the set time; the limiter follows whichever detector is higher. A spike of up to ~20 ms leaves it nearly uncharged (recovery at the set time); bursts of 50–300 ms charge it, and recovery grows with their length, regardless of frequency. Offline test (1 kHz bed −10 dBFS + 10–20 kHz bursts, peak 0 dBFS, threshold −6 dB, min recovery 50 ms): time to −3 dB is 22–27 ms for 0.05–20 ms bursts, 49 ms for 100 ms and 158 ms for 300 ms bursts (Auto Recovery off: 22–27 ms for all).
- Auto Recovery also protects bass: with it off, a fast recovery lets the gain move within a bass cycle and distorts it (THD on a 40 Hz tone held 6 dB down: 2.0 % at 50 ms, 6.9 % at 10 ms); with it on, THD stays ≤ 0.07 % at every setting from 10 to 500 ms (40–150 Hz). Test signals and measurements: `node tests/make-test-signals.js`.
- With Auto Recovery on, hold and recovery times are also modulated by spectral content: low frequencies and dense peaks extend hold; high-frequency transients allow faster recovery.
- The worklet posts stereo peak levels to the main thread at ~60fps for the popup meters.
- Worklet loading uses a two-strategy approach (direct extension URL, then blob URL fallback) to handle pages with strict CSP.
- Web Audio API contexts are intercepted and rerouted through the limiter chain. Media elements are captured once with `createMediaElementSource` and stay connected to a shared bus; turning the limiter on or off only re-routes the bus, so elements the page moves around the DOM keep playing.
- Parameter changes glide over ~8 ms (threshold and makeup gain in lockstep, so Normalize Output holds the ceiling while sliders move), and a final per-sample guard keeps the output at or below the ceiling.
- Chrome's autoplay policy can keep audio suspended until the page is clicked; the popup then shows "click the page once to start audio" and audio resumes on the first click or key press.
- Slider settings are persisted to `chrome.storage.local` and restored when the popup reopens.

## Supported Sites

Works on any page with `<audio>`/`<video>` elements or Web Audio API usage, including embedded players in iframes (the processor is injected into all frames).
DRM-protected streams can be processed where Chrome allows it: Spotify's encrypted player works; Netflix trailers work, full Netflix and Disney+ playback is untested.

## Privacy

- All processing is local — no audio is recorded or transmitted
- No data collection
- Slider settings are stored locally to restore your preferred parameters between sessions

## License

Free to use and modify.
