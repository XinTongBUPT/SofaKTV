/**
 * Real-time STFT Mid-Side Spectral Vocal Suppressor AudioWorkletProcessor.
 * Uses a complex-packed 2048-point FFT (L + i*R) per 512-sample hop with
 * cross-frequency mask smoothing, cosine band transitions, and a stereo-linked
 * smooth envelope limiter so vocals are suppressed cleanly without musical
 * noise, transient overshoot, or clipping pops ("爆破音").
 */
class SpectralVocalProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "enabled",
        defaultValue: 0,
        minValue: 0,
        maxValue: 1,
        automationRate: "k-rate",
      },
      {
        name: "strength",
        defaultValue: 1,
        minValue: 0,
        maxValue: 1,
        automationRate: "k-rate",
      },
      {
        name: "deep",
        defaultValue: 0,
        minValue: 0,
        maxValue: 1,
        automationRate: "k-rate",
      },
    ];
  }

  constructor() {
    super();
    this.N = 2048;
    this.HALF = this.N >> 1;
    this.HOP = 512;
    this.RING = 8192;
    this.MASK = this.RING - 1;

    this.inL = new Float32Array(this.RING);
    this.inR = new Float32Array(this.RING);
    this.outL = new Float32Array(this.RING);
    this.outR = new Float32Array(this.RING);

    this.fftRe = new Float32Array(this.N);
    this.fftIm = new Float32Array(this.N);
    this.rawMask = new Float32Array(this.HALF + 1);
    this.freqMask = new Float32Array(this.HALF + 1);
    this.prevMask = new Float32Array(this.HALF + 1);

    // sqrt(0.25 * (1 - cos)) applied on both analysis and synthesis sums to 1.0 at HOP = N/4
    this.win = new Float32Array(this.N);
    for (let i = 0; i < this.N; i++) {
      this.win[i] = Math.sqrt(0.25 * (1 - Math.cos((2 * Math.PI * i) / this.N)));
    }

    // Precompute bit-reversal table
    this.bitRev = new Uint16Array(this.N);
    let bits = 0;
    while (1 << bits < this.N) bits++;
    for (let i = 0; i < this.N; i++) {
      let x = i;
      let y = 0;
      for (let b = 0; b < bits; b++) {
        y = (y << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = y;
    }

    this.writePos = 0;
    this.outReadPos = 0;
    this.outWritePos = this.HOP;
    this.nextHopIn = this.HOP;
    this.wasEnabled = false;
    this.wasDeep = false;

    // Gentle, peak-safe adaptive loudness makeup + stereo-linked envelope limiter
    this.inRmsEnv = 0;
    this.outRmsEnv = 0;
    this.targetMakeupGain = 1.0;
    this.currentMakeupGain = 1.0;
    this.peakEnv = 0;
    this.fadeSamples = 0;
    this.fadeTotal = 512;

    this.port.onmessage = (ev) => {
      if (ev.data === "reset") {
        this.resetDynamics();
      }
    };
  }

  resetDynamics() {
    this.inRmsEnv = 0;
    this.outRmsEnv = 0;
    this.targetMakeupGain = 1.0;
    this.peakEnv = 0;
  }

  resetOutputKeepInput() {
    this.outL.fill(0);
    this.outR.fill(0);
    this.rawMask.fill(0);
    this.freqMask.fill(0);
    this.prevMask.fill(0);
    this.outWritePos = this.writePos;
    this.outReadPos = this.writePos + 3 * this.HOP;
    this.nextHopIn = this.writePos;
    this.resetDynamics();
    this.currentMakeupGain = 1.0;
    this.fadeSamples = 0;
  }

  fft(re, im, inverse) {
    const N = this.N;
    for (let i = 0; i < N; i++) {
      const j = this.bitRev[i];
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const halfLen = len >> 1;
      const ang = ((inverse ? 2 : -2) * Math.PI) / len;
      const wlenRe = Math.cos(ang);
      const wlenIm = Math.sin(ang);
      for (let i = 0; i < N; i += len) {
        let wRe = 1;
        let wIm = 0;
        for (let j = 0; j < halfLen; j++) {
          const uRe = re[i + j];
          const uIm = im[i + j];
          const vIdx = i + j + halfLen;
          const vRe = re[vIdx] * wRe - im[vIdx] * wIm;
          const vIm = re[vIdx] * wIm + im[vIdx] * wRe;
          re[i + j] = uRe + vRe;
          im[i + j] = uIm + vIm;
          re[vIdx] = uRe - vRe;
          im[vIdx] = uIm - vIm;
          const nextWRe = wRe * wlenRe - wIm * wlenIm;
          wIm = wRe * wlenIm + wIm * wlenRe;
          wRe = nextWRe;
        }
      }
    }
    if (inverse) {
      const invN = 1 / N;
      for (let i = 0; i < N; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }

  processFrame(inStart, strength, deep) {
    const N = this.N;
    const HALF = this.HALF;
    const re = this.fftRe;
    const im = this.fftIm;
    const rawMask = this.rawMask;
    const freqMask = this.freqMask;
    const prevMask = this.prevMask;

    for (let i = 0; i < N; i++) {
      const idx = (inStart + i) & this.MASK;
      const w = this.win[i];
      re[i] = this.inL[idx] * w;
      im[i] = this.inR[idx] * w;
    }

    this.fft(re, im, false);

    const hzPerBin = sampleRate / N;
    // Focus strictly on the vocal core band so sub-bass, kick punch (<180-220 Hz),
    // and hi-hats/cymbals/air (>5.5-6.2 kHz) remain completely untouched.
    const minVocalBin = Math.max(1, Math.floor((deep ? 180 : 220) / hzPerBin));
    const coreLowBin = Math.max(minVocalBin + 1, Math.floor((deep ? 280 : 320) / hzPerBin));
    const coreHighBin = Math.min(HALF - 2, Math.ceil((deep ? 4000 : 3500) / hzPerBin));
    const maxVocalBin = Math.min(HALF - 1, Math.ceil((deep ? 6200 : 5500) / hzPerBin));
    const ratioThresh = deep ? 0.44 : 0.50;
    const ratioSpan = 0.28;

    // Pass 1: compute center-dominance ratio per bin across vocal band
    rawMask.fill(0);
    for (let k = minVocalBin; k <= maxVocalBin; k++) {
      const m = N - k;
      const lRe = 0.5 * (re[k] + re[m]);
      const lIm = 0.5 * (im[k] - im[m]);
      const rRe = 0.5 * (im[k] + im[m]);
      const rIm = -0.5 * (re[k] - re[m]);

      const mRe = 0.5 * (lRe + rRe);
      const mIm = 0.5 * (lIm + rIm);
      const sRe = 0.5 * (lRe - rRe);
      const sIm = 0.5 * (lIm - rIm);

      const eM = mRe * mRe + mIm * mIm;
      const eS = sRe * sRe + sIm * sIm;
      const centerRatio = eM / (eM + eS + 1e-12);

      let maskVal = (centerRatio - ratioThresh) / ratioSpan;
      if (maskVal < 0) maskVal = 0;
      else if (maskVal > 1) maskVal = 1;
      rawMask[k] = maskVal;
    }

    // Pass 2: 5-bin frequency smoothing eliminates comb-like bin jitter & musical noise
    for (let k = minVocalBin; k <= maxVocalBin; k++) {
      const k2m = k - 2 >= minVocalBin ? rawMask[k - 2] : 0;
      const k1m = k - 1 >= minVocalBin ? rawMask[k - 1] : 0;
      const k1p = k + 1 <= maxVocalBin ? rawMask[k + 1] : 0;
      const k2p = k + 2 <= maxVocalBin ? rawMask[k + 2] : 0;
      freqMask[k] = 0.1 * k2m + 0.2 * k1m + 0.4 * rawMask[k] + 0.2 * k1p + 0.1 * k2p;
    }

    // Pass 3: apply smoothed temporal & band-tapered Mid/Side suppression
    for (let k = 1; k < HALF; k++) {
      const m = N - k;
      const lRe = 0.5 * (re[k] + re[m]);
      const lIm = 0.5 * (im[k] - im[m]);
      const rRe = 0.5 * (im[k] + im[m]);
      const rIm = -0.5 * (re[k] - re[m]);

      let outLRe = lRe;
      let outLIm = lIm;
      let outRRe = rRe;
      let outRIm = rIm;

      if (k >= minVocalBin && k <= maxVocalBin) {
        const target = freqMask[k];
        const prev = prevMask[k];
        const coeff = target > prev ? 0.38 : 0.26;
        const smooth = prev + coeff * (target - prev);
        prevMask[k] = smooth;

        // Raised-cosine transitions at both band edges (no sharp frequency cliff)
        let bandWeight = 1.0;
        if (k < coreLowBin) {
          const t = (k - minVocalBin) / Math.max(1, coreLowBin - minVocalBin);
          bandWeight = 0.5 - 0.5 * Math.cos(Math.PI * t);
        } else if (k > coreHighBin) {
          const t = (k - coreHighBin) / Math.max(1, maxVocalBin - coreHighBin);
          bandWeight = 0.5 + 0.5 * Math.cos(Math.PI * t);
        }

        const eff = smooth * strength * bandWeight;
        const midGain = deep
          ? Math.max(0.02, Math.pow(Math.max(0, 1 - eff * 0.96), 2.1))
          : Math.max(0.10, Math.pow(Math.max(0, 1 - eff * 0.88), 1.6));
        // Never boost Side > 1.0 and keep stereo instruments full; only gently tuck
        // center-adjacent stereo reverb in deep mode.
        const sideGain = deep
          ? 1.0 - 0.24 * eff
          : 1.0 - 0.06 * eff;

        const mRe = 0.5 * (lRe + rRe);
        const mIm = 0.5 * (lIm + rIm);
        const sRe = 0.5 * (lRe - rRe);
        const sIm = 0.5 * (lIm - rIm);

        outLRe = midGain * mRe + sideGain * sRe;
        outLIm = midGain * mIm + sideGain * sIm;
        outRRe = midGain * mRe - sideGain * sRe;
        outRIm = midGain * mIm - sideGain * sIm;
      } else {
        prevMask[k] *= 0.5;
      }

      // Pack L' + i*R' back into conjugate-symmetric spectrum
      re[k] = outLRe - outRIm;
      im[k] = outLIm + outRRe;
      re[m] = outLRe + outRIm;
      im[m] = -outLIm + outRRe;
    }

    this.fft(re, im, true);

    for (let i = 0; i < N; i++) {
      const idx = (this.outWritePos + i) & this.MASK;
      const w = this.win[i];
      this.outL[idx] += re[i] * w;
      this.outR[idx] += im[i] * w;
    }
    this.outWritePos += this.HOP;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outChL = output[0];
    const outChR = output[1] || output[0];
    const inChL = input && input[0];
    const inChR = (input && input[1]) || inChL;
    const n = outChL.length;

    const enabled = (parameters.enabled[0] ?? 0) >= 0.5;
    const strength = parameters.strength[0] ?? 1;
    const deep = (parameters.deep[0] ?? 0) >= 0.5;

    // Always record input into the ring buffer so enabling mid-song has full audio history
    for (let i = 0; i < n; i++) {
      const idx = this.writePos & this.MASK;
      this.inL[idx] = inChL ? inChL[i] : 0;
      this.inR[idx] = inChR ? inChR[i] : 0;
      this.writePos++;
    }

    if (!enabled) {
      this.wasEnabled = false;
      this.wasDeep = false;
      if (inChL) {
        for (let i = 0; i < n; i++) {
          outChL[i] = inChL[i];
          if (output[1]) outChR[i] = inChR[i];
        }
      } else {
        outChL.fill(0);
        if (output[1]) outChR.fill(0);
      }
      return true;
    }

    if (!this.wasEnabled) {
      this.resetOutputKeepInput();
      this.wasEnabled = true;
      this.wasDeep = deep;
      // Pre-warm the overlap-add pipeline with 3 recent hops so startup has zero silence gap
      const preBase = this.writePos;
      for (let h = 3; h >= 1; h--) {
        const hopEnd = preBase - h * this.HOP;
        this.processFrame(hopEnd - this.N, strength, deep);
      }
      // Clear the partial prefix before preBase + 3*HOP so outReadPos never skips unzeroed ring slots
      for (let i = 0; i < 3 * this.HOP; i++) {
        const idx = (preBase + i) & this.MASK;
        this.outL[idx] = 0;
        this.outR[idx] = 0;
      }
      // Align outReadPos at the 4-frame overlap boundary (preBase + 3*HOP);
      // the while loop below immediately processes hopEnd = preBase at preBase + 3*HOP.
      this.outReadPos = preBase + 3 * this.HOP;
      this.nextHopIn = preBase;
    } else if (this.wasDeep !== deep) {
      this.wasDeep = deep;
    }

    while (this.writePos >= this.nextHopIn) {
      this.processFrame(this.nextHopIn - this.N, strength, deep);
      this.nextHopIn += this.HOP;
    }

    let inQuantumSq = 0;
    let outQuantumSq = 0;

    for (let i = 0; i < n; i++) {
      const iL = inChL ? inChL[i] : 0;
      const iR = inChR ? inChR[i] : 0;
      inQuantumSq += 0.5 * (iL * iL + iR * iR);

      const idx = this.outReadPos & this.MASK;
      const rawL = this.outL[idx];
      const rawR = this.outR[idx];
      this.outL[idx] = 0;
      this.outR[idx] = 0;
      this.outReadPos++;

      outQuantumSq += 0.5 * (rawL * rawL + rawR * rawR);

      this.currentMakeupGain += 0.0005 * (this.targetMakeupGain - this.currentMakeupGain);
      let sL = rawL * this.currentMakeupGain;
      let sR = rawR * this.currentMakeupGain;

      // Stereo-linked smooth peak-envelope limiter (keeps waveforms clean without clipping bursts)
      const peak = Math.max(Math.abs(sL), Math.abs(sR));
      if (peak > this.peakEnv) {
        this.peakEnv += 0.45 * (peak - this.peakEnv);
      } else {
        this.peakEnv += 0.0005 * (peak - this.peakEnv);
      }
      if (this.peakEnv > 0.80) {
        const lim = 0.80 / this.peakEnv;
        sL *= lim;
        sR *= lim;
      }

      // Gentle safety ceiling only for extreme single-sample peaks (> 0.92)
      if (sL > 0.92) sL = 0.92 + 0.06 * Math.tanh((sL - 0.92) / 0.06);
      else if (sL < -0.92) sL = -0.92 - 0.06 * Math.tanh((-sL - 0.92) / 0.06);
      if (sR > 0.92) sR = 0.92 + 0.06 * Math.tanh((sR - 0.92) / 0.06);
      else if (sR < -0.92) sR = -0.92 - 0.06 * Math.tanh((-sR - 0.92) / 0.06);

      // Short crossfade from dry on initial enable to avoid any toggle click
      if (this.fadeSamples < this.fadeTotal) {
        const mix = this.fadeSamples / this.fadeTotal;
        sL = iL * (1 - mix) + sL * mix;
        sR = iR * (1 - mix) + sR * mix;
        this.fadeSamples++;
      }

      outChL[i] = sL;
      if (output[1]) outChR[i] = sR;
    }

    // Headroom-aware continuous loudness tracking: gently lifts very quiet
    // accompaniment (up to 1.35x) while automatically backing off to 1.0x on loud choruses.
    if (n > 0) {
      const inRms = Math.sqrt(inQuantumSq / n);
      const outRms = Math.sqrt(outQuantumSq / n);
      if (inRms > 0.015) {
        this.inRmsEnv += 0.008 * (inRms - this.inRmsEnv);
        this.outRmsEnv += 0.008 * (outRms - this.outRmsEnv);
        if (this.outRmsEnv > 0.005) {
          const desired = Math.min(1.35, Math.max(1.0, (0.85 * this.inRmsEnv) / this.outRmsEnv));
          // Back off boost whenever output is already loud or near limiter threshold
          const headroomCap =
            this.peakEnv > 0.65
              ? Math.max(1.0, 1.35 - ((this.peakEnv - 0.65) / 0.35) * 0.35)
              : 1.35;
          this.targetMakeupGain = Math.min(desired, headroomCap);
        }
      }
    }

    return true;
  }
}

registerProcessor("spectral-vocal-processor", SpectralVocalProcessor);
