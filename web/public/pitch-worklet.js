/**
 * Stereo-linked WSOLA (Waveform Similarity Overlap-Add) real-time pitch
 * shifter AudioWorkletProcessor. Shifts pitch by `semitones` (-6..+6)
 * without changing playback tempo or drifting out of A/V sync.
 */
class WsolaPitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "semitones",
        defaultValue: 0,
        minValue: -12,
        maxValue: 12,
        automationRate: "k-rate",
      },
    ];
  }

  constructor() {
    super();
    this.RING = 8192;
    this.MASK = this.RING - 1;
    this.L = 1024;
    this.HS = 512;
    this.SEARCH = 96;
    this.LOOKBACK = 1600;

    this.inL = new Float32Array(this.RING);
    this.inR = new Float32Array(this.RING);
    this.outL = new Float32Array(this.RING);
    this.outR = new Float32Array(this.RING);
    this.prevTailMono = new Float32Array(this.HS);

    this.hann = new Float32Array(this.L);
    for (let i = 0; i < this.L; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.L));
    }

    this.writePos = 0;
    this.outReadPos = 0;
    this.outWritePos = 2048;
    this.nextHopIn = 2048;
    this.hadActivePitch = false;
  }

  resetBuffers() {
    this.inL.fill(0);
    this.inR.fill(0);
    this.outL.fill(0);
    this.outR.fill(0);
    this.prevTailMono.fill(0);
    this.writePos = 0;
    this.outReadPos = 0;
    this.outWritePos = 2048;
    this.nextHopIn = 2048;
  }

  sampleLin(buf, pos) {
    const idx0 = Math.floor(pos) & this.MASK;
    const idx1 = (idx0 + 1) & this.MASK;
    const frac = pos - Math.floor(pos);
    return buf[idx0] * (1 - frac) + buf[idx1] * frac;
  }

  synthesizeGrain(grainBase, alpha) {
    // Find waveform-aligned offset in [-SEARCH..+SEARCH] (step 4) against prevTailMono
    let bestDelta = 0;
    let bestScore = -1e30;
    for (let d = -this.SEARCH; d <= this.SEARCH; d += 4) {
      let dot = 0;
      let normCand = 1e-9;
      const start = grainBase + d;
      for (let i = 0; i < this.HS; i += 8) {
        const p = start + i * alpha;
        const m = 0.5 * (this.sampleLin(this.inL, p) + this.sampleLin(this.inR, p));
        const ref = this.prevTailMono[i];
        dot += ref * m;
        normCand += m * m;
      }
      const score = dot / Math.sqrt(normCand);
      if (score > bestScore) {
        bestScore = score;
        bestDelta = d;
      }
    }

    const start = grainBase + bestDelta;
    for (let i = 0; i < this.L; i++) {
      const p = start + i * alpha;
      const sL = this.sampleLin(this.inL, p);
      const sR = this.sampleLin(this.inR, p);
      const w = this.hann[i];
      const outIdx = (this.outWritePos + i) & this.MASK;
      this.outL[outIdx] += sL * w;
      this.outR[outIdx] += sR * w;
      if (i >= this.HS) {
        this.prevTailMono[i - this.HS] = 0.5 * (sL + sR);
      }
    }
    this.outWritePos += this.HS;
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

    const semitones = parameters.semitones[0] ?? 0;
    if (Math.abs(semitones) < 0.01) {
      if (this.hadActivePitch) {
        this.resetBuffers();
        this.hadActivePitch = false;
      }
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

    if (!this.hadActivePitch) {
      this.resetBuffers();
      this.hadActivePitch = true;
    }

    const alpha = Math.pow(2, semitones / 12);
    for (let i = 0; i < n; i++) {
      const idx = this.writePos & this.MASK;
      this.inL[idx] = inChL ? inChL[i] : 0;
      this.inR[idx] = inChR ? inChR[i] : 0;
      this.writePos++;
    }

    while (this.writePos >= this.nextHopIn) {
      this.synthesizeGrain(this.nextHopIn - this.LOOKBACK, alpha);
      this.nextHopIn += this.HS;
    }

    for (let i = 0; i < n; i++) {
      const idx = this.outReadPos & this.MASK;
      outChL[i] = this.outL[idx];
      if (output[1]) outChR[i] = this.outR[idx];
      this.outL[idx] = 0;
      this.outR[idx] = 0;
      this.outReadPos++;
    }

    return true;
  }
}

registerProcessor("wsola-pitch-processor", WsolaPitchProcessor);
