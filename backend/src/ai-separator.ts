import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

const nodeRequire = createRequire(import.meta.url);

export interface MdxModelSpec {
  modelPath: string;
  nFft: number;
  hopLength: number;
  dimF: number;
  dimT: number;
  sampleRate: number;
  overlap: number;
  intraOpNumThreads?: number;
}

export const DEFAULT_MDX_SPEC: Omit<MdxModelSpec, "modelPath"> = {
  nFft: 5120,
  hopLength: 1024,
  dimF: 2560,
  dimT: 256,
  sampleRate: 44100,
  overlap: 0.1,
  intraOpNumThreads: 2,
};

export interface SeparationProgress {
  doneChunks: number;
  totalChunks: number;
  progress: number; // 0..1
}

/**
 * Mixed-radix Complex FFT / IFFT supporting N = R * 2^k (e.g. 5120 = 5 * 1024,
 * 6144 = 3 * 2048, 4096 = 1 * 4096). Zero allocations per call once constructed.
 */
export class MixedRadixFft {
  readonly n: number;
  readonly subLen: number; // power-of-2 factor M
  readonly radix: number; // odd factor R (1, 3, 5, ...)
  private readonly bitRev: Uint16Array;
  private readonly subTwRe: Float64Array;
  private readonly subTwIm: Float64Array;
  private readonly outTwRe: Float64Array;
  private readonly outTwIm: Float64Array;
  private readonly dftMatrixRe: Float64Array;
  private readonly dftMatrixIm: Float64Array;
  private readonly tmpRe: Float64Array;
  private readonly tmpIm: Float64Array;

