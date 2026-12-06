// AudioWorkletProcessor — sample-accurate lookahead compressor/limiter
// Runs on the audio thread: ring buffer delay, envelope follower, gain reduction, metering.

// Where a 0 dBFS input lands on the static curve (dB, before makeup gain):
// the output ceiling. threshold x slope, unless a wide soft knee still reaches
// 0 dBFS (threshold > -knee/2), where the knee bends it lower. Must match
// ceilingDb() in popup.js, which Normalize Output uses for the makeup gain.
function ceilingDb(threshold, knee, slope) {
  if (knee > 0 && -threshold < knee / 2) {
    const x = knee / 2 - threshold;
    return -slope * x * x / (2 * knee);
  }
  return threshold * slope;
}

class LimiterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    // Parameters: current (smoothed) values + targets set by the main thread.
    this.saturationLevel = -6;
    this.kneeWidth = 0;
    this.outputGain = 6;
    this.lookaheadMs = 0.5;
    this.minRecovery = 20;
    // Auto Recovery: spectral/peak-density adaptation of hold and recovery.
    // Off = fixed 5 ms hold and recovery time exactly as set.
    this.autoRecovery = true;
    // Compression above the threshold: slope = 1 - 1/ratio (1 = limiting, ratio
    // infinite; 0 = ratio 1:1). The output is always capped at the level a
    // 0 dBFS input reaches (threshold * slope dB, before makeup gain), so loud
    // input can never exceed that ceiling - with ratio infinite this is the
    // threshold, i.e. the original limiter.
    this.slope = 1;

    this.targetSaturationLevel = this.saturationLevel;
    this.targetKneeWidth = this.kneeWidth;
    this.targetOutputGain = this.outputGain;
    this.targetMinRecovery = this.minRecovery;
    this.targetSlope = this.slope;
    // Ceiling (dB, before makeup) glides on its own toward targetSat * targetSlope
    // with the same coefficient as the output gain, so a normalized makeup gain
    // (= -ceiling) stays in exact lockstep even while threshold and ratio move.
    this.ceilDb = ceilingDb(this.saturationLevel, this.kneeWidth, this.slope);
    this.paramsReceived = false; // first params message snaps instead of ramping

    // One-pole smoothing of parameter changes, ~8 ms time constant, stepped
    // once per 128-sample block. Saturation and output gain are both smoothed
    // in dB with the same coefficient, so with Normalize Output (gain = -sat)
    // their sum - the output ceiling - stays constant while sliders move.
    const smoothTauSamples = 8 * 0.001 * sampleRate;
    this.blockAlpha = 1 - Math.exp(-128 / smoothTauSamples);

    // Ring buffer for lookahead delay (max 20ms at 48kHz = 960 samples)
    this.maxDelaySamples = Math.ceil(sampleRate * 0.020);
    this.ringL = new Float32Array(this.maxDelaySamples);
    this.ringR = new Float32Array(this.maxDelaySamples);
    this.writeIndex = 0;

    // Envelope state
    this.envelope = 0;
    this.holdTimer = 0;       // in samples
    this.peakRate = 0;
    // Auto Recovery, program-dependent part: a slow envelope that charges with
    // a ~50 ms time constant and recovers 5x slower than the set time. Short
    // spikes barely charge it (fast recovery); sustained loud passages charge
    // it fully (slow recovery, less pumping). The limiter follows the higher
    // of the two envelopes, so it can only add gain reduction.
    this.slowEnvelope = 0;
    this.slowAttack = 1 - Math.exp(-1 / (0.050 * sampleRate));

    // Spectral data from main thread (updated via MessagePort)
    this.centroid = 0;
    this.lowEnergy = 0;
    this.rms = 0;

    // Metering: peaks per reporting interval
    this.inPeakL = 0;
    this.inPeakR = 0;
    this.outPeakL = 0;
    this.outPeakR = 0;
    this.meterBlockCount = 0;

    this.alive = true;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'params') {
        if (msg.saturationLevel !== undefined) this.targetSaturationLevel = msg.saturationLevel;
        if (msg.kneeWidth !== undefined) this.targetKneeWidth = msg.kneeWidth;
        if (msg.outputGain !== undefined) this.targetOutputGain = msg.outputGain;
        if (msg.lookaheadMs !== undefined) this.lookaheadMs = msg.lookaheadMs;
        if (msg.minRecovery !== undefined) this.targetMinRecovery = msg.minRecovery;
        if (msg.autoRecovery !== undefined) this.autoRecovery = !!msg.autoRecovery;
        // ratio: 0 means infinite (limiting); values >= 1 are N:1.
        if (msg.ratio !== undefined) this.targetSlope = msg.ratio >= 1 ? 1 - 1 / msg.ratio : 1;
        if (!this.paramsReceived) {
          this.paramsReceived = true;
          this.saturationLevel = this.targetSaturationLevel;
          this.kneeWidth = this.targetKneeWidth;
          this.outputGain = this.targetOutputGain;
          this.minRecovery = this.targetMinRecovery;
          this.slope = this.targetSlope;
          this.ceilDb = ceilingDb(this.targetSaturationLevel, this.targetKneeWidth, this.targetSlope);
        }
      } else if (msg.type === 'spectral') {
        this.centroid = msg.centroid;
        this.lowEnergy = msg.lowEnergy;
        this.rms = msg.rms;
      } else if (msg.type === 'destroy') {
        this.alive = false;
      }
    };
  }

  process(inputs, outputs) {
    if (!this.alive) return false;

    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;

    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : output[0];
    const blockSize = inL.length; // 128

    const delaySamples = Math.min(
      Math.max(Math.round(this.lookaheadMs * 0.001 * sampleRate), 0),
      this.maxDelaySamples - 1
    );

    // Ramp parameters toward their targets (per block, ~8 ms).
    const satStartDb = this.saturationLevel;
    const gainStartDb = this.outputGain;
    const ceilStartDb = this.ceilDb;
    const a = this.blockAlpha;
    const ramp = (cur, target) => {
      const next = cur + (target - cur) * a;
      return Math.abs(target - next) < 1e-4 ? target : next;
    };
    this.saturationLevel = ramp(this.saturationLevel, this.targetSaturationLevel);
    this.outputGain = ramp(this.outputGain, this.targetOutputGain);
    this.kneeWidth = ramp(this.kneeWidth, this.targetKneeWidth);
    this.minRecovery = ramp(this.minRecovery, this.targetMinRecovery);
    this.slope = ramp(this.slope, this.targetSlope);
    this.ceilDb = ramp(this.ceilDb, ceilingDb(this.targetSaturationLevel, this.targetKneeWidth, this.targetSlope));

    const sat = this.saturationLevel;
    const knee = this.kneeWidth;
    const slope = this.slope;
    const ceilDb = this.ceilDb;

    // Linear-domain gain-computer constants (once per block; no per-sample dB
    // math). Knee edges are factors relative to the gliding saturation level.
    const halfKnee = knee / 2;
    const loFactor = Math.pow(10, -halfKnee / 20);
    const hiFactor = Math.pow(10, halfKnee / 20);
    const kk = knee > 0 ? Math.LOG2E * Math.LN10 / 20 / (2 * knee) : 0;

    // Within the block, threshold, ceiling and output gain glide geometrically
    // (i.e. linearly in dB) from the previous block's values: no gain steps,
    // and ceilLin * outLin stays exactly constant when they move in lockstep.
    let satLinCur = Math.pow(10, satStartDb / 20);
    let ceilLinCur = Math.pow(10, ceilStartDb / 20);
    let outLinCur = Math.pow(10, gainStartDb / 20);
    const satStep = Math.pow(10, (sat - satStartDb) / 20 / blockSize);
    const ceilStep = Math.pow(10, (ceilDb - ceilStartDb) / 20 / blockSize);
    const outStep = Math.pow(10, (this.outputGain - gainStartDb) / 20 / blockSize);

    // Decay coefficient. Auto Recovery stretches the set (minimum) recovery
    // time up to 5x for bass-heavy, dense material; otherwise it is used as is.
    const auto = this.autoRecovery;
    let recoveryMs = this.minRecovery;
    if (auto) {
      const freqFactor = Math.max(0.2, 1 - (this.centroid / 10000));
      const energyFactor = 1 + (this.lowEnergy * this.rms * 5);
      recoveryMs = this.minRecovery * energyFactor * freqFactor;
      recoveryMs = Math.min(Math.max(recoveryMs, this.minRecovery), this.minRecovery * 5);
    }
    const releaseSec = recoveryMs / 1000;
    const decay = Math.exp(-1 / (releaseSec * sampleRate));
    const slowDecay = Math.exp(-1 / (5 * this.minRecovery * 0.001 * sampleRate));
    const slowAttack = this.slowAttack;

    // Per-channel input peak tracking for metering
    let blockInPeakL = 0, blockInPeakR = 0;
    let blockOutPeakL = 0, blockOutPeakR = 0;

    for (let i = 0; i < blockSize; i++) {
      const sL = inL[i];
      const sR = inR[i];

      // Track input peaks
      const absL = Math.abs(sL);
      const absR = Math.abs(sR);
      if (absL > blockInPeakL) blockInPeakL = absL;
      if (absR > blockInPeakR) blockInPeakR = absR;

      const peak = Math.max(absL, absR);

      // --- Envelope follower ---
      const peakHit = (peak >= this.envelope * 0.9) ? 1 : 0;
      this.peakRate = this.peakRate * 0.9995 + peakHit * 0.0005;

      if (peak > this.envelope) {
        // Instant attack
        this.envelope = peak;
        // Hold: adaptive with Auto Recovery, else a fixed 5 ms
        let holdMs = 5;
        if (auto) {
          const densityFactor = 1 + this.peakRate * 4;
          const lowFreqFactor = 1 + this.lowEnergy * 3;
          const highFreqFactor = Math.max(0.3, 1 - this.centroid / 8000);
          holdMs = 5 * densityFactor * lowFreqFactor * highFreqFactor;
        }
        const minHoldMs = Math.max(holdMs, this.lookaheadMs);
        this.holdTimer = Math.min(Math.max(minHoldMs, 5), 200) * 0.001 * sampleRate;
      } else if (this.holdTimer > 0) {
        this.holdTimer--;
      } else {
        this.envelope = this.envelope * decay + peak * (1 - decay);
      }

      if (auto) {
        // Charges toward the peak-held fast envelope only while the signal is
        // actually there (within 6 dB of that level), so a short spike adds
        // almost nothing; otherwise decays 5x slower than the set recovery
        // time toward the fast envelope.
        const fast = this.envelope;
        if (peak >= 0.5 * fast && fast > this.slowEnvelope) {
          this.slowEnvelope += (fast - this.slowEnvelope) * slowAttack;
        } else if (fast < this.slowEnvelope) {
          this.slowEnvelope = this.slowEnvelope * slowDecay + fast * (1 - slowDecay);
        }
      } else {
        this.slowEnvelope = 0;
      }

      // --- Parameter glide ---
      satLinCur *= satStep;
      ceilLinCur *= ceilStep;
      outLinCur *= outStep;

      // --- Gain computation (linear domain; log10/pow only inside the knee) ---
      const env = this.slowEnvelope > this.envelope ? this.slowEnvelope : this.envelope;
      // Static curve (before makeup): 1 below the knee, soft-knee blend,
      // then (threshold/env)^slope above it, capped at the ceiling.
      let gain = 1;
      if (knee > 0 && env > satLinCur * loFactor && env < satLinCur * hiFactor) {
        const over = 20 * Math.log10(env / satLinCur) + halfKnee;
        gain = Math.pow(2, -over * over * kk * slope);
      } else if (env > satLinCur && (knee <= 0 || env >= satLinCur * hiFactor)) {
        gain = slope === 1 ? satLinCur / env
             : slope === 0 ? 1
             : Math.pow(satLinCur / env, slope);
      }
      if (env > ceilLinCur && gain * env > ceilLinCur) gain = ceilLinCur / env;
      gain *= outLinCur;

      // --- Ring buffer: write current, read delayed ---
      this.ringL[this.writeIndex] = sL;
      this.ringR[this.writeIndex] = sR;

      let readIndex = this.writeIndex - delaySamples;
      if (readIndex < 0) readIndex += this.maxDelaySamples;

      const delayedL = this.ringL[readIndex];
      const delayedR = this.ringR[readIndex];

      this.writeIndex++;
      if (this.writeIndex === this.maxDelaySamples) this.writeIndex = 0;

      // --- Ceiling guard ---
      // During release the envelope can decay below a sample that is still in
      // the lookahead window (it was never a new peak, so it set no hold).
      // Cap the gain so the output never exceeds the ceiling (+ makeup gain).
      const ceiling = outLinCur * ceilLinCur;
      const dPeak = Math.max(Math.abs(delayedL), Math.abs(delayedR));
      if (dPeak * gain > ceiling) gain = ceiling / dPeak;

      // --- Apply gain to delayed signal ---
      outL[i] = delayedL * gain;
      outR[i] = delayedR * gain;

      // Track output peaks
      const outAbsL = Math.abs(outL[i]);
      const outAbsR = Math.abs(outR[i]);
      if (outAbsL > blockOutPeakL) blockOutPeakL = outAbsL;
      if (outAbsR > blockOutPeakR) blockOutPeakR = outAbsR;
    }

    // Update metering peaks (keep max across blocks)
    if (blockInPeakL > this.inPeakL) this.inPeakL = blockInPeakL;
    if (blockInPeakR > this.inPeakR) this.inPeakR = blockInPeakR;
    if (blockOutPeakL > this.outPeakL) this.outPeakL = blockOutPeakL;
    if (blockOutPeakR > this.outPeakR) this.outPeakR = blockOutPeakR;

    // Post metering data every ~6 blocks (~16ms at 48kHz)
    this.meterBlockCount++;
    if (this.meterBlockCount >= 6) {
      const toDb = (v) => {
        const db = 20 * Math.log10(Math.max(v, 0.00001));
        return isFinite(db) ? db : -100;
      };
      this.port.postMessage({
        type: 'levels',
        inL: toDb(this.inPeakL),
        inR: toDb(this.inPeakR),
        outL: toDb(this.outPeakL),
        outR: toDb(this.outPeakR)
      });
      this.inPeakL = 0;
      this.inPeakR = 0;
      this.outPeakL = 0;
      this.outPeakR = 0;
      this.meterBlockCount = 0;
    }

    return true;
  }
}

registerProcessor('limiter-processor', LimiterProcessor);
