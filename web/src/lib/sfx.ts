/**
 * Independent lightweight Web Audio synthesizer for KTV crowd reaction sound
 * effects (applause, petal shimmer, stadium cheer, glass clink, etc.).
 * Keeps its own AudioContext separate from <video> so SFX never interfere with
 * singing music, vocal reduction, or pitch shift.
 */

let sfxCtx: AudioContext | null = null;
let noiseBuf: AudioBuffer | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!sfxCtx) {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctx) return null;
    sfxCtx = new Ctx();
  }
  if (sfxCtx.state === "suspended") {
    void sfxCtx.resume().catch(() => {});
  }
  return sfxCtx;
}

export function unlockSfxContext(): void {
  getCtx();
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (noiseBuf && noiseBuf.sampleRate === ctx.sampleRate) return noiseBuf;
  const len = Math.floor(ctx.sampleRate * 1.6);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  noiseBuf = buf;
  return buf;
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffset: number,
  duration: number,
  type: OscillatorType,
  peakGain: number,
  endFreq?: number,
) {
  const t0 = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (endFreq && endFreq !== freq) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + duration);
  }
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(peakGain, t0 + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + duration + 0.02);
}

function playClapApplause(ctx: AudioContext, durationSec = 1.45) {
  const buf = getNoiseBuffer(ctx);
  // Rapid overlapping organic hand-clap bursts
  const hits = 16;
  for (let i = 0; i < hits; i++) {
    const t0 = ctx.currentTime + (i / hits) * (durationSec * 0.72) + Math.random() * 0.03;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 1050 + Math.random() * 900;
    bp.Q.value = 1.1;
    const gain = ctx.createGain();
    const envFade = 1 - (i / hits) * 0.55;
    const amp = (0.14 + Math.random() * 0.08) * envFade;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(amp, t0 + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.11 + Math.random() * 0.06);
    src.connect(bp);
    bp.connect(gain);
    gain.connect(ctx.destination);
    src.start(t0, Math.random() * 0.4, 0.2);
  }
}

export function playReactionSfx(kind: string): void {
  const ctx = getCtx();
  if (!ctx || ctx.state === "suspended") return;

  switch (kind) {
    case "clap":
      playClapApplause(ctx, 1.5);
      break;
    case "flower":
      // Sparkling wind-chime arpeggio + gentle breeze
      [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98].forEach((f, idx) => {
        playTone(ctx, f, idx * 0.055, 0.42, "sine", 0.14);
      });
      break;
    case "cheer":
      // Stadium cheer chord + celebratory applause
      playClapApplause(ctx, 1.25);
      [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) => {
        playTone(ctx, f, idx * 0.04, 0.55, "triangle", 0.12);
      });
      break;
    case "fire":
      // Punchy hype power chord fanfare
      playTone(ctx, 392.0, 0, 0.18, "sawtooth", 0.09);
      playTone(ctx, 493.88, 0.09, 0.18, "sawtooth", 0.09);
      playTone(ctx, 587.33, 0.18, 0.2, "sawtooth", 0.09);
      playTone(ctx, 783.99, 0.27, 0.45, "triangle", 0.18);
      break;
    case "heart":
      // Warm kalimba / harp chord
      [587.33, 739.99, 880.0, 1174.66].forEach((f, idx) => {
        playTone(ctx, f, idx * 0.07, 0.48, "sine", 0.15);
      });
      break;
    case "cheers":
      // Two bright crystal glass clinks
      playTone(ctx, 2340, 0, 0.35, "sine", 0.14);
      playTone(ctx, 3720, 0, 0.28, "sine", 0.09);
      playTone(ctx, 2480, 0.14, 0.42, "sine", 0.15);
      playTone(ctx, 3950, 0.14, 0.32, "sine", 0.09);
      break;
    case "laugh":
      // Playful boing / cartoon bounce
      playTone(ctx, 340, 0, 0.16, "triangle", 0.16, 680);
      playTone(ctx, 420, 0.15, 0.22, "triangle", 0.16, 860);
      playTone(ctx, 520, 0.32, 0.28, "sine", 0.14, 380);
      break;
    default:
      playTone(ctx, 784, 0, 0.28, "sine", 0.14);
      break;
  }
}