  constructor(n: number) {
    let m = n;
    while ((m & 1) === 0) m >>= 1;
    const radix = m;
    const subLen = n / radix;
    if (radix * subLen !== n || subLen < 2) {
      throw new Error(`Unsupported FFT size ${n}`);
    }
    this.n = n;
    this.subLen = subLen;
    this.radix = radix;

    this.bitRev = new Uint16Array(subLen);
    let bits = 0;
    while (1 << bits < subLen) bits++;
    for (let i = 0; i < subLen; i++) {
      let x = i;
      let y = 0;
      for (let b = 0; b < bits; b++) {
        y = (y << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = y;
    }

    this.subTwRe = new Float64Array(subLen);
    this.subTwIm = new Float64Array(subLen);
    for (let i = 0; i < subLen; i++) {
      const ang = (-2 * Math.PI * i) / subLen;
      this.subTwRe[i] = Math.cos(ang);
      this.subTwIm[i] = Math.sin(ang);
    }

    // Outer twiddles W_N^(r * k1) for r in 0..radix-1, k1 in 0..subLen-1
    this.outTwRe = new Float64Array(radix * subLen);
    this.outTwIm = new Float64Array(radix * subLen);
    for (let r = 0; r < radix; r++) {
      for (let k1 = 0; k1 < subLen; k1++) {
        const ang = (-2 * Math.PI * r * k1) / n;
        this.outTwRe[r * subLen + k1] = Math.cos(ang);
        this.outTwIm[r * subLen + k1] = Math.sin(ang);
      }
    }

    this.dftMatrixRe = new Float64Array(radix * radix);
    this.dftMatrixIm = new Float64Array(radix * radix);
    for (let k2 = 0; k2 < radix; k2++) {
      for (let r = 0; r < radix; r++) {
        const ang = (-2 * Math.PI * k2 * r) / radix;
        this.dftMatrixRe[k2 * radix + r] = Math.cos(ang);
        this.dftMatrixIm[k2 * radix + r] = Math.sin(ang);
      }
    }

    this.tmpRe = new Float64Array(n);
    this.tmpIm = new Float64Array(n);
  }

  private fftPow2(re: Float64Array, im: Float64Array, offset: number, inverseSign: number): void {
    const M = this.subLen;
    for (let i = 0; i < M; i++) {
      const j = this.bitRev[i];
      if (i < j) {
        const ai = offset + i;
        const aj = offset + j;
        const tr = re[ai]; re[ai] = re[aj]; re[aj] = tr;
        const ti = im[ai]; im[ai] = im[aj]; im[aj] = ti;
      }
    }
    for (let len = 2; len <= M; len <<= 1) {
      const half = len >> 1;
      const step = M / len;
      for (let i = 0; i < M; i += len) {
        for (let j = 0; j < half; j++) {
          const twIdx = j * step;
          const wRe = this.subTwRe[twIdx];
          const wIm = inverseSign * this.subTwIm[twIdx];
          const uIdx = offset + i + j;
          const vIdx = uIdx + half;
          const uRe = re[uIdx];
          const uIm = im[uIdx];
          const vRe = re[vIdx] * wRe - im[vIdx] * wIm;
          const vIm = re[vIdx] * wIm + im[vIdx] * wRe;
          re[uIdx] = uRe + vRe;
          im[uIdx] = uIm + vIm;
          re[vIdx] = uRe - vRe;
          im[vIdx] = uIm - vIm;
        }
      }
    }
  }

  transform(re: Float64Array, im: Float64Array, inverse = false): void {
    const N = this.n;
    const M = this.subLen;
    const R = this.radix;
    const sign = inverse ? -1 : 1; // subTw already has -2pi; inverse flips sign of sin

    if (R === 1) {
      this.fftPow2(re, im, 0, sign);
      if (inverse) {
        const invN = 1 / N;
        for (let i = 0; i < N; i++) {
          re[i] *= invN;
          im[i] *= invN;
        }
      }
      return;
    }

    // 1. De-interleave into R contiguous sub-arrays of length M inside tmpRe/tmpIm
    const tRe = this.tmpRe;
    const tIm = this.tmpIm;
    for (let r = 0; r < R; r++) {
      const base = r * M;
      for (let m = 0; m < M; m++) {
        const src = m * R + r;
        tRe[base + m] = re[src];
        tIm[base + m] = im[src];
      }
      this.fftPow2(tRe, tIm, base, sign);
    }

    // 2. Twiddle multiply and R-point DFT across r = 0..R-1 for each k1 = 0..M-1
    const dRe = this.dftMatrixRe;
    const dIm = this.dftMatrixIm;
    const oRe = this.outTwRe;
    const oIm = this.outTwIm;

    const twiddledRe = new Float64Array(R);
    const twiddledIm = new Float64Array(R);

    for (let k1 = 0; k1 < M; k1++) {
      for (let r = 0; r < R; r++) {
        const idx = r * M + k1;
        const wRe = oRe[idx];
        const wIm = sign * oIm[idx];
        const xr = tRe[idx];
        const xi = tIm[idx];
        twiddledRe[r] = xr * wRe - xi * wIm;
        twiddledIm[r] = xr * wIm + xi * wRe;
      }

      for (let k2 = 0; k2 < R; k2++) {
        let sumRe = 0;
        let sumIm = 0;
        const row = k2 * R;
        for (let r = 0; r < R; r++) {
          const cRe = dRe[row + r];
          const cIm = sign * dIm[row + r];
          sumRe += twiddledRe[r] * cRe - twiddledIm[r] * cIm;
          sumIm += twiddledRe[r] * cIm + twiddledIm[r] * cRe;
        }
        const outIdx = k1 + k2 * M;
        re[outIdx] = sumRe;
        im[outIdx] = sumIm;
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
}

/**
 * Reflect-pad an array of length `L` by `pad` samples on both ends (PyTorch `center=True`).
 */
function reflectIndex(idx: number, len: number): number {
  if (len <= 1) return 0;
  let i = idx;
  while (i < 0 || i >= len) {
    if (i < 0) i = -i;
    if (i >= len) i = 2 * len - 2 - i;
  }
  return i;
}

/**
 * Matches PyTorch `STFT` in UVR/audio-separator:
 *  - periodic Hann window
 *  - center=True (reflect padding by nFft / 2)
 *  - zero out lowest 3 frequency bins
 *  - output packed as [4, dimF, dimT] = [L_re, L_im, R_re, R_im]
 */
export class MdxStft {
  readonly nFft: number;
  readonly hopLength: number;
  readonly dimF: number;
  readonly nBins: number;
  private readonly fft: MixedRadixFft;
  private readonly win: Float64Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;

  constructor(nFft: number, hopLength: number, dimF: number) {
    this.nFft = nFft;
    this.hopLength = hopLength;
    this.dimF = dimF;
    this.nBins = (nFft >> 1) + 1;
    this.fft = new MixedRadixFft(nFft);
    this.win = new Float64Array(nFft);
    for (let i = 0; i < nFft; i++) {
      this.win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / nFft));
    }
    this.re = new Float64Array(nFft);
    this.im = new Float64Array(nFft);
  }

  forward(left: Float32Array, right: Float32Array, numFrames: number): Float32Array {
    const N = this.nFft;
    const hop = this.hopLength;
    const pad = N >> 1;
    const len = left.length;
    const dimF = this.dimF;
    const stride = dimF * numFrames;
    const out = new Float32Array(4 * stride);
    const re = this.re;
    const im = this.im;
    const win = this.win;

    for (let t = 0; t < numFrames; t++) {
      const base = t * hop - pad;
      for (let i = 0; i < N; i++) {
        const idx = reflectIndex(base + i, len);
        const w = win[i];
        re[i] = left[idx] * w;
        im[i] = right[idx] * w;
      }
      this.fft.transform(re, im, false);

      // Zero out first 3 bins (k = 0, 1, 2) per UVR MDXSeparator
      // Unpack L + i*R for k = 3 .. dimF-1
      for (let k = 3; k < dimF; k++) {
        const m = N - k;
        const lRe = 0.5 * (re[k] + re[m]);
        const lIm = 0.5 * (im[k] - im[m]);
        const rRe = 0.5 * (im[k] + im[m]);
        const rIm = -0.5 * (re[k] - re[m]);
        const pos = k * numFrames + t;
        out[pos] = lRe;
        out[stride + pos] = lIm;
        out[2 * stride + pos] = rRe;
        out[3 * stride + pos] = rIm;
      }
    }
    return out;
  }

  inverse(
    spec: Float32Array,
    numFrames: number,
    outLen: number,
  ): { left: Float32Array; right: Float32Array } {
    const N = this.nFft;
    const HALF = N >> 1;
    const hop = this.hopLength;
    const pad = HALF;
    const dimF = this.dimF;
    const stride = dimF * numFrames;
    const paddedLen = outLen + 2 * pad;

    const accL = new Float64Array(paddedLen);
    const accR = new Float64Array(paddedLen);
    const winSq = new Float64Array(paddedLen);
    const re = this.re;
    const im = this.im;
    const win = this.win;

    for (let t = 0; t < numFrames; t++) {
      re.fill(0);
      im.fill(0);

      // k = 0 (DC): real-valued L[0] + i*R[0]
      {
        const l0 = spec[t];
        const r0 = spec[2 * stride + t];
        re[0] = l0;
        im[0] = r0;
      }

      const maxK = Math.min(dimF, HALF);
      for (let k = 1; k < maxK; k++) {
        const pos = k * numFrames + t;
        const lRe = spec[pos];
        const lIm = spec[stride + pos];
        const rRe = spec[2 * stride + pos];
        const rIm = spec[3 * stride + pos];
        const m = N - k;
        re[k] = lRe - rIm;
        im[k] = lIm + rRe;
        re[m] = lRe + rIm;
        im[m] = -lIm + rRe;
      }

      if (dimF > HALF) {
        const pos = HALF * numFrames + t;
        re[HALF] = spec[pos];
        im[HALF] = spec[2 * stride + pos];
      }

      this.fft.transform(re, im, true);

      const outBase = t * hop;
      for (let i = 0; i < N; i++) {
        const p = outBase + i;
        if (p < paddedLen) {
          const w = win[i];
          accL[p] += re[i] * w;
          accR[p] += im[i] * w;
          winSq[p] += w * w;
        }
      }
    }

    const left = new Float32Array(outLen);
    const right = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const d = winSq[pad + i];
      if (d > 1e-11) {
        left[i] = accL[pad + i] / d;
        right[i] = accR[pad + i] / d;
      }
    }
    return { left, right };
  }
}

/**
 * Decode an audio/video file to 44.1kHz stereo f32le PCM via FFmpeg.
 */
export function decodeToStereoFloat32(
  inputPath: string,
  sampleRate = 44100,
): Promise<{ left: Float32Array; right: Float32Array }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-vn",
        "-ac",
        "2",
        "-ar",
        String(sampleRate),
        "-f",
        "f32le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );

    const chunks: Buffer[] = [];
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => chunks.push(d));
    proc.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`ffmpeg decode exited ${code}: ${stderr.trim()}`));
      }
      const buf = Buffer.concat(chunks);
      const totalSamples = Math.floor(buf.byteLength / 8); // 2 channels * 4 bytes
      const view = new Float32Array(buf.buffer, buf.byteOffset, totalSamples * 2);
      const left = new Float32Array(totalSamples);
      const right = new Float32Array(totalSamples);
      for (let i = 0; i < totalSamples; i++) {
        left[i] = view[i * 2];
        right[i] = view[i * 2 + 1];
      }
      resolve({ left, right });
    });
  });
}

