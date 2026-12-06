# End-to-end tests (Playwright + Chromium with the extension loaded)

Setup (once): `cd tests/e2e/pw && npm install` and a Playwright Chromium in
`%LOCALAPPDATA%\ms-playwright\chromium-1228` (`npx playwright install chromium`;
update the path in the scripts if the build number differs).

Run: serve the test pages, then run a script with the extension folder:

```
cd tests/e2e/site && python -m http.server 18765 --bind 127.0.0.1   # port 8765 is blocked on this PC
cd tests/e2e/pw && node test.js E:/Project/chrome_ext/limiter-store
```

| Script | Checks | Expected |
|---|---|---|
| test.js | main suite: media, Web Audio, iframes, late players, on/off | 28/29 (known flaky: "second player added while active") |
| presets.js | built-in presets, Normalize, output ≤ 0 dBFS | 6 PASS |
| detached.js | players outside the DOM (Spotify-style) | 5 PASS |
| webrtc.js | live-stream `<audio srcObject>` (uses stream.html) | meters ≈ −0.9 in / 0.0 out, page mute followed |
| meters.js | peaks seen by the popup (clicks.wav) | same "rises" as previous build |
| status.js / overflow.js / sliders.js / tick2.js | popup layout checks, screenshots to `tests/e2e/` | see output |
| cpu.js | CPU per Chrome process, popup open/closed/off | popup ≈ 16–18 % of a core in the test browser |
| sites.js | real sites (env `SITES` JSON), all presets, screenshots to `tests/e2e/sites/` | YouTube works; SoundCloud needs sign-in |

The popup is opened as a tab (`chrome-extension://<id>/popup.html`) with
`chrome.tabs.query` patched to target the tab opened just before it.

`site/webrtc.html` is a real RTCPeerConnection loopback, but the Playwright
build sends no audio packets, so WebRTC itself can only be checked in real Chrome.

`mic/rec.py NAME SECONDS` records the room through the webcam mic (device 22,
WASAPI 48 kHz) and counts dropouts; `mic/clicks.py a.wav b.wav` counts short
ticks above the voice band (12.5–16 kHz) — used to compare limiter on/off in
voice modes.
