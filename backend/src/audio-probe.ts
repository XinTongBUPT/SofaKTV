import { spawn } from "node:child_process";

export type AudioLayout = "unknown" | "stereo" | "dual-L" | "dual-R";

export interface AudioProbeResult {
  layout: Exclude<AudioLayout, "unknown">;
  vocalChannel: "L" | "R" | null;
  rmsL: number;
  rmsR: number;
}

/**
 * Minimum L/R vocal-band RMS difference (in dB) required to treat a track
 * as a split dual-channel KTV encode (左伴右唱 / 左唱右伴) rather than normal
 * stereo music. Observed across real cached tracks: normal stereo mixes stay
 * within ~0.1-0.8 dB, while dual-channel KTV rips differ by ~4.3-6.0 dB.
 */
const DUAL_CHANNEL_MIN_DIFF_DB = 2.8;
const SILENCE_FLOOR_DB = -70;

/**
 * Parse FFmpeg `astats` stderr output for per-channel RMS levels.
 */
export function parseAstatsVocalChannels(
  stderr: string,
): { rmsL: number; rmsR: number } | null {
  let currentChannel: number | null = null;
  let rmsL: number | null = null;
  let rmsR: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const chMatch = /Channel:\s*(\d+)/.exec(line);
    if (chMatch) {
      currentChannel = Number(chMatch[1]);
      continue;
    }
    const rmsMatch = /RMS level dB:\s*(-?\d+(?:\.\d+)?|-?inf)/i.exec(line);
    if (rmsMatch && currentChannel !== null) {
      const val =
        rmsMatch[1].toLowerCase().includes("inf") ? -120 : Number(rmsMatch[1]);
      if (Number.isFinite(val)) {
        if (currentChannel === 1 && rmsL === null) rmsL = val;
        else if (currentChannel === 2 && rmsR === null) rmsR = val;
      }
      currentChannel = null;
    }
  }

  if (rmsL === null || rmsR === null) return null;
  return { rmsL, rmsR };
}

/**
 * Classify a song's audio track from its L/R vocal-band RMS levels.
 */
export function classifyAudioLayout(
  rmsL: number,
  rmsR: number,
): AudioProbeResult {
  if (
    rmsL <= SILENCE_FLOOR_DB ||
    rmsR <= SILENCE_FLOOR_DB ||
    Math.abs(rmsL - rmsR) < DUAL_CHANNEL_MIN_DIFF_DB
  ) {
    return { layout: "stereo", vocalChannel: null, rmsL, rmsR };
  }
  if (rmsR > rmsL) {
    return { layout: "dual-R", vocalChannel: "R", rmsL, rmsR };
  }
  return { layout: "dual-L", vocalChannel: "L", rmsL, rmsR };
}

function runFfmpegVocalProbe(
  filePath: string,
  startSec: number,
  durationSec: number,
): Promise<{ rmsL: number; rmsR: number } | null> {
  return new Promise((resolve) => {
    const args = [
      "-hide_banner",
      "-nostats",
      "-ss",
      String(startSec),
      "-i",
      filePath,
      "-t",
      String(durationSec),
      "-vn",
      "-af",
      "bandpass=f=1200:width_type=h:w=1800,astats=metadata=0",
      "-f",
      "null",
      "-",
    ];
    const proc = spawn("ffmpeg", args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve(null);
    }, 5000);
    proc.stderr.on("data", (buf: Buffer) => {
      if (stderr.length < 16384) stderr += buf.toString();
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      resolve(parseAstatsVocalChannels(stderr));
    });
  });
}

/**
 * Analyze a local media file (~150ms via FFmpeg) to determine whether it is
 * normal stereo or a split dual-channel KTV track (vocal in L or R).
 */
export async function probeAudioLayout(
  filePath: string,
): Promise<AudioProbeResult | null> {
  let levels = await runFfmpegVocalProbe(filePath, 45, 20);
  if (!levels || (levels.rmsL <= SILENCE_FLOOR_DB && levels.rmsR <= SILENCE_FLOOR_DB)) {
    levels = await runFfmpegVocalProbe(filePath, 0, 20);
  }
  if (!levels) return null;
  return classifyAudioLayout(levels.rmsL, levels.rmsR);
}