/**
 * Encode stereo Float32Arrays to AAC `.m4a` via FFmpeg atomically.
 */
export function encodeStereoFloat32ToM4a(
  left: Float32Array,
  right: Float32Array,
  outputPath: string,
  sampleRate = 44100,
): Promise<void> {
  return new Promise((resolve, reject) => {
    mkdirSync(dirname(outputPath), { recursive: true });
    const tmpPath = `${outputPath}.tmp-${process.pid}.m4a`;
    const n = Math.min(left.length, right.length);
    const interleaved = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      // Soft clip guard to prevent AAC encoder clipping
      interleaved[i * 2] = Math.max(-0.99, Math.min(0.99, left[i]));
      interleaved[i * 2 + 1] = Math.max(-0.99, Math.min(0.99, right[i]));
    }
    const rawBuf = Buffer.from(
      interleaved.buffer,
      interleaved.byteOffset,
      interleaved.byteLength,
    );

    const proc = spawn(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "f32le",
        "-ar",
        String(sampleRate),
        "-ac",
        "2",
        "-i",
        "pipe:0",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        tmpPath,
      ],
      { stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
    );

    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    proc.on("error", (err) => {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
      reject(err);
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        return reject(new Error(`ffmpeg encode exited ${code}: ${stderr.trim()}`));
      }
      try {
        renameSync(tmpPath, outputPath);
        resolve();
      } catch (err) {
        reject(err);
      }
    });

    proc.stdin.end(rawBuf);
  });
}

