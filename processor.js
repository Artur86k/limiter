// Audio processor - injected into web pages (MAIN world)
// Handles both <audio>/<video> elements and Web Audio API contexts.
// Uses AudioWorkletNode for sample-accurate limiting.

(function() {
  if (window.__audioLimiterProcessor) return;

  const interceptor = window.__audioLimiterInterceptor;
  const origConnect = interceptor ? interceptor.origConnect : AudioNode.prototype.connect;
  const workletUrl = document.documentElement.dataset.audioLimiterWorkletUrl;

  let isActive = false;
  let wantActive = false; // cleared by deactivate(); lets in-flight async work bail out

  // Build id of the extension code this copy came from (set by the popup just
  // before injection). A tab that keeps an older copy after the extension was
  // updated or reloaded is detected by the popup through this value.
  const BUILD = window.__audioLimiterBuild || 'unknown';

  // Exposed so the popup can ask (via executeScript) which frames are active.
  window.__audioLimiterProcessor = {
    get active() { return isActive; },
    build: BUILD
  };

  console.log('Adaptive Audio Limiter injected');

  // Lookahead is fixed internally (no UI control): a constant delay keeps the
  // ring buffer stable and avoids clicks when parameters change mid-stream.
  const LOOKAHEAD_MS = 0.5;

  let params = {
    saturationLevel: -8,
    kneeWidth: 6,
    outputGain: 8,
    minRecovery: 150,
    autoRecovery: true,
    ratio: 0 // 0 = infinite (limiting); otherwise N:1
  };

  let lastError = null;

  // Connect using the original (unpatched) connect to avoid interceptor tracking
  function safeConnect(source, target, output, input) {
    if (output !== undefined && input !== undefined) {
      return origConnect.call(source, target, output, input);
    } else if (output !== undefined) {
      return origConnect.call(source, target, output);
    }
    return origConnect.call(source, target);
  }

  // Track which contexts have already loaded the worklet module
  const workletLoadedContexts = new WeakSet();

  // Try multiple strategies to load the worklet module (CSP varies by page)
  async function loadWorkletModule(ctx) {
    if (workletLoadedContexts.has(ctx)) return;

    // Strategy 1: direct extension URL
    try {
      await ctx.audioWorklet.addModule(workletUrl);
      workletLoadedContexts.add(ctx);
      return;
    } catch (e) { /* blocked by CSP, try fallback */ }

    // Strategy 2: blob URL from fetched source (bypasses strict CSP)
    const resp = await fetch(workletUrl);
    const code = await resp.text();
    const blob = new Blob([code], { type: 'text/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    workletLoadedContexts.add(ctx);
  }

  const LEVEL_KEYS = ['inL', 'inR', 'outL', 'outR'];
  const SPECTRAL_INTERVAL_MS = 33;
  const LEVELS_ACCUMULATE_MS = 500; // popup polls every ~33 ms
  let lastLevelsRead = 0;

  // Create a limiter processing chain in the given AudioContext:
  // inputAnalyser -> limiterNode -> destination
  async function createLimiterChain(ctx) {
    await loadWorkletModule(ctx);

    const inputAnalyser = ctx.createAnalyser();
    inputAnalyser.fftSize = 2048;
    inputAnalyser.smoothingTimeConstant = 0.3;

    const limiterNode = new AudioWorkletNode(ctx, 'limiter-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      // Down-mix anything wider than stereo (e.g. 5.1) properly instead of
      // dropping the extra channels (the centre channel carries dialogue).
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers'
    });

    // Send current params to worklet
    limiterNode.port.postMessage({
      type: 'params',
      saturationLevel: params.saturationLevel,
      kneeWidth: params.kneeWidth,
      outputGain: params.outputGain,
      lookaheadMs: LOOKAHEAD_MS,
      minRecovery: params.minRecovery,
      autoRecovery: params.autoRecovery,
      ratio: params.ratio
    });

    // Level data from worklet reports (~16 ms each). While the popup polls,
    // keep the maximum since its last getLevels so no report (and no peak)
    // is lost between polls; when nobody has polled for a while, just keep
    // the latest report so an old peak is not shown when the popup opens.
    // A poll that finds no new report repeats the last values (`fresh`):
    // reports can arrive in bursts (large-buffer stream context), and
    // reading "silence" in a gap made the plot dots flicker.
    const levelData = {
      inL: -100, inR: -100,
      outL: -100, outR: -100,
      fresh: false
    };

    limiterNode.port.onmessage = (e) => {
      if (e.data.type === 'levels') {
        const accumulate = levelData.fresh &&
          performance.now() - lastLevelsRead < LEVELS_ACCUMULATE_MS;
        levelData.fresh = true;
        for (const k of LEVEL_KEYS) {
          levelData[k] = accumulate ? Math.max(levelData[k], e.data[k]) : e.data[k];
        }
      }
    };

    safeConnect(inputAnalyser, limiterNode);
    safeConnect(limiterNode, ctx.destination);

    return {
      ctx,
      inputAnalyser,
      limiterNode,
      levelData,
      destroyed: false,
      loopRunning: false
    };
  }

  function destroyChain(chain) {
    chain.destroyed = true;
    chain.limiterNode.port.postMessage({ type: 'destroy' });
    try { chain.inputAnalyser.disconnect(); } catch (e) {}
    try { chain.limiterNode.disconnect(); } catch (e) {}
  }

  // --- Media elements (<audio>/<video>) ---
  //
  // Every captured element feeds one shared bus in our own AudioContext:
  //
  //   element -> MediaElementSource -> mediaBus -> (limiter chain | destination)
  //
  // Sources stay connected to the bus for the element's lifetime; activation
  // only re-routes the bus. So an element that the page moves around the DOM
  // (removed and re-inserted) keeps playing, and createMediaElementSource is
  // never needed twice (it throws on a second call). One limiter for the whole
  // mix also keeps the output ceiling when several players sound at once.

  let audioContext = null;   // our own context for media elements
  let mediaBus = null;       // GainNode summing all captured elements
  let mediaChain = null;     // limiter chain the bus feeds while active
  let mediaChainPending = null;
  const capturedElements = new WeakSet();
  let capturedCount = 0;

  function ensureMediaContext() {
    if (audioContext) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioContext = new Ctx();
    // A context runs at the output device's rate. Hi-res DACs can run at
    // 192 or 384 kHz: 4–8x the work for the limiter and for resampling
    // 48 kHz sources (live WebRTC voice broke up intermittently). Media is
    // at most 48 kHz anyway, so run at 48 kHz and let Chrome resample the
    // output to the device.
    if (audioContext.sampleRate > 96000) {
      audioContext.close().catch(() => {});
      audioContext = new Ctx({ sampleRate: 48000 });
    }
    mediaBus = audioContext.createGain();
    safeConnect(mediaBus, audioContext.destination);

    // Chrome's autoplay policy keeps a context suspended until the user
    // interacts with the page. Resume on the first interaction.
    const resumeOnGesture = () => {
      if (audioContext.state !== 'running') audioContext.resume().catch(() => {});
    };
    window.addEventListener('pointerdown', resumeOnGesture, true);
    window.addEventListener('keydown', resumeOnGesture, true);
  }

  // --- Live streams (WebRTC voice/video calls, e.g. ChatGPT voice mode) ---
  //
  // An element playing a MediaStream (srcObject) is not decoded by the media
  // pipeline, so createMediaElementSource on it yields silence while the
  // element keeps playing on its own. Such streams are tapped with
  // createMediaStreamSource instead, and only while the limiter is on: the
  // element itself is muted so the voice is not heard twice. The page keeps
  // seeing (and setting) its own `muted` value through a per-element
  // property; that value and the element's volume drive the tap's gain, so
  // the page's mute button and volume keep working. Everything is undone on
  // deactivate.

  const mutedProp = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
  const streamTaps = new Map(); // element -> { stream, source, gain, onVolume }

  // Streams get their own context with a larger output buffer. A live stream
  // is handed over from Chrome's call playback on another schedule, and the
  // default ("interactive") buffer ran dry now and then: intermittent clicks.
  // The extra latency (tens of ms) is harmless for a voice; ordinary media
  // keep the low-latency context, where it would shift sound against picture.
  // 48 kHz matches WebRTC audio, so the tap needs no resampling.
  let streamCtx = null;
  let streamBus = null;      // sums the taps; feeds streamChain once ready
  let streamChain = null;
  let streamChainPending = null;

  function ensureStreamContext() {
    if (streamCtx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    streamCtx = new Ctx({ latencyHint: 'playback', sampleRate: 48000 });
    streamBus = streamCtx.createGain();
  }

  function routeStreamsThroughLimiter() {
    if (!streamCtx || streamChain) return Promise.resolve();
    if (streamChainPending) return streamChainPending;
    streamChainPending = createLimiterChain(streamCtx).then((chain) => {
      streamChainPending = null;
      if (!wantActive) { destroyChain(chain); return; } // deactivated meanwhile
      streamChain = chain;
      safeConnect(streamBus, chain.inputAnalyser);
      if (isActive) startProcessingLoop(chain);
    }, (err) => {
      streamChainPending = null;
      throw err;
    });
    return streamChainPending;
  }

  // Undo all taps and drop the stream context (it exists only while active).
  function closeStreamContext() {
    untapAllStreams();
    if (streamChain) { destroyChain(streamChain); streamChain = null; }
    if (streamCtx) {
      const ctx = streamCtx;
      streamCtx = null;
      streamBus = null;
      ctx.close().catch(() => {});
    }
  }

  function hasAudioStream(el) {
    const s = el.srcObject;
    return typeof MediaStream !== 'undefined' && s instanceof MediaStream &&
      s.getAudioTracks().length > 0;
  }

  function tapStream(el) {
    const old = streamTaps.get(el);
    if (old && old.stream === el.srcObject) return true;
    if (old) untapStream(el);
    try {
      ensureStreamContext();
      const stream = el.srcObject;
      const source = streamCtx.createMediaStreamSource(stream);
      const gain = streamCtx.createGain();
      let pageMuted = mutedProp.get.call(el);
      const level = () => { gain.gain.value = pageMuted ? 0 : el.volume; };
      Object.defineProperty(el, 'muted', {
        configurable: true,
        get: () => pageMuted,
        set: (v) => {
          v = !!v;
          if (v === pageMuted) return;
          pageMuted = v; level();
          el.dispatchEvent(new Event('volumechange'));
        },
      });
      mutedProp.set.call(el, true);  // the real element goes quiet
      el.addEventListener('volumechange', level);
      level();
      source.connect(gain);
      safeConnect(gain, streamBus);
      streamTaps.set(el, { stream, source, gain, onVolume: level, pageMuted: () => pageMuted });
      return true;
    } catch (err) {
      lastError = err.message;
      return false;
    }
  }

  function untapStream(el) {
    const tap = streamTaps.get(el);
    if (!tap) return;
    streamTaps.delete(el);
    const wasMuted = tap.pageMuted();
    el.removeEventListener('volumechange', tap.onVolume);
    delete el.muted;                       // back to the native property
    mutedProp.set.call(el, wasMuted);
    try { tap.source.disconnect(); } catch (e) {}
    try { tap.gain.disconnect(); } catch (e) {}
  }

  function untapAllStreams() {
    for (const el of [...streamTaps.keys()]) untapStream(el);
  }

  // Returns true if the element is (now) captured.
  function captureMediaElement(el) {
    if (hasAudioStream(el)) return wantActive ? tapStream(el) : false;
    if (capturedElements.has(el)) return true;
    try {
      ensureMediaContext();
      const source = audioContext.createMediaElementSource(el);
      safeConnect(source, mediaBus);
      capturedElements.add(el);
      capturedCount++;
      return true;
    } catch (err) {
      // e.g. the page already routes this element through its own context
      // (then the Web Audio path handles it) or it is otherwise unavailable.
      lastError = err.message;
      return false;
    }
  }

  // Route the media bus through a limiter chain (idempotent, race-safe).
  function routeMediaThroughLimiter() {
    if (!audioContext || mediaChain) return Promise.resolve();
    if (mediaChainPending) return mediaChainPending;

    mediaChainPending = createLimiterChain(audioContext).then((chain) => {
      mediaChainPending = null;
      if (!wantActive) { destroyChain(chain); return; } // deactivated meanwhile
      mediaChain = chain;
      try { mediaBus.disconnect(); } catch (e) {}
      safeConnect(mediaBus, chain.inputAnalyser);
      if (isActive) startProcessingLoop(chain);
    }, (err) => {
      mediaChainPending = null;
      throw err;
    });
    return mediaChainPending;
  }

  function routeMediaDirect() {
    if (!mediaChain) return;
    try { mediaBus.disconnect(); } catch (e) {}
    safeConnect(mediaBus, audioContext.destination);
    destroyChain(mediaChain);
    mediaChain = null;
  }

  // Resume our context; never wait long (without a user gesture on the page
  // the resume() promise may not settle until the user interacts).
  async function resumeContext(ctx) {
    if (!ctx) return true;
    if (ctx.state !== 'running') {
      try {
        await Promise.race([
          ctx.resume(),
          new Promise((r) => setTimeout(r, 300))
        ]);
      } catch (e) {}
    }
    return ctx.state === 'running';
  }
  const resumeMediaContext = () => resumeContext(audioContext);
  const resumeStreamContext = () => resumeContext(streamCtx);

  function isSuspended() {
    return !!((audioContext && mediaChain && audioContext.state !== 'running') ||
      (streamCtx && streamChain && streamCtx.state !== 'running'));
  }

  // --- Web Audio context processing (for pages using Web Audio API) ---

  let processedContexts = new Map(); // AudioContext -> chain data

  async function processWebAudioContext(ctx) {
    if (processedContexts.has(ctx)) return false;
    if (ctx === audioContext || ctx === streamCtx) return false; // our own
    if (ctx.state === 'closed') return false; // the page is done with it

    const connections = interceptor.connections.get(ctx);
    if (!connections || connections.length === 0) return false;

    try {
      const data = await createLimiterChain(ctx);
      if (!wantActive) { destroyChain(data); return false; }
      data.originalConnections = [];

      // Reroute all nodes from destination to our inputAnalyser
      for (const conn of [...connections]) {
        try { conn.node.disconnect(ctx.destination); } catch(e) {}
        safeConnect(conn.node, data.inputAnalyser, conn.output, conn.input);
        data.originalConnections.push(conn);
      }

      processedContexts.set(ctx, data);
      return true;
    } catch (err) {
      console.error('Error processing Web Audio context:', err);
      lastError = err.message;
      return false;
    }
  }

  async function processAllWebAudio() {
    if (!interceptor) return 0;
    // Forget contexts the page has closed (voice assistants open and close
    // one per session); they can't be processed and would only pile up.
    for (let i = interceptor.contexts.length - 1; i >= 0; i--) {
      const ctx = interceptor.contexts[i];
      if (ctx.state === 'closed') {
        interceptor.contexts.splice(i, 1);
        interceptor.connections.delete(ctx);
      }
    }
    let count = 0;
    for (const ctx of [...interceptor.contexts]) {
      if (await processWebAudioContext(ctx)) count++;
    }
    return count;
  }

  function restoreWebAudioContext(ctx) {
    const data = processedContexts.get(ctx);
    if (!data) return;

    // Reconnect original nodes to destination
    for (const conn of data.originalConnections) {
      try { conn.node.disconnect(data.inputAnalyser); } catch(e) {}
      try { safeConnect(conn.node, ctx.destination, conn.output, conn.input); } catch(e) {}
    }

    destroyChain(data);
    processedContexts.delete(ctx);
  }

  function allChains() {
    const chains = [...processedContexts.values()];
    if (mediaChain) chains.push(mediaChain);
    if (streamChain) chains.push(streamChain);
    return chains;
  }

  // --- Spectral analysis loop (main thread, 30 Hz timer) ---
  // Only does FFT analysis and sends spectral data to the worklet.

  function startProcessingLoop(processorData) {
    if (processorData.loopRunning) return; // guard against double-start
    processorData.loopRunning = true;
    const { inputAnalyser, limiterNode } = processorData;

    const bufferLength = inputAnalyser.frequencyBinCount;
    const timeData = new Float32Array(bufferLength);
    const freqData = new Uint8Array(bufferLength);

    // A timer, not requestAnimationFrame: an rAF loop makes the page render
    // a frame every display refresh (60-144/s) even though nothing changes,
    // and it stops in background tabs. Timers in a tab that plays audio are
    // not throttled. Only Auto Recovery uses the data: nothing runs while it
    // is off.
    const timer = setInterval(process, SPECTRAL_INTERVAL_MS);
    function process() {
      if (!isActive || processorData.destroyed) {
        clearInterval(timer);
        processorData.loopRunning = false;
        return;
      }
      if (!params.autoRecovery) return;

      try {
        inputAnalyser.getFloatTimeDomainData(timeData);
        inputAnalyser.getByteFrequencyData(freqData);

        // RMS
        let sumSquares = 0;
        for (let i = 0; i < bufferLength; i++) {
          sumSquares += timeData[i] * timeData[i];
        }
        const rms = Math.sqrt(sumSquares / bufferLength);

        // Spectral centroid
        let weightedSum = 0;
        let totalMag = 0;
        for (let i = 0; i < freqData.length; i++) {
          const mag = freqData[i] / 255;
          const freq = (i * processorData.ctx.sampleRate) / (2 * freqData.length);
          weightedSum += freq * mag;
          totalMag += mag;
        }
        const centroid = totalMag > 0 ? weightedSum / totalMag : 0;

        // Low frequency energy (0-200 Hz)
        let lowEnergy = 0;
        const lowBins = Math.floor((200 * freqData.length) / (processorData.ctx.sampleRate / 2));
        for (let i = 0; i < Math.min(lowBins, freqData.length); i++) {
          lowEnergy += freqData[i] / 255;
        }
        lowEnergy /= Math.max(lowBins, 1);

        // Send spectral data to worklet
        limiterNode.port.postMessage({
          type: 'spectral',
          centroid,
          lowEnergy,
          rms
        });
      } catch (err) {
        console.error('Spectral analysis error:', err);
      }
    }
  }

  // --- Activate / deactivate ---

  function sourceCount() {
    return (mediaChain ? capturedCount : 0) + (streamChain ? streamTaps.size : 0) +
      processedContexts.size;
  }

  // Media elements in the DOM, plus those that played outside it (registered
  // by interceptor.js; absent if the page loaded before an extension update).
  function knownMediaElements() {
    const els = [...document.querySelectorAll('audio, video')];
    const refs = interceptor && interceptor.mediaElements;
    if (refs) {
      for (const ref of refs) {
        const el = ref.deref();
        if (el) els.push(el); else refs.delete(ref);
      }
    }
    return els;
  }

  // Capture a newly found element while active and route it through the chain.
  function captureWhileActive(el) {
    if (!isActive) return;
    if (!hasAudioStream(el) && capturedElements.has(el)) return;
    if (hasAudioStream(el) && streamTaps.get(el)?.stream === el.srcObject) return;
    if (!captureMediaElement(el)) return;
    const route = hasAudioStream(el)
      ? routeStreamsThroughLimiter().then(resumeStreamContext)
      : routeMediaThroughLimiter().then(resumeMediaContext);
    route.catch((err) => { lastError = err.message; });
  }

  async function activate() {
    if (isActive) {
      return { success: true, suspended: isSuspended(), message: `Processing ${sourceCount()} audio source(s)` };
    }
    wantActive = true;
    lastError = null;

    knownMediaElements().forEach(captureMediaElement);
    await processAllWebAudio();
    if (capturedCount > 0) await routeMediaThroughLimiter();
    if (streamTaps.size > 0) await routeStreamsThroughLimiter();
    await resumeMediaContext();
    await resumeStreamContext();

    if (!wantActive) return { success: false, error: 'Stopped' };

    const totalCount = sourceCount();
    if (totalCount === 0) {
      wantActive = false;
      closeStreamContext();
      routeMediaDirect();
      return { success: false, error: lastError || 'No audio or video found. Start playback and try again.' };
    }

    isActive = true;

    // Start spectral loops
    allChains().forEach((data) => startProcessingLoop(data));

    // Hook interceptor so new connections while active get routed through our chain
    if (interceptor) {
      interceptor.onMediaPlay = captureWhileActive;
      interceptor.onNewDestinationConnection = (node, ctx, output, input) => {
        const data = processedContexts.get(ctx);
        if (data) {
          safeConnect(node, data.inputAnalyser, output, input);
          data.originalConnections.push({ node, output, input });
        } else {
          safeConnect(node, ctx.destination, output, input);
        }
      };
    }

    return {
      success: true,
      suspended: isSuspended(),
      message: `Processing ${totalCount} audio source(s)`
    };
  }

  function deactivate() {
    isActive = false;
    wantActive = false;

    // Unhook interceptor
    if (interceptor) {
      interceptor.onNewDestinationConnection = null;
      interceptor.onMediaPlay = null;
    }

    // Live streams: unmute the elements, drop the taps and their context
    closeStreamContext();

    // Media elements: bus straight to destination (sources stay attached)
    routeMediaDirect();

    // Restore Web Audio contexts
    for (const [ctx] of [...processedContexts]) {
      restoreWebAudioContext(ctx);
    }

    return { success: true };
  }

  // --- Parameters ---

  const PARAM_NAMES = ['saturationLevel', 'kneeWidth', 'outputGain', 'minRecovery', 'ratio'];

  function updateParams(newParams) {
    const paramMsg = { type: 'params' };
    let any = false;
    for (const name of PARAM_NAMES) {
      const v = newParams[name];
      if (typeof v === 'number' && isFinite(v)) {
        params[name] = v;
        paramMsg[name] = v;
        any = true;
      }
    }
    if (typeof newParams.autoRecovery === 'boolean') {
      params.autoRecovery = newParams.autoRecovery;
      paramMsg.autoRecovery = newParams.autoRecovery;
      any = true;
    }
    // One message per worklet so linked changes (saturation + normalized
    // output gain) land in the same audio block.
    if (any) {
      for (const data of allChains()) data.limiterNode.port.postMessage(paramMsg);
    }
  }

  // --- Message handling via postMessage (from bridge.js) ---

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.data?.type !== 'audioLimiter_toPage') return;

    const { id, payload: message } = event.data;
    if (!message) return;

    const respond = (response) => {
      window.postMessage({
        type: 'audioLimiter_fromPage',
        id: id,
        payload: response
      }, '*');
    };

    if (message.action === 'start') {
      if (message.params) updateParams(message.params);
      activate().then(respond).catch(err => {
        console.error('[Limiter] activate error:', err);
        respond({ success: false, error: err.message });
      });
      return;
    }

    if (message.action === 'stop') {
      respond(deactivate());
      return;
    }

    if (message.action === 'updateParams') {
      updateParams(message.params || {});
      respond({ success: true });
      return;
    }

    if (message.action === 'updateParam') {
      if (message.param) updateParams({ [message.param]: message.value });
      respond({ success: true });
      return;
    }

    if (message.action === 'getLevels') {
      // Max across chains of the peaks since the previous poll (or the last
      // values, if a chain has reported nothing new since then).
      const out = { inL: -100, inR: -100, outL: -100, outR: -100 };
      for (const data of allChains()) {
        for (const k of LEVEL_KEYS) {
          if (data.levelData[k] > out[k]) out[k] = data.levelData[k];
        }
        data.levelData.fresh = false; // next report starts a new peak
      }
      lastLevelsRead = performance.now();
      respond({ ...out, suspended: isSuspended() });
      return;
    }

    if (message.action === 'status') {
      respond({
        active: isActive,
        suspended: isSuspended(),
        elementCount: sourceCount()
      });
      return;
    }

    respond(undefined);
  });

  // Capture media elements added while active. Removed elements need no
  // handling: their sources stay on the bus (a re-inserted element keeps
  // working, and a detached one that plays on is still limited). Elements
  // that never enter the DOM are caught by the play() hook (captureWhileActive).
  function forEachMediaNode(node, fn) {
    if (node.tagName === 'AUDIO' || node.tagName === 'VIDEO') fn(node);
    if (node.querySelectorAll) node.querySelectorAll('audio, video').forEach(fn);
  }
  const observer = new MutationObserver((mutations) => {
    if (!isActive) return;
    let captured = false;
    for (const m of mutations) {
      m.addedNodes.forEach((node) => forEachMediaNode(node, (el) => {
        if (captureMediaElement(el)) captured = true;
      }));
    }
    if (captured) {
      routeMediaThroughLimiter()
        .then(resumeMediaContext)
        .catch((err) => { lastError = err.message; });
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  console.log('Audio limiter ready');
})();

// Completion value seen by chrome.scripting.executeScript: the build id of the
// copy running in this frame ('stale' for copies too old to have one). Frames
// that block scripts (sandboxed iframes) report no result and are skipped.
(window.__audioLimiterProcessor && window.__audioLimiterProcessor.build) || 'stale';
