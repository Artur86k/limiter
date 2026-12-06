# Handoff — Adaptive Audio Limiter (2026-12-06)

## Status
- **v1.2.0 submitted to Chrome Web Store review on 2026-12-06.** Package:
  `../limiter-store/limiter-store.zip` = code of commit `992d10f` (pushed to
  `origin/main`, github.com/Artur86k/limiter).
- On approval: tag `v1.2.0` on that commit and push the tag.
- On rejection: fix, bump to **1.2.1** (manifest), rebuild zip, resubmit.
- Store assets: `description_text.txt` (listing text), `store-assets/`
  (4 screenshots, order 1, 4, 2, 3; `compose.py` rebuilds them from captures in
  `deb/`, which is git-ignored), privacy policy URL
  https://github.com/Artur86k/limiter/blob/main/PRIVACY.md, permission texts in
  `../limiter-store/PUBLISHING.md`.

## Release workflow
1. Edit in this folder; copy changed runtime files to `../limiter-store/`.
2. Rebuild the zip (12 files: manifest, popup.html/js, bridge, interceptor,
   processor, limiter-worklet, 3 icons, PRIVACY.md, LICENSE) — see
   `../limiter-store/PUBLISHING.md`.
3. Run `tests/e2e` (see its README), update `TODO.md`, commit; push only when asked.

## What 1.2.0 contains (details in TODO.md and readme.md)
Ratio, presets (knees 18/12/8/2 dB), Auto Recovery, knee to 30 dB, exact
Normalize Output, Spotify/off-DOM players, live-stream (WebRTC) capture in its
own `latencyHint: 'playback'` 48 kHz context, 48 kHz own media context on
>96 kHz devices, closed page contexts skipped, meters without lost peaks, red
ticks 2 device px / 900 ms hold, knee region tinted on the plot, pixel-snapped
slider ticks, compact layout (popup 352 × 561), ~half the popup CPU.

## Verified by the user in real Chrome
YouTube, Spotify, Twitch, SoundCloud, Netflix trailers, ChatGPT voice mode
(after the stream fixes: "sounds good", dots steady). User's output device is
an ESS SABRE USB DAC at 384 kHz.

## Open items / ideas for 1.2.1
- claude.ai voice mode still has some clicks (page plays through a
  main-thread ScriptProcessorNode). Idea: interceptor creates page
  AudioContexts at 48 kHz on >96 kHz devices — changes page audio even when
  the limiter is off, so ask the user first. Setting Windows to 48 kHz did
  *not* remove them, so measure (tests/e2e/mic) before and after.
- Known flaky test: "second player added while active" in test.js.
- Full Netflix (DRM) playback untested; Disney+ untested.

## Working notes
- Claude in Chrome can't open the extension popup (no toolbar access);
  desktop computer use isn't available from this CLI session. Real-site popup
  checks: use `tests/e2e/pw/sites.js` (Playwright) or ask the user for
  screenshots (saved to `deb/`).
- Playwright Chromium lacks H.264/AAC (Twitch won't play) and its WebRTC sends
  no audio packets; `--force-device-scale-factor` is needed for real-DPI tests.
- Don't commit or push without being asked; treat the user's email as private.