/**
 * Run UVR-MDX-NET instrumental separation on stereo audio in-memory.
 */
export async function separateInstrumentalArrays(
  left: Float32Array,
  right: Float32Array,
  spec: MdxModelSpec,
  onProgress?: (p: SeparationProgress) => void,
): Promise<{ left: Float32Array; right: Float32Array }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ort = nodeRequire("onnxruntime-node") as any;
  const sessionOpts = {
    intraOpNumThreads: spec.intraOpNumThreads && spec.intraOpNumThreads > 0 ? spec.intraOpNumThreads : 2,
    interOpNumThreads: 1,
    extra: {
      session: {
        intra_op_allow_spinning: "0",
        inter_op_allow_spinning: "0",
      },
    },
  };
  const session = await ort.InferenceSession.create(spec.modelPath, sessionOpts);
  const inputName = session.inputNames[0] as string;
  const outputName = session.outputNames[0] as string;

  const totalLen = Math.min(left.length, right.length);
  if (totalLen === 0) {
    return { left: new Float32Array(0), right: new Float32Array(0) };
  }

  let peak = 0;
  for (let i = 0; i < totalLen; i++) {
    const al = Math.abs(left[i]);
    const ar = Math.abs(right[i]);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  const normScale = peak > 1e-6 ? peak : 1;
  const invNorm = 1 / normScale;

  const trim = spec.nFft >> 1;
  const chunkSize = spec.hopLength * (spec.dimT - 1);
  const genSize = chunkSize - 2 * trim;
  const padTail = genSize + trim - (totalLen % genSize);
  const mixLen = trim + totalLen + padTail;

  const mixL = new Float32Array(mixLen);
  const mixR = new Float32Array(mixLen);
  for (let i = 0; i < totalLen; i++) {
    mixL[trim + i] = left[i] * invNorm;
    mixR[trim + i] = right[i] * invNorm;
  }

  const overlap = Math.max(0, Math.min(0.75, spec.overlap));
  const step = Math.max(1, Math.floor((1 - overlap) * chunkSize));
  const totalChunks = Math.ceil(mixLen / step);

  const resL = new Float64Array(mixLen);
  const resR = new Float64Array(mixLen);
  const divider = new Float64Array(mixLen);

  const stft = new MdxStft(spec.nFft, spec.hopLength, spec.dimF);
  const chunkL = new Float32Array(chunkSize);
  const chunkR = new Float32Array(chunkSize);
  const hannCache = new Map<number, Float64Array>();
  const getHann = (len: number) => {
    let w = hannCache.get(len);
    if (!w) {
      w = new Float64Array(len);
      if (len <= 1) {
        w.fill(1);
      } else {
        // Symmetric Hanning matching np.hanning
        for (let k = 0; k < len; k++) {
          w[k] = 0.5 * (1 - Math.cos((2 * Math.PI * k) / (len - 1)));
        }
      }
      hannCache.set(len, w);
    }
    return w;
  };

  for (let c = 0; c < totalChunks; c++) {
    const start = c * step;
    const end = Math.min(start + chunkSize, mixLen);
    const actualLen = end - start;

    chunkL.fill(0);
    chunkR.fill(0);
    chunkL.set(mixL.subarray(start, end), 0);
    chunkR.set(mixR.subarray(start, end), 0);

    const specIn = stft.forward(chunkL, chunkR, spec.dimT);
    const tensor = new ort.Tensor("float32", specIn, [1, 4, spec.dimF, spec.dimT]);
    const outMap = await session.run({ [inputName]: tensor });
    const outData = outMap[outputName].data as Float32Array;
    const { left: predL, right: predR } = stft.inverse(outData, spec.dimT, chunkSize);

    if (overlap > 0) {
      const w = getHann(actualLen);
      for (let i = 0; i < actualLen; i++) {
        const wi = w[i];
        resL[start + i] += predL[i] * wi;
        resR[start + i] += predR[i] * wi;
        divider[start + i] += wi;
      }
    } else {
      for (let i = 0; i < actualLen; i++) {
        resL[start + i] += predL[i];
        resR[start + i] += predR[i];
        divider[start + i] += 1;
      }
    }

    onProgress?.({
      doneChunks: c + 1,
      totalChunks,
      progress: (c + 1) / totalChunks,
    });
    // Brief yield between chunks so foreground video/WebAudio stays smooth on laptops.
    await new Promise((r) => setTimeout(r, 15));
  }

  const outL = new Float32Array(totalLen);
  const outR = new Float32Array(totalLen);
  for (let i = 0; i < totalLen; i++) {
    const d = divider[trim + i];
    if (d > 1e-8) {
      outL[i] = (resL[trim + i] / d) * normScale;
      outR[i] = (resR[trim + i] / d) * normScale;
    }
  }
  return { left: outL, right: outR };
}

export async function separateVideoToInstrumentalM4a(
  inputVideoPath: string,
  outputM4aPath: string,
  modelPath: string,
  opts?: Partial<Omit<MdxModelSpec, "modelPath">> & {
    onProgress?: (p: SeparationProgress) => void;
  },
): Promise<void> {
  const spec: MdxModelSpec = {
    ...DEFAULT_MDX_SPEC,
    ...opts,
    modelPath,
  };
  const { left, right } = await decodeToStereoFloat32(inputVideoPath, spec.sampleRate);
  const inst = await separateInstrumentalArrays(left, right, spec, opts?.onProgress);
  await encodeStereoFloat32ToM4a(inst.left, inst.right, outputM4aPath, spec.sampleRate);
}

export function aiInstPathForVideo(videoPath: string): string {
  const dir = dirname(videoPath);
  const base = videoPath.slice(dir.length + 1).replace(/\.[^.]+$/, "");
  return join(dir, `${base}.inst.m4a`);
}
