// Content script (ISOLATED world) — bridges chrome.runtime messages to page world.
// Loaded by the manifest on every page, and injected again by the popup for
// tabs opened before the extension was installed/updated; the guard keeps a
// single live instance per frame. A copy orphaned by an extension update has
// lost its runtime connection (chrome.runtime.id is gone), so it is replaced.

if (!(globalThis.__audioLimiterBridgeAlive && globalThis.__audioLimiterBridgeAlive())) {
  globalThis.__audioLimiterBridgeAlive = () => {
    try { return !!chrome.runtime.id; } catch (e) { return false; }
  };

  // Expose worklet URL to MAIN world via DOM attribute (CSP-safe, no inline script needed)
  document.documentElement.dataset.audioLimiterWorkletUrl = chrome.runtime.getURL('limiter-worklet.js');

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const id = Math.random().toString(36).slice(2) + Date.now();

    let settled = false;
    function onResponse(event) {
      if (event.source !== window) return;
      if (event.data?.type === 'audioLimiter_fromPage' && event.data.id === id) {
        window.removeEventListener('message', onResponse);
        settled = true;
        sendResponse(event.data.payload);
      }
    }
    window.addEventListener('message', onResponse);

    window.postMessage({ type: 'audioLimiter_toPage', id, payload: message }, '*');

    // Action-dependent timeout. 'start' loads the AudioWorklet module and builds
    // processing chains, which can take seconds on large pages; a short timeout
    // would false-fail it and drop the late real response. Other actions are fast.
    const timeoutMs = message.action === 'start' ? 15000 : 2000;
    setTimeout(() => {
      if (!settled) {
        window.removeEventListener('message', onResponse);
        sendResponse({ error: 'no processor' });
      }
    }, timeoutMs);

    return true; // async sendResponse
  });
}
