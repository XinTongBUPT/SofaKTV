<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { api, type AiStatus, type QueueItem, type Song } from "../lib/api";
import { onWs, wsStatus } from "../lib/ws";
import QrPanel from "../components/QrPanel.vue";
import QueueList from "../components/QueueList.vue";
import OnlineList from "../components/OnlineList.vue";
import ReactionFxCanvas from "../components/ReactionFxCanvas.vue";
import { playReactionSfx, unlockSfxContext } from "../lib/sfx";
import { bi } from "../lib/i18n";

type LyricLine = { time: number; text: string };
type WebCmd =
  | {
      action: "load";
      song_id: number | null;
      stream_url: string;
      vocal_channel: "L" | "R" | "both";
    }
  | { action: "pause"; paused: boolean }
  | { action: "stop" }
  | { action: "replay" }
  | { action: "seek"; position: number }
  | { action: "volume"; volume: number }
  | { action: "channel"; channel: "L" | "R" | "both" }
  | { action: "vocal_reduce"; vocal_reduce: boolean }
  | { action: "pitch"; pitch: number }
  | {
      action: "lyrics";
      show_lyrics?: boolean;
      lyrics_offset?: number;
      query?: string;
      candidate_index?: number;
      custom_text?: string;
      clear_custom?: boolean;
      plain_step?: number;
    }
  | { action: "video_lead"; video_lead: number }
  | { action: "fullscreen"; fullscreen: boolean };

const stageRef = ref<HTMLElement | null>(null);
const videoEl = ref<HTMLVideoElement | null>(null);
const leadVideoEl = ref<HTMLVideoElement | null>(null);
const leadVideoReady = ref(false);
let leadLoadedUrl: string | null = null;

const currentSong = ref<Song | null>(null);
const streamUrl = ref<string | null>(null);
const queueItems = ref<QueueItem[]>([]);
const paused = ref(false);
const position = ref(0);
const duration = ref(0);
const volume = ref(100);
const channel = ref<"L" | "R" | "both">("both");
const vocalReduce = ref(false);
const pitch = ref(0);
const isOnline = ref(false);
const addedBy = ref<string | null>(null);
const autoAccompaniment = ref(false);
const idleFiller = ref(false);
const aiMode = ref<"auto" | "realtime">("auto");
const vocalReduceLevel = ref<"gentle" | "deep">("gentle");
const hasAiInst = ref(false);
const instReadyPlayable = ref(false);
const aiStatus = ref<AiStatus | null>(null);
const audioLayout = ref<"unknown" | "stereo" | "dual-L" | "dual-R">("unknown");
const needsUserUnlock = ref(false);
const currentHost = typeof window !== "undefined" ? window.location.host : "localhost:8080";
const browserAutoplayHint = computed(() => {
  if (typeof navigator === "undefined") {
    return bi(
      "可在浏览器站点权限中允许自动播放声音，以后点歌即可自动开唱",
      "Allow audio autoplay in browser site permissions so future songs start automatically.",
    );
  }
  const ua = navigator.userAgent;
  if (/Safari/i.test(ua) && !/Chrome|Chromium|Edg|Firefox|OPR/i.test(ua)) {
    return bi(
      "可在 Safari「设置 → 网站 → 自动播放」将该站点设为“允许所有自动播放”，以后全用手机即可自动开唱",
      "In Safari Settings → Websites → Auto-Play, set this site to Allow All Auto-Play so guests can control everything from their phones.",
    );
  }
  if (/Firefox/i.test(ua)) {
    return bi(
      "可在 Firefox 地址栏左侧权限图标中将「自动播放」设为允许音频与视频，以后全用手机即可自动开唱",
      "Click the permission icon in Firefox's address bar and allow Audio and Video autoplay.",
    );
  }
  return bi(
    "可在浏览器地址栏左侧「网站设置 → 声音」将本站点设为允许，以后全用手机即可自动开唱",
    "In your browser's address-bar Site Settings → Sound, set this site to Allow so guests can control everything from their phones.",
  );
});
const audioNeedsResume = ref(false);
const videoLoading = ref(false);
const videoErrorMsg = ref("");

const sidebarOpen = ref(true);
const sideTab = ref<"qr" | "search">("qr");
const isFullscreen = ref(false);
const showFsQr = ref(true);
const fsControlsVisible = ref(true);
const songBannerVisible = ref(false);
const qrDataUrl = ref<string | null>(null);

// Lyrics state
type LyricCandidate = {
  title: string;
  artist: string;
  source: string;
  duration: number | null;
  synced: LyricLine[];
  plain: string | null;
};
const showLyrics = ref(true);
const videoLeadSec = ref(0);
const lyricsLines = ref<LyricLine[]>([]);
const customPlainLines = ref<string[]>([]);
const plainStepOffset = ref(0);
const customActive = ref(false);
const lyricsCandidates = ref<LyricCandidate[]>([]);
const lyricsCandIdx = ref(0);
const lyricsMatchedLabel = ref("");
const lyricsOffset = ref(0);
const lyricsLoading = ref(false);
const lyricsSearchOpen = ref(false);
const lyricsQuery = ref("");

function parseClientLrc(raw: string): LyricLine[] {
  const out: LyricLine[] = [];
  const timeRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const row of raw.split(/\r?\n/)) {
    const matches = [...row.matchAll(timeRe)];
    if (matches.length === 0) continue;
    const text = row.replace(timeRe, "").trim();
    if (!text) continue;
    for (const m of matches) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const fracRaw = m[3] ?? "0";
      const frac = fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw) / 100;
      const t = min * 60 + sec + frac;
      if (Number.isFinite(t)) out.push({ time: t, text });
    }
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

function applyPlainOrCustomLyrics(raw: string, isCustom: boolean) {
  const lrc = parseClientLrc(raw);
  if (lrc.length > 0) {
    lyricsLines.value = lrc;
    customPlainLines.value = [];
  } else {
    lyricsLines.value = [];
    customPlainLines.value = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  plainStepOffset.value = 0;
  customActive.value = isCustom;
  if (isCustom) {
    lyricsMatchedLabel.value = "手机自定义投屏歌词";
  }
}

function applyCandidateAt(idx: number) {
  if (lyricsCandidates.value.length === 0) return;
  const safe =
    ((idx % lyricsCandidates.value.length) + lyricsCandidates.value.length) %
    lyricsCandidates.value.length;
  lyricsCandIdx.value = safe;
  const cand = lyricsCandidates.value[safe];
  customActive.value = false;
  plainStepOffset.value = 0;
  if (cand.synced && cand.synced.length > 0) {
    lyricsLines.value = cand.synced;
    customPlainLines.value = [];
  } else if (cand.plain) {
    applyPlainOrCustomLyrics(cand.plain, false);
  } else {
    lyricsLines.value = [];
    customPlainLines.value = [];
  }
  lyricsMatchedLabel.value = `${cand.title}${cand.artist ? " - " + cand.artist : ""}`;
}

// Crowd reaction overlay state
type ReactionToast = {
  id: number;
  emoji: string;
  label: string;
};
type DanmakuItem = {
  id: number;
  text: string;
  sender: string | null;
  color: string;
  topPct: number;
  durationMs: number;
};
type ScoreOverlay = {
  title: string;
  singer: string | null;
  score: number;
  rank: "SSS" | "SS" | "S";
  comment: string;
};
const fxCanvasRef = ref<InstanceType<typeof ReactionFxCanvas> | null>(null);
const reactionToasts = ref<ReactionToast[]>([]);
const reactionCombo = ref<{ kind: string; emoji: string; count: number; key: number } | null>(null);
const reactionEdgeGlow = ref<string | null>(null);
const danmakus = ref<DanmakuItem[]>([]);
const danmakuInput = ref("");
const scoreOverlay = ref<ScoreOverlay | null>(null);
const reactionBarOpen = ref(false);
let nextParticleId = 1;
let scoreTimer: ReturnType<typeof setTimeout> | null = null;
let comboTimer: ReturnType<typeof setTimeout> | null = null;
let edgeGlowTimer: ReturnType<typeof setTimeout> | null = null;

const REACTION_CHOICES = computed(() => [
  { kind: "clap", emoji: "👏", label: bi("鼓掌", "Clap") },
  { kind: "flower", emoji: "🌸", label: bi("撒花", "Petals") },
  { kind: "cheer", emoji: "🎉", label: bi("喝彩", "Cheer") },
  { kind: "fire", emoji: "🔥", label: bi("666", "Fire") },
  { kind: "heart", emoji: "❤️", label: bi("比心", "Love") },
  { kind: "cheers", emoji: "🥂", label: bi("干杯", "Cheers") },
  { kind: "laugh", emoji: "😂", label: bi("哈哈", "Haha") },
]);

const REACTION_EDGE_GLOWS: Record<string, string> = {
  fire: "inset 0 0 90px rgba(255, 85, 0, 0.55), inset 0 0 28px rgba(251, 191, 36, 0.45)",
  heart: "inset 0 0 90px rgba(255, 46, 107, 0.52), inset 0 0 28px rgba(232, 121, 249, 0.42)",
  flower: "inset 0 0 85px rgba(244, 114, 182, 0.46), inset 0 0 24px rgba(253, 164, 175, 0.38)",
  cheer: "inset 0 0 95px rgba(168, 85, 247, 0.52), inset 0 0 32px rgba(34, 211, 238, 0.45)",
  clap: "inset 0 0 85px rgba(251, 191, 36, 0.48), inset 0 0 24px rgba(34, 211, 238, 0.35)",
  cheers: "inset 0 0 85px rgba(245, 158, 11, 0.50), inset 0 0 26px rgba(254, 240, 138, 0.42)",
  laugh: "inset 0 0 85px rgba(34, 211, 238, 0.48), inset 0 0 26px rgba(250, 204, 21, 0.38)",
};

function spawnReaction(r: { kind: string; emoji: string; label: string; sender?: string | null }) {
  playReactionSfx(r.kind);

  const prev = reactionCombo.value;
  const nextCount = prev && prev.kind === r.kind ? prev.count + 1 : 1;
  reactionCombo.value = {
    kind: r.kind,
    emoji: r.emoji,
    count: nextCount,
    key: nextParticleId++,
  };
  if (comboTimer) clearTimeout(comboTimer);
  comboTimer = setTimeout(() => {
    reactionCombo.value = null;
  }, 2600);

  reactionEdgeGlow.value =
    REACTION_EDGE_GLOWS[r.kind] ?? REACTION_EDGE_GLOWS.cheer;
  if (edgeGlowTimer) clearTimeout(edgeGlowTimer);
  edgeGlowTimer = setTimeout(() => {
    reactionEdgeGlow.value = null;
  }, nextCount >= 3 ? 1100 : 720);

  fxCanvasRef.value?.burst(r.kind, r.emoji, nextCount);

  const toastId = nextParticleId++;
  const displayLabel = r.sender ? `${r.sender}：${r.label}` : r.label;
  reactionToasts.value = [
    ...reactionToasts.value.slice(-2),
    { id: toastId, emoji: r.emoji, label: displayLabel },
  ];
  setTimeout(() => {
    reactionToasts.value = reactionToasts.value.filter((t) => t.id !== toastId);
  }, 2500);
}

function spawnDanmaku(d: { text: string; sender?: string | null; color: string }) {
  const id = nextParticleId++;
  const lane = 5 + ((danmakus.value.length * 4) % 13); // Keep danmaku strictly in top 5%..17%
  const durationMs = 6800 + Math.floor(Math.random() * 1400);
  danmakus.value = [
    ...danmakus.value.slice(-11),
    { id, text: d.text, sender: d.sender ?? null, color: d.color, topPct: lane, durationMs },
  ];
  setTimeout(() => {
    danmakus.value = danmakus.value.filter((item) => item.id !== id);
  }, durationMs + 200);
}

function showScoreCard(s: ScoreOverlay) {
  playReactionSfx("clap");
  scoreOverlay.value = s;
  if (scoreTimer) clearTimeout(scoreTimer);
  scoreTimer = setTimeout(() => {
    scoreOverlay.value = null;
  }, 4200);
}

async function triggerReaction(kind: string) {
  unlockSfxContext();
  await api.sendReaction(kind).catch(() => {});
}

async function sendTvDanmaku() {
  const txt = danmakuInput.value.trim();
  if (!txt) return;
  danmakuInput.value = "";
  await api.sendDanmaku(txt).catch(() => {});
}

async function toggleAutoAccomp() {
  const next = !autoAccompaniment.value;
  autoAccompaniment.value = next;
  await api.setPreferences({ auto_accompaniment: next }).catch(() => {});
}

async function toggleAiMode() {
  const next: "auto" | "realtime" = aiMode.value === "auto" ? "realtime" : "auto";
  aiMode.value = next;
  rebuildAudioGraph();
  await api.setPreferences({ ai_mode: next }).catch(() => {});
}

async function toggleVocalReduceLevel() {
  const next: "gentle" | "deep" = vocalReduceLevel.value === "gentle" ? "deep" : "gentle";
  vocalReduceLevel.value = next;
  if (vocalNode) {
    const dp = vocalNode.parameters.get("deep");
    if (dp) dp.value = next === "deep" ? 1 : 0;
  }
  await api.setPreferences({ vocal_reduce_level: next }).catch(() => {});
}

async function toggleIdleFiller() {
  const next = !idleFiller.value;
  idleFiller.value = next;
  await api.setPreferences({ idle_filler: next }).catch(() => {});
}

async function triggerCurrentSeparate() {
  if (!currentSong.value) return;
  await api
    .separateSong(currentSong.value.id, { priority: true, front: true, preempt: true })
    .catch(() => {});
}

async function triggerBatchSeparate() {
  const res = await api.separateAllCached().catch(() => null);
  if (res) aiStatus.value = res.status;
}

let unsubWs: (() => void) | null = null;
let progressTimer: ReturnType<typeof setInterval> | null = null;
let fsIdleTimer: ReturnType<typeof setTimeout> | null = null;
let bannerTimer: ReturnType<typeof setTimeout> | null = null;
let loadedSongId: number | null = null;
let loadedInstSongId: number | null = null;
let endedReportedFor: number | null = null;

// --- Web Audio API Graph (L/R channel, AI AudioBuffer sync, STFT spectral vocal reduction, WSOLA pitch, 300% gain) ---
let audioCtx: AudioContext | null = null;
let mediaSrc: MediaElementAudioSourceNode | null = null;
let aiBusGain: GainNode | null = null;
let aiAudioBuffer: AudioBuffer | null = null;
let aiBufferLoadingFor: number | null = null;
let aiSourceNode: AudioBufferSourceNode | null = null;
let aiStartedAtCtxTime = 0;
let aiPlayingOffset = 0;
let aiLastSyncAt = 0;
let masterGain: GainNode | null = null;
let outputLimiter: DynamicsCompressorNode | null = null;
let vocalNode: AudioWorkletNode | null = null;
let vocalWorkletState: "idle" | "loading" | "ready" | "failed" = "idle";
let pitchNode: AudioWorkletNode | null = null;
let pitchWorkletState: "idle" | "loading" | "ready" | "failed" = "idle";
let activeAudioNodes: AudioNode[] = [];

function ensureVocalWorklet() {
  if (!audioCtx || vocalWorkletState !== "idle") return;
  if (!audioCtx.audioWorklet) {
    vocalWorkletState = "failed";
    return;
  }
  vocalWorkletState = "loading";
  const ctx = audioCtx;
  void ctx.audioWorklet
    .addModule("/vocal-worklet.js")
    .then(() => {
      if (audioCtx !== ctx) return;
      vocalNode = new AudioWorkletNode(ctx, "spectral-vocal-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      vocalNode.onprocessorerror = () => {
        vocalWorkletState = "failed";
        vocalNode = null;
        rebuildAudioGraph();
      };
      vocalWorkletState = "ready";
      const en = vocalNode.parameters.get("enabled");
      if (en) en.value = vocalReduce.value && channel.value === "both" ? 1 : 0;
      const dp = vocalNode.parameters.get("deep");
      if (dp) dp.value = vocalReduceLevel.value === "deep" ? 1 : 0;
      rebuildAudioGraph();
    })
    .catch(() => {
      vocalWorkletState = "failed";
    });
}

function ensurePitchWorklet() {
  if (!audioCtx || pitchWorkletState !== "idle") return;
  if (!audioCtx.audioWorklet) {
    pitchWorkletState = "failed";
    return;
  }
  pitchWorkletState = "loading";
  const ctx = audioCtx;
  void ctx.audioWorklet
    .addModule("/pitch-worklet.js")
    .then(() => {
      if (audioCtx !== ctx) return;
      pitchNode = new AudioWorkletNode(ctx, "wsola-pitch-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      pitchNode.onprocessorerror = () => {
        pitchWorkletState = "failed";
        pitchNode = null;
        rebuildAudioGraph();
      };
      pitchWorkletState = "ready";
      const p = pitchNode.parameters.get("semitones");
      if (p) p.value = pitch.value;
      rebuildAudioGraph();
    })
    .catch(() => {
      pitchWorkletState = "failed";
    });
}

function disconnectBranch() {
  for (const n of activeAudioNodes) {
    try {
      n.disconnect();
    } catch {
      /* ignore */
    }
  }
  activeAudioNodes = [];
  if (vocalNode) {
    try {
      vocalNode.disconnect();
    } catch {
      /* ignore */
    }
  }
  if (pitchNode) {
    try {
      pitchNode.disconnect();
    } catch {
      /* ignore */
    }
  }
  if (mediaSrc) {
    try {
      mediaSrc.disconnect();
    } catch {
      /* ignore */
    }
  }
  if (aiBusGain) {
    try {
      aiBusGain.disconnect();
    } catch {
      /* ignore */
    }
  }
}

const wantAiInst = computed(() => false);

const useAiInst = computed(() =>
  Boolean(wantAiInst.value && instReadyPlayable.value && aiAudioBuffer),
);

function stopAiBuffer() {
  if (aiSourceNode) {
    try {
      aiSourceNode.stop();
      aiSourceNode.disconnect();
    } catch {
      /* ignore */
    }
    aiSourceNode = null;
  }
}

function startAiBufferAt(offsetSec: number) {
  const el = videoEl.value;
  if (!el || !audioCtx || !aiBusGain || !aiAudioBuffer || !useAiInst.value) {
    stopAiBuffer();
    return;
  }
  if (el.paused || el.seeking) {
    stopAiBuffer();
    return;
  }
  stopAiBuffer();
  const safeOffset = Math.max(0, Math.min(Math.max(0, aiAudioBuffer.duration - 0.05), offsetSec));
  const src = audioCtx.createBufferSource();
  src.buffer = aiAudioBuffer;
  src.connect(aiBusGain);
  src.onended = () => {
    if (aiSourceNode === src) aiSourceNode = null;
  };
  src.start(0, safeOffset);
  aiSourceNode = src;
  aiPlayingOffset = safeOffset;
  aiStartedAtCtxTime = audioCtx.currentTime;
  aiLastSyncAt = performance.now();
}

function preloadInstAudio() {
  const song = currentSong.value;
  if (!song || !hasAiInst.value || aiMode.value !== "auto" || !audioCtx) return;
  if (loadedInstSongId === song.id && (aiAudioBuffer || aiBufferLoadingFor === song.id)) return;
  const targetId = song.id;
  const ctx = audioCtx;
  loadedInstSongId = targetId;
  aiBufferLoadingFor = targetId;
  instReadyPlayable.value = false;
  aiAudioBuffer = null;

  void fetch(`/api/stream/${targetId}/inst`)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    })
    .then((ab) => ctx.decodeAudioData(ab))
    .then((decoded) => {
      if (loadedInstSongId !== targetId || currentSong.value?.id !== targetId || audioCtx !== ctx) {
        return;
      }
      aiAudioBuffer = decoded;
      aiBufferLoadingFor = null;
      instReadyPlayable.value = true;
      if (wantAiInst.value) rebuildAudioGraph();
    })
    .catch(() => {
      if (aiBufferLoadingFor === targetId) aiBufferLoadingFor = null;
      if (loadedInstSongId === targetId) {
        instReadyPlayable.value = false;
        aiAudioBuffer = null;
      }
    });
}

function syncInstAudio(forcePlay = false) {
  const el = videoEl.value;
  if (!el) return;
  if (hasAiInst.value && aiMode.value === "auto" && currentSong.value && audioCtx) {
    preloadInstAudio();
  }
  if (!useAiInst.value || !currentSong.value || !aiAudioBuffer) {
    el.muted = false;
    stopAiBuffer();
    return;
  }
  el.muted = true;
  if (!el.paused || forcePlay) {
    if (!aiSourceNode) {
      startAiBufferAt(el.currentTime || 0);
    }
  } else {
    stopAiBuffer();
  }
}

function initAudioContext(el: HTMLVideoElement): boolean {
  if (audioCtx) return true;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctx) return false;
  audioCtx = new Ctx();
  audioCtx.onstatechange = () => {
    audioNeedsResume.value = audioCtx?.state === "suspended";
  };
  mediaSrc = audioCtx.createMediaElementSource(el);
  aiBusGain = audioCtx.createGain();
  aiBusGain.gain.value = 1;
  masterGain = audioCtx.createGain();
  masterGain.gain.value = Math.max(0, Math.min(3.0, volume.value / 100));
  outputLimiter = audioCtx.createDynamicsCompressor();
  outputLimiter.threshold.value = -3;
  outputLimiter.knee.value = 6;
  outputLimiter.ratio.value = 12;
  outputLimiter.attack.value = 0.001;
  outputLimiter.release.value = 0.12;
  masterGain.connect(outputLimiter);
  outputLimiter.connect(audioCtx.destination);
  el.volume = 1;
  return true;
}

function rebuildAudioGraph() {
  const el = videoEl.value;
  if (!el) return;
  // Keep native <video> pipeline untouched when in default stereo/original key mode so
  // Safari/Chrome never stall waiting on a suspended AudioContext.
  if (
    !wantAiInst.value &&
    !vocalReduce.value &&
    channel.value === "both" &&
    pitch.value === 0 &&
    volume.value <= 100 &&
    !audioCtx
  ) {
    el.muted = false;
    el.volume = Math.max(0, Math.min(1, volume.value / 100));
    stopAiBuffer();
    return;
  }
  if (!initAudioContext(el)) return;
  if (!aiBusGain && audioCtx) {
    aiBusGain = audioCtx.createGain();
    aiBusGain.gain.value = 1;
  }
  if (!mediaSrc || !masterGain) return;
  audioNeedsResume.value = audioCtx.state === "suspended";

  if (wantAiInst.value && !instReadyPlayable.value) {
    preloadInstAudio();
  }
  if (!useAiInst.value && vocalReduce.value && channel.value === "both" && vocalWorkletState === "idle") {
    ensureVocalWorklet();
  }
  if (pitch.value !== 0 && pitchWorkletState === "idle") {
    ensurePitchWorklet();
  }

  masterGain.gain.value = Math.max(0, Math.min(3.0, volume.value / 100));
  disconnectBranch();

  const dest: AudioNode =
    pitch.value !== 0 && pitchNode ? pitchNode : masterGain;
  if (pitchNode) {
    const param = pitchNode.parameters.get("semitones");
    if (param) param.value = pitch.value;
    if (dest === pitchNode) {
      pitchNode.connect(masterGain);
    }
  }
  if (vocalNode) {
    const en = vocalNode.parameters.get("enabled");
    if (en) en.value = !useAiInst.value && vocalReduce.value && channel.value === "both" ? 1 : 0;
    const dp = vocalNode.parameters.get("deep");
    if (dp) dp.value = vocalReduceLevel.value === "deep" ? 1 : 0;
  }

  if (useAiInst.value && aiBusGain) {
    // Route decoded AI instrumental AudioBuffer directly into pitch/gain pipeline while muting <video>.
    aiBusGain.connect(dest);
    syncInstAudio(false);
    return;
  }

  syncInstAudio(false);

  if (vocalReduce.value && channel.value === "both" && vocalNode) {
    // Prefer STFT Mid-Side spectral masking (suppresses centered voice + stereo vocal reverb).
    mediaSrc.connect(vocalNode);
    vocalNode.connect(dest);
  } else if (vocalReduce.value && channel.value === "both") {
    // Fallback Biquad L-R filter (160Hz-10kHz) if AudioWorklet is still loading or unavailable.
    const low = audioCtx.createBiquadFilter();
    low.type = "lowpass";
    low.frequency.value = 160;

    const midHp = audioCtx.createBiquadFilter();
    midHp.type = "highpass";
    midHp.frequency.value = 160;

    const midLp = audioCtx.createBiquadFilter();
    midLp.type = "lowpass";
    midLp.frequency.value = 9500;

    const airHp = audioCtx.createBiquadFilter();
    airHp.type = "highpass";
    airHp.frequency.value = 9500;

    const splitter = audioCtx.createChannelSplitter(2);
    const merger = audioCtx.createChannelMerger(2);
    const chL = audioCtx.createGain();
    const chR = audioCtx.createGain();
    const diffGain = audioCtx.createGain();
    chL.gain.value = 1.0;
    chR.gain.value = -1.0;
    diffGain.gain.value = 1.15;

    const lowGain = audioCtx.createGain();
    lowGain.gain.value = 1.0;

    const airGain = audioCtx.createGain();
    airGain.gain.value = 0.55;

    const limiter = audioCtx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 10;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.12;

    mediaSrc.connect(low);
    low.connect(lowGain);
    lowGain.connect(limiter);

    mediaSrc.connect(airHp);
    airHp.connect(airGain);
    airGain.connect(limiter);

    mediaSrc.connect(midHp);
    midHp.connect(midLp);
    midLp.connect(splitter);
    splitter.connect(chL, 0);
    splitter.connect(chR, 1);
    chL.connect(diffGain);
    chR.connect(diffGain);
    diffGain.connect(merger, 0, 0);
    diffGain.connect(merger, 0, 1);
    merger.connect(limiter);
    limiter.connect(dest);

    activeAudioNodes = [
      low,
      midHp,
      midLp,
      airHp,
      splitter,
      merger,
      chL,
      chR,
      diffGain,
      lowGain,
      airGain,
      limiter,
    ];
  } else if (channel.value === "L" || channel.value === "R") {
    const splitter = audioCtx.createChannelSplitter(2);
    const merger = audioCtx.createChannelMerger(2);
    const srcIdx = channel.value === "L" ? 0 : 1;
    mediaSrc.connect(splitter);
    splitter.connect(merger, srcIdx, 0);
    splitter.connect(merger, srcIdx, 1);
    merger.connect(dest);
    activeAudioNodes = [splitter, merger];
  } else {
    mediaSrc.connect(dest);
  }
}

function ensureAudioUnlocked(createIfNeeded = false) {
  if (createIfNeeded && !audioCtx && videoEl.value && initAudioContext(videoEl.value)) {
    rebuildAudioGraph();
  }
  if (audioCtx && audioCtx.state === "suspended") {
    void audioCtx
      .resume()
      .then(() => {
        audioNeedsResume.value = audioCtx?.state === "suspended";
      })
      .catch(() => {
        audioNeedsResume.value = true;
      });
  } else if (audioCtx) {
    audioNeedsResume.value = false;
  }
}

function onAnyUserGesture() {
  ensureAudioUnlocked(false);
  unlockSfxContext();
}

function hasBuiltInLyricsHint(title: string): boolean {
  return /(ktv|karaoke|卡拉ok|動態歌詞|动态歌词|歌詞版|歌词版|pinyin|拼音)/i.test(title);
}

async function loadLyricsFor(song: Song | null, manualQuery?: string) {
  lyricsLines.value = [];
  customPlainLines.value = [];
  plainStepOffset.value = 0;
  customActive.value = false;
  lyricsCandidates.value = [];
  lyricsCandIdx.value = 0;
  lyricsMatchedLabel.value = "";
  if (!manualQuery) lyricsOffset.value = 0;
  if (!song) return;
  if (!manualQuery) {
    // Auto-hide external overlay when video already has burned-in KTV/lyric captions
    // (user can still toggle it on anytime with the 词 button or phone controller).
    const autoShow = !hasBuiltInLyricsHint(song.title);
    showLyrics.value = autoShow;
    void api.setLyricsControl({ show_lyrics: autoShow, lyrics_offset: 0 }).catch(() => {});
  }
  lyricsLoading.value = true;
  try {
    const res = await api.lyrics({
      song_id: song.id,
      title: song.title,
      artist: song.artist,
      ...(manualQuery ? { q: manualQuery } : {}),
    });
    if (currentSong.value?.id === song.id) {
      lyricsCandidates.value = res.candidates ?? [];
      lyricsCandIdx.value = 0;
      if (res.synced && res.synced.length > 0) {
        lyricsLines.value = res.synced;
        customPlainLines.value = [];
      } else if (res.plain) {
        applyPlainOrCustomLyrics(res.plain, false);
      } else {
        lyricsLines.value = [];
        customPlainLines.value = [];
      }
      lyricsMatchedLabel.value = res.matched_title
        ? `${res.matched_title}${res.matched_artist ? " - " + res.matched_artist : ""}`
        : "";
    }
  } catch {
    /* ignore */
  } finally {
    lyricsLoading.value = false;
  }
}

async function startStreamPlayback(song: Song, url: string) {
  const el = videoEl.value;
  if (!el) return;
  videoErrorMsg.value = "";
  videoLoading.value = true;
  needsUserUnlock.value = false;
  endedReportedFor = null;
  loadedSongId = song.id;
  loadedInstSongId = null;
  aiBufferLoadingFor = null;
  aiAudioBuffer = null;
  instReadyPlayable.value = false;
  stopAiBuffer();
  hasAiInst.value = Boolean(song.ai_inst_path);
  streamUrl.value = url;
  try {
    vocalNode?.port.postMessage("reset");
  } catch {
    /* ignore */
  }
  teardownLeadVideo();

  rebuildAudioGraph();
  ensureAudioUnlocked();

  el.src = url;
  el.load();
  try {
    await el.play();
    paused.value = false;
    syncInstAudio(true);
    if (videoLeadSec.value > 0) void syncLeadVideo(true);
  } catch (err) {
    videoLoading.value = false;
    paused.value = true;
    const name = err instanceof Error ? err.name : "";
    if (name === "NotAllowedError") {
      needsUserUnlock.value = true;
    } else if (!videoErrorMsg.value) {
      videoErrorMsg.value = bi(
        `《${song.title}》无法播放，可点击切歌或重试`,
        `Unable to play "${song.title}". Skip or retry.`,
      );
    }
  }
  flashBanner();
}

function clearPlayback() {
  const el = videoEl.value;
  loadedSongId = null;
  loadedInstSongId = null;
  aiBufferLoadingFor = null;
  aiAudioBuffer = null;
  instReadyPlayable.value = false;
  stopAiBuffer();
  hasAiInst.value = false;
  streamUrl.value = null;
  lyricsLines.value = [];
  position.value = 0;
  duration.value = 0;
  paused.value = false;
  videoLoading.value = false;
  needsUserUnlock.value = false;
  videoErrorMsg.value = "";
  teardownLeadVideo();
  if (el) {
    el.muted = false;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
}

function flashBanner() {
  songBannerVisible.value = true;
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => {
    songBannerVisible.value = false;
  }, 4500);
}

function bumpFsControls() {
  fsControlsVisible.value = true;
  if (fsIdleTimer) clearTimeout(fsIdleTimer);
  if (isFullscreen.value && !reactionBarOpen.value) {
    fsIdleTimer = setTimeout(() => {
      if (!reactionBarOpen.value) fsControlsVisible.value = false;
    }, 3200);
  }
}

async function handleCommand(cmd: WebCmd) {
  const el = videoEl.value;
  if (cmd.action === "load") {
    const p = await api.player().catch(() => null);
    if (p?.current_song) currentSong.value = p.current_song;
    addedBy.value = p?.added_by ?? null;
    hasAiInst.value = Boolean(p?.has_ai_inst ?? p?.current_song?.ai_inst_path);
    if (p?.ai_status !== undefined) aiStatus.value = p.ai_status;
    channel.value = cmd.vocal_channel;
    vocalReduce.value = false;
    pitch.value = 0;
    videoLeadSec.value = 0;
    audioLayout.value = currentSong.value?.audio_layout ?? "unknown";
    if (p?.current_song) {
      void loadLyricsFor(p.current_song);
      await startStreamPlayback(p.current_song, cmd.stream_url);
    } else if (cmd.stream_url && videoEl.value) {
      // Idle warm-up filler playback
      currentSong.value = null;
      lyricsLines.value = [];
      streamUrl.value = cmd.stream_url;
      rebuildAudioGraph();
      ensureAudioUnlocked();
      videoEl.value.src = cmd.stream_url;
      videoEl.value.load();
      await videoEl.value.play().catch(() => {});
    }
    return;
  }
  if (cmd.action === "stop") {
    currentSong.value = null;
    clearPlayback();
    return;
  }
  if (!el) return;
  if (cmd.action === "pause") {
    if (cmd.paused) el.pause();
    else {
      ensureAudioUnlocked();
      await el.play().catch(() => {
        needsUserUnlock.value = true;
      });
    }
  } else if (cmd.action === "replay") {
    el.currentTime = 0;
    ensureAudioUnlocked();
    await el.play().catch(() => {});
    if (useAiInst.value) startAiBufferAt(0);
    if (videoLeadSec.value > 0) void syncLeadVideo(true);
  } else if (cmd.action === "seek") {
    el.currentTime = cmd.position;
    if (useAiInst.value && !el.paused) startAiBufferAt(cmd.position);
    if (videoLeadSec.value > 0) void syncLeadVideo(true);
  } else if (cmd.action === "volume") {
    volume.value = cmd.volume;
    if (cmd.volume > 100 && !audioCtx) {
      ensureAudioUnlocked(true);
    }
    if (masterGain) {
      masterGain.gain.value = Math.max(0, Math.min(3.0, cmd.volume / 100));
    } else if (videoEl.value) {
      videoEl.value.volume = Math.max(0, Math.min(1, cmd.volume / 100));
    }
  } else if (cmd.action === "channel") {
    channel.value = cmd.channel;
    if (cmd.channel !== "both") vocalReduce.value = false;
    rebuildAudioGraph();
    ensureAudioUnlocked();
  } else if (cmd.action === "vocal_reduce") {
    vocalReduce.value = cmd.vocal_reduce;
    if (cmd.vocal_reduce) channel.value = "both";
    rebuildAudioGraph();
    ensureAudioUnlocked();
  } else if (cmd.action === "pitch") {
    pitch.value = cmd.pitch;
    if (pitchNode) {
      const param = pitchNode.parameters.get("semitones");
      if (param) param.value = cmd.pitch;
    }
    rebuildAudioGraph();
    ensureAudioUnlocked();
  } else if (cmd.action === "lyrics") {
    if (typeof cmd.show_lyrics === "boolean") showLyrics.value = cmd.show_lyrics;
    if (typeof cmd.lyrics_offset === "number") lyricsOffset.value = cmd.lyrics_offset;
    if (typeof cmd.custom_text === "string" && cmd.custom_text.trim()) {
      showLyrics.value = true;
      applyPlainOrCustomLyrics(cmd.custom_text, true);
    } else if (cmd.clear_custom) {
      customActive.value = false;
      plainStepOffset.value = 0;
      if (lyricsCandidates.value.length > 0) {
        applyCandidateAt(lyricsCandIdx.value);
      } else if (currentSong.value) {
        void loadLyricsFor(currentSong.value);
      }
    } else if (cmd.query && currentSong.value) {
      showLyrics.value = true;
      void loadLyricsFor(currentSong.value, cmd.query);
    } else if (
      typeof cmd.candidate_index === "number" &&
      lyricsCandidates.value.length > 0
    ) {
      showLyrics.value = true;
      applyCandidateAt(cmd.candidate_index);
    } else if (typeof cmd.plain_step === "number" && customPlainLines.value.length > 0) {
      plainStepOffset.value += cmd.plain_step;
    }
  } else if (cmd.action === "video_lead") {
    if (cmd.video_lead !== videoLeadSec.value) {
      videoLeadSec.value = cmd.video_lead;
      void syncLeadVideo(true);
    }
  } else if (cmd.action === "fullscreen") {
    await setFullscreen(cmd.fullscreen);
  }
}

async function syncInitialState() {
  try {
    const [p, q, qr] = await Promise.all([
      api.player(),
      api.listQueue(),
      api.qr().catch(() => null),
    ]);
    queueItems.value = q.items ?? [];
    if (qr) qrDataUrl.value = qr.qr_data_url;
    if (typeof p.volume === "number" && p.volume > 0) volume.value = Math.round(p.volume);
    if (p.vocal_channel) channel.value = p.vocal_channel;
    if (typeof p.pitch === "number") pitch.value = p.pitch;
    if (typeof p.vocal_reduce === "boolean") vocalReduce.value = p.vocal_reduce;
    if (typeof p.show_lyrics === "boolean") showLyrics.value = p.show_lyrics;
    if (typeof p.lyrics_offset === "number") lyricsOffset.value = p.lyrics_offset;
    if (typeof p.video_lead === "number") videoLeadSec.value = p.video_lead;
    if (p.added_by !== undefined) addedBy.value = p.added_by ?? null;
    if (typeof p.auto_accompaniment === "boolean") autoAccompaniment.value = p.auto_accompaniment;
    if (typeof p.idle_filler === "boolean") idleFiller.value = p.idle_filler;
    if (p.ai_mode === "auto" || p.ai_mode === "realtime") aiMode.value = p.ai_mode;
    if (p.vocal_reduce_level === "gentle" || p.vocal_reduce_level === "deep") {
      vocalReduceLevel.value = p.vocal_reduce_level;
    }
    if (typeof p.is_online === "boolean") isOnline.value = p.is_online;
    if (typeof p.has_ai_inst === "boolean") hasAiInst.value = p.has_ai_inst;
    if (p.ai_status !== undefined) aiStatus.value = p.ai_status;
    if (p.audio_layout) audioLayout.value = p.audio_layout;
    else if (p.current_song?.audio_layout) audioLayout.value = p.current_song.audio_layout;
    currentSong.value = p.current_song;
    if (p.current_song && p.stream_url && loadedSongId !== p.current_song.id) {
      await loadLyricsFor(p.current_song);
      const ls = await api.lyricsState().catch(() => null);
      if (ls && ls.song_id === p.current_song.id) {
        if (ls.custom_active && ls.custom_text) {
          applyPlainOrCustomLyrics(ls.custom_text, true);
        } else if (ls.candidate_index > 0 && lyricsCandidates.value.length > ls.candidate_index) {
          applyCandidateAt(ls.candidate_index);
        }
      }
      await startStreamPlayback(p.current_song, p.stream_url);
    }
  } catch {
    /* ignore */
  }
}

async function refreshQueue() {
  try {
    const q = await api.listQueue();
    queueItems.value = q.items ?? [];
  } catch {
    /* ignore */
  }
}

function teardownLeadVideo() {
  leadVideoReady.value = false;
  leadLoadedUrl = null;
  const lv = leadVideoEl.value;
  if (lv) {
    lv.pause();
    lv.removeAttribute("src");
    lv.load();
  }
}

async function syncLeadVideo(forceSeek = false) {
  if (videoLeadSec.value <= 0 || !streamUrl.value || !currentSong.value) {
    teardownLeadVideo();
    return;
  }
  await nextTick();
  const main = videoEl.value;
  const lv = leadVideoEl.value;
  if (!main || !lv) return;

  if (leadLoadedUrl !== streamUrl.value || !lv.getAttribute("src")) {
    leadVideoReady.value = false;
    leadLoadedUrl = streamUrl.value;
    lv.muted = true;
    lv.src = streamUrl.value;
    lv.load();
  }

  const dur =
    Number.isFinite(main.duration) && main.duration > 0
      ? main.duration
      : Number.isFinite(lv.duration) && lv.duration > 0
        ? lv.duration
        : Infinity;
  const rawTarget = (main.currentTime || 0) + videoLeadSec.value;
  const atEnd = Number.isFinite(dur) && rawTarget >= dur - 0.08;
  const target = Number.isFinite(dur) ? Math.min(Math.max(0, dur - 0.05), rawTarget) : rawTarget;

  if (lv.readyState >= 1) {
    const diff = target - (lv.currentTime || 0);
    if (forceSeek || Math.abs(diff) > 0.45) {
      lv.playbackRate = 1;
      lv.currentTime = target;
    }
  }

  if (main.paused || atEnd) {
    lv.pause();
  } else if (lv.paused) {
    void lv.play().catch(() => {});
  }
}

function onLeadLoadedMetadata() {
  void syncLeadVideo(true);
}

function onLeadVideoReady() {
  const main = videoEl.value;
  const lv = leadVideoEl.value;
  if (!main || !lv || videoLeadSec.value <= 0 || lv.seeking) return;
  const dur =
    Number.isFinite(main.duration) && main.duration > 0 ? main.duration : Infinity;
  const rawTarget = (main.currentTime || 0) + videoLeadSec.value;
  const clampedTarget = Number.isFinite(dur)
    ? Math.min(Math.max(0, dur - 0.05), rawTarget)
    : rawTarget;
  if (Math.abs((lv.currentTime || 0) - clampedTarget) > 0.8 && lv.readyState >= 1) {
    lv.currentTime = clampedTarget;
    return;
  }
  leadVideoReady.value = true;
  if (!main.paused && lv.paused && rawTarget < dur - 0.08) {
    void lv.play().catch(() => {});
  }
}

function onTimeUpdate() {
  const el = videoEl.value;
  if (!el) return;
  position.value = el.currentTime || 0;
  duration.value = Number.isFinite(el.duration) ? el.duration : 0;
  if (videoLeadSec.value > 0 && leadVideoEl.value && !el.paused && !el.seeking) {
    const lv = leadVideoEl.value;
    if (lv.readyState >= 2 && !lv.seeking) {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Infinity;
      const rawTarget = (el.currentTime || 0) + videoLeadSec.value;
      if (Number.isFinite(dur) && rawTarget >= dur - 0.08) {
        if (!lv.paused) lv.pause();
      } else {
        if (lv.paused) void lv.play().catch(() => {});
        const diff = rawTarget - (lv.currentTime || 0);
        if (Math.abs(diff) > 0.45) {
          lv.playbackRate = 1;
          lv.currentTime = rawTarget;
        } else if (Math.abs(diff) > 0.06) {
          lv.playbackRate = Math.max(0.92, Math.min(1.08, 1 + diff * 0.25));
        } else if (lv.playbackRate !== 1) {
          lv.playbackRate = 1;
        }
      }
    }
  }
  if (useAiInst.value && audioCtx && aiAudioBuffer && !el.paused && !el.seeking) {
    const expectedPos = aiPlayingOffset + (audioCtx.currentTime - aiStartedAtCtxTime);
    if (!aiSourceNode || (Math.abs(expectedPos - position.value) > 0.25 && performance.now() - aiLastSyncAt > 1000)) {
      startAiBufferAt(position.value);
    }
  }
}

function onSeeked() {
  if (videoLeadSec.value > 0) {
    void syncLeadVideo(true);
  }
  if (useAiInst.value && videoEl.value && !videoEl.value.paused) {
    startAiBufferAt(videoEl.value.currentTime || 0);
  }
}

function onPlay() {
  paused.value = false;
  needsUserUnlock.value = false;
  if (videoLeadSec.value > 0) {
    void syncLeadVideo(true);
  }
  if (useAiInst.value && videoEl.value) {
    startAiBufferAt(videoEl.value.currentTime || 0);
  }
}

function onCanPlay() {
  videoLoading.value = false;
}

function onWaiting() {
  videoLoading.value = true;
  stopAiBuffer();
}

function onPause() {
  paused.value = true;
  if (leadVideoEl.value) {
    leadVideoEl.value.pause();
  }
  stopAiBuffer();
}

async function onEnded() {
  if (!currentSong.value) return;
  const sid = currentSong.value.id;
  if (endedReportedFor === sid) return;
  endedReportedFor = sid;
  await api.reportWebEnded(sid).catch(() => {});
}

function onVideoError() {
  if (!currentSong.value) return;
  videoLoading.value = false;
  videoErrorMsg.value = `《${currentSong.value.title}》加载受阻，可点击切歌或重试`;
}

async function unlockAndPlay() {
  const el = videoEl.value;
  if (!el) return;
  ensureAudioUnlocked(true);
  rebuildAudioGraph();
  try {
    await el.play();
    if (useAiInst.value) startAiBufferAt(el.currentTime || 0);
    needsUserUnlock.value = false;
    audioNeedsResume.value = audioCtx?.state === "suspended";
    videoLoading.value = false;
    paused.value = false;
  } catch {
    /* ignore */
  }
}

async function togglePause() {
  const el = videoEl.value;
  if (!el || !currentSong.value) return;
  ensureAudioUnlocked(false);
  await api.pause(!paused.value);
}

async function doReplay() {
  if (!currentSong.value) return;
  ensureAudioUnlocked(false);
  await api.replay();
}

async function doSkip() {
  await api.skip();
}

async function doToggleVocal() {
  if (!currentSong.value) return;
  // Unlock Web Audio synchronously inside the click gesture before awaiting API/WS
  ensureAudioUnlocked(true);
  await api.toggleVocal();
}

async function setAudioChannel(ch: "L" | "R" | "both") {
  if (!currentSong.value) return;
  ensureAudioUnlocked(true);
  await api.setChannel(ch);
}

async function doPitch(delta: number) {
  if (!currentSong.value) return;
  ensureAudioUnlocked(true);
  const next = Math.max(-6, Math.min(6, pitch.value + delta));
  await api.setPitch({ pitch: next });
}

async function doResetPitch() {
  if (!currentSong.value || pitch.value === 0) return;
  ensureAudioUnlocked(true);
  await api.setPitch({ pitch: 0 });
}

async function doToggleLyrics() {
  const next = !showLyrics.value;
  showLyrics.value = next;
  await api.setLyricsControl({ show_lyrics: next }).catch(() => {});
}

async function doLyricsOffset(delta: number) {
  const next = Math.max(-30, Math.min(30, Math.round((lyricsOffset.value + delta) * 10) / 10));
  lyricsOffset.value = next;
  await api.setLyricsControl({ lyrics_offset: next }).catch(() => {});
}

async function doResetLyricsOffset() {
  lyricsOffset.value = 0;
  await api.setLyricsControl({ lyrics_offset: 0 }).catch(() => {});
}

async function doVideoLead(delta: number) {
  const next = Math.max(0, Math.min(4, Math.round((videoLeadSec.value + delta) * 10) / 10));
  videoLeadSec.value = next;
  if (next > 0) void syncLeadVideo(true);
  else teardownLeadVideo();
  await api.setVideoLead({ video_lead: next }).catch(() => {});
}

async function doResetVideoLead() {
  videoLeadSec.value = 0;
  teardownLeadVideo();
  await api.setVideoLead({ video_lead: 0 }).catch(() => {});
}

async function doCycleLyricsCandidate() {
  if (lyricsCandidates.value.length <= 1) return;
  const nextIdx = (lyricsCandIdx.value + 1) % lyricsCandidates.value.length;
  applyCandidateAt(nextIdx);
  showLyrics.value = true;
  await api.setLyricsControl({ show_lyrics: true, candidate_index: nextIdx }).catch(() => {});
}

async function doManualLyricsSearch() {
  const q = lyricsQuery.value.trim();
  if (!q || !currentSong.value) return;
  showLyrics.value = true;
  lyricsSearchOpen.value = false;
  await loadLyricsFor(currentSong.value, q);
  await api.setLyricsControl({ show_lyrics: true, lyrics_offset: 0 }).catch(() => {});
}

async function onSeekClick(ev: MouseEvent) {
  const el = videoEl.value;
  if (!el || !duration.value) return;
  const bar = ev.currentTarget as HTMLElement;
  const rect = bar.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
  const target = ratio * duration.value;
  el.currentTime = target;
  position.value = target;
  await api.seek(target).catch(() => {});
}

let volTimer: ReturnType<typeof setTimeout> | null = null;
function onVolumeInput() {
  if (volume.value > 100 && !audioCtx) {
    ensureAudioUnlocked(true);
  }
  if (masterGain) {
    masterGain.gain.value = Math.max(0, Math.min(3.0, volume.value / 100));
  } else if (videoEl.value) {
    videoEl.value.volume = Math.max(0, Math.min(1, volume.value / 100));
  }
  if (volTimer) clearTimeout(volTimer);
  volTimer = setTimeout(() => {
    void api.setVolume(volume.value).catch(() => {});
  }, 80);
}

async function setFullscreen(on: boolean) {
  const el = stageRef.value;
  if (!el) return;
  try {
    if (on && !document.fullscreenElement) {
      await el.requestFullscreen();
    } else if (!on && document.fullscreenElement) {
      await document.exitFullscreen();
    }
  } catch {
    /* ignore */
  }
}

function onFullscreenChange() {
  isFullscreen.value = Boolean(document.fullscreenElement);
  bumpFsControls();
}

function onKeyDown(e: KeyboardEvent) {
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return;
  if (e.code === "Space") {
    e.preventDefault();
    void togglePause();
  } else if (e.key === "f" || e.key === "F") {
    void setFullscreen(!isFullscreen.value);
  } else if (e.key === "n" || e.key === "N") {
    void doSkip();
  } else if (e.key === "v" || e.key === "V") {
    void doToggleVocal();
  } else if (e.key === "l" || e.key === "L") {
    showLyrics.value = !showLyrics.value;
  } else if (e.key === "q" || e.key === "Q") {
    showFsQr.value = !showFsQr.value;
  }
}

const activeLyricIdx = computed(() => {
  const lines = lyricsLines.value;
  if (lines.length === 0) return -1;
  const t = position.value + lyricsOffset.value;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= t) idx = i;
    else break;
  }
  return idx;
});

const currentLyricText = computed(() => {
  if (lyricsLines.value.length === 0) return "";
  if (activeLyricIdx.value < 0) {
    return `${bi("♪ 前奏中 · 首句：", "♪ Intro · Next: ")}${lyricsLines.value[0].text}`;
  }
  return lyricsLines.value[activeLyricIdx.value].text;
});
const nextLyricText = computed(() => {
  if (lyricsLines.value.length === 0) return "";
  if (activeLyricIdx.value < 0) {
    return lyricsLines.value[1]?.text ?? "";
  }
  const next = activeLyricIdx.value + 1;
  return next >= 0 && next < lyricsLines.value.length
    ? lyricsLines.value[next].text
    : "";
});

const activePlainIdx = computed(() => {
  const lines = customPlainLines.value;
  if (lines.length === 0) return -1;
  const dur = duration.value > 20 ? duration.value : Math.max(60, lines.length * 4);
  const effectiveTime = Math.max(0, position.value + lyricsOffset.value - 6);
  const span = Math.max(10, dur - 12);
  const autoIdx = Math.floor((effectiveTime / span) * lines.length);
  return Math.max(0, Math.min(lines.length - 1, autoIdx + plainStepOffset.value));
});

const visiblePlainWindow = computed(() => {
  const lines = customPlainLines.value;
  if (lines.length === 0) return [];
  const cur = Math.max(0, activePlainIdx.value);
  const start = Math.max(0, cur - 1);
  const end = Math.min(lines.length, start + 5);
  return lines.slice(start, end).map((text, offset) => ({
    idx: start + offset,
    text,
    active: start + offset === cur,
  }));
});

const nextSong = computed(() => {
  if (queueItems.value.length < 2) return null;
  return queueItems.value.find((i) => !i.is_current) ?? null;
});

const progressPct = computed(() =>
  duration.value > 0
    ? Math.min(100, (position.value / duration.value) * 100)
    : 0,
);

const vocalActive = computed(() => {
  if (!currentSong.value) return false;
  if (audioLayout.value === "dual-L" || audioLayout.value === "dual-R") {
    const accCh = audioLayout.value === "dual-R" ? "L" : "R";
    return channel.value === accCh;
  }
  if (isOnline.value) return vocalReduce.value;
  return channel.value !== currentSong.value.vocal_channel;
});

const vocalLabel = computed(() => {
  if (!currentSong.value) return bi("原唱/伴奏", "Vocals / Inst");
  if (audioLayout.value === "dual-L" || audioLayout.value === "dual-R") {
    return vocalActive.value
      ? bi("伴唱中 (点回原唱)", "Inst Active (Tap for Vocals)")
      : bi("原唱 (切伴唱)", "Vocals (Tap for Inst)");
  }
  if (isOnline.value) {
    return vocalReduce.value
      ? bi("⚡ 实时消音中 (点回原唱)", "⚡ Vocal Cut On (Tap for Orig)")
      : bi("原唱 (⚡开实时消音)", "Original (⚡Cut Vocals)");
  }
  return channel.value === currentSong.value.vocal_channel
    ? bi("原唱 (切伴唱)", "Vocals (Tap for Inst)")
    : bi("伴唱 (切原唱)", "Inst (Tap for Vocals)");
});

function fmtTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "0:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

watch(currentSong, (s, prev) => {
  if (!s && prev) clearPlayback();
});

onMounted(async () => {
  document.addEventListener("fullscreenchange", onFullscreenChange);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("pointerdown", onAnyUserGesture, { capture: true, passive: true });
  window.addEventListener("keydown", onAnyUserGesture, { capture: true, passive: true });

  unsubWs = onWs((msg) => {
    if (msg.type === "web.command") {
      void handleCommand(msg.payload as WebCmd);
    } else if (msg.type === "queue.updated") {
      void refreshQueue();
    } else if (msg.type === "player.reaction") {
      spawnReaction(msg.payload);
    } else if (msg.type === "player.danmaku") {
      spawnDanmaku(msg.payload);
    } else if (msg.type === "player.score") {
      showScoreCard(msg.payload);
    } else if (msg.type === "ai.status") {
      aiStatus.value = msg.payload;
    } else if (msg.type === "ai.progress") {
      if (aiStatus.value) {
        aiStatus.value = {
          ...aiStatus.value,
          active_song_id: msg.payload.song_id,
          active_progress: msg.payload.progress,
        };
      }
    } else if (msg.type === "ai.ready") {
      if (currentSong.value?.id === msg.payload.song_id) {
        hasAiInst.value = true;
        if (audioCtx) preloadInstAudio();
        else if (wantAiInst.value) rebuildAudioGraph();
      }
    } else if (msg.type === "player.state") {
      const p = msg.payload as {
        current_song?: Song | null;
        paused?: boolean;
        vocal_channel?: "L" | "R" | "both";
        pitch?: number;
        vocal_reduce?: boolean;
        show_lyrics?: boolean;
        lyrics_offset?: number;
        video_lead?: number;
        added_by?: string | null;
        auto_accompaniment?: boolean;
        idle_filler?: boolean;
        ai_mode?: "auto" | "realtime";
        vocal_reduce_level?: "gentle" | "deep";
        is_online?: boolean;
        audio_layout?: "unknown" | "stereo" | "dual-L" | "dual-R";
        has_ai_inst?: boolean;
        ai_status?: AiStatus | null;
      };
      if (p.current_song !== undefined) currentSong.value = p.current_song;
      if (typeof p.paused === "boolean") paused.value = p.paused;
      if (p.vocal_channel) channel.value = p.vocal_channel;
      if (typeof p.pitch === "number") pitch.value = p.pitch;
      if (typeof p.vocal_reduce === "boolean") vocalReduce.value = p.vocal_reduce;
      if (typeof p.show_lyrics === "boolean") showLyrics.value = p.show_lyrics;
      if (typeof p.lyrics_offset === "number") lyricsOffset.value = p.lyrics_offset;
      if (typeof p.video_lead === "number" && p.video_lead !== videoLeadSec.value) {
        videoLeadSec.value = p.video_lead;
        void syncLeadVideo(true);
      }
      if (p.added_by !== undefined) addedBy.value = p.added_by ?? null;
      if (typeof p.auto_accompaniment === "boolean") autoAccompaniment.value = p.auto_accompaniment;
      if (typeof p.idle_filler === "boolean") idleFiller.value = p.idle_filler;
      if (p.ai_mode === "auto" || p.ai_mode === "realtime") {
        const modeChanged = p.ai_mode !== aiMode.value;
        aiMode.value = p.ai_mode;
        if (modeChanged) rebuildAudioGraph();
      }
      if (p.vocal_reduce_level === "gentle" || p.vocal_reduce_level === "deep") {
        vocalReduceLevel.value = p.vocal_reduce_level;
        if (vocalNode) {
          const dp = vocalNode.parameters.get("deep");
          if (dp) dp.value = p.vocal_reduce_level === "deep" ? 1 : 0;
        }
      }
      if (typeof p.is_online === "boolean") isOnline.value = p.is_online;
      if (p.audio_layout) audioLayout.value = p.audio_layout;
      if (typeof p.has_ai_inst === "boolean") {
        hasAiInst.value = p.has_ai_inst;
        if (p.has_ai_inst && aiMode.value === "auto" && audioCtx) preloadInstAudio();
      }
      if (p.ai_status !== undefined) aiStatus.value = p.ai_status;
    }
  });

  await syncInitialState();

  watch(wsStatus, (status, prev) => {
    if (status === "open" && prev && prev !== "open") {
      void syncInitialState();
    }
  });

  progressTimer = setInterval(() => {
    if (!currentSong.value) return;
    void api
      .reportWebProgress({
        song_id: currentSong.value.id,
        position: position.value,
        duration: duration.value,
        paused: paused.value,
      })
      .catch(() => {});
  }, 1000);
});

onUnmounted(() => {
  document.removeEventListener("fullscreenchange", onFullscreenChange);
  window.removeEventListener("keydown", onKeyDown);
  window.removeEventListener("pointerdown", onAnyUserGesture, { capture: true });
  window.removeEventListener("keydown", onAnyUserGesture, { capture: true });
  unsubWs?.();
  if (progressTimer) clearInterval(progressTimer);
  if (fsIdleTimer) clearTimeout(fsIdleTimer);
  if (bannerTimer) clearTimeout(bannerTimer);
  disconnectBranch();
  if (audioCtx) {
    void audioCtx.close().catch(() => {});
    audioCtx = null;
  }
});
</script>

<template>
  <div
    class="h-full p-4 grid gap-4 min-h-0"
    :style="{
      gridTemplateColumns: sidebarOpen ? '1fr 312px' : '1fr',
    }"
  >
    <!-- LEFT: Embedded Theater Video Stage + External Console Dock Below -->
    <div class="flex flex-col gap-3 min-h-0 min-w-0">
      <!-- Video Stage (unobstructed MV) -->
      <section
        ref="stageRef"
        class="relative flex-1 min-h-0 rounded-2xl overflow-hidden bg-black ring-1 ring-white/10 shadow-deep flex items-center justify-center group"
        @mousemove="bumpFsControls"
        @click="bumpFsControls"
      >
        <video
          ref="videoEl"
          class="w-full h-full object-contain"
          playsinline
          preload="auto"
          @timeupdate="onTimeUpdate"
          @seeked="onSeeked"
          @canplay="onCanPlay"
          @waiting="onWaiting"
          @ended="onEnded"
          @play="onPlay"
          @playing="onPlay"
          @pause="onPause"
          @error="onVideoError"
        ></video>

        <!-- Muted visual-only overlay video leading ahead by videoLeadSec without ever touching audio -->
        <video
          v-if="videoLeadSec > 0 && streamUrl && currentSong"
          ref="leadVideoEl"
          class="pointer-events-none absolute inset-0 w-full h-full object-contain bg-black transition-opacity duration-150"
          :class="leadVideoReady ? 'opacity-100' : 'opacity-0'"
          muted
          playsinline
          preload="auto"
          @loadedmetadata="onLeadLoadedMetadata"
          @seeked="onLeadVideoReady"
          @canplay="onLeadVideoReady"
          @playing="onLeadVideoReady"
        ></video>

        <!-- Buffering indicator -->
        <div
          v-if="currentSong && videoLoading && !needsUserUnlock && !videoErrorMsg"
          class="pointer-events-none absolute inset-0 grid place-items-center z-10"
        >
          <div
            class="px-4 py-2 rounded-full text-xs text-white/85 backdrop-blur-md"
            style="background: rgba(10,10,18,0.72); border: 1px solid rgba(255,255,255,0.12)"
          >
            {{ bi("正在缓冲视频...", "Buffering video...") }}
          </div>
        </div>

        <!-- Idle Screen (when nothing and no warm-up MV is playing) -->
        <div
          v-if="!currentSong && !streamUrl"
          class="absolute inset-0 flex flex-col items-center justify-center text-center p-8"
          style="
            background: radial-gradient(circle at center, rgba(139,92,246,0.16), rgba(8,8,16,0.96) 70%);
          "
        >
          <div class="relative w-24 h-24 mb-5">
            <div
              class="absolute inset-0 rounded-full animate-spin-slow"
              style="
                background:
                  repeating-radial-gradient(circle, rgba(255,255,255,0.05) 0 1px, transparent 1px 4px),
                  radial-gradient(circle at center, #1f1b38 34%, #090912 100%);
                box-shadow: 0 0 36px rgba(255,46,107,0.28);
              "
            ></div>
            <div
              class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full"
              style="background: linear-gradient(135deg, #ff2e6b, #d946ef)"
            ></div>
          </div>
          <h2 class="text-2xl font-bold tracking-tight">{{ bi("准备开唱", "Ready to Sing") }}</h2>
          <p class="text-sm text-white/55 mt-2 max-w-md">
            {{ bi("用手机扫描右侧二维码点歌，或在右侧“直接搜歌”里选一首新歌开始播放", "Scan the QR code on the right with your phone, or pick a song from Search.") }}
          </p>
        </div>

        <!-- Idle warm-up pill -->
        <div
          v-if="!currentSong && streamUrl"
          class="pointer-events-none absolute top-4 left-4 px-3.5 py-1.5 rounded-full text-xs text-white/85 backdrop-blur-md z-10"
          style="background: rgba(10,10,18,0.65); border: 1px solid rgba(255,255,255,0.12)"
        >
          🎵 {{ bi("暖场轮播中 · 手机点歌立即开唱", "Idle Radio · Queue any song to start") }}
        </div>

        <!-- Subtle top-left song banner (auto-fades out so video stays clear) -->
        <div
          v-if="currentSong"
          class="pointer-events-none absolute top-4 left-4 max-w-[65%] px-4 py-2 rounded-2xl backdrop-blur-md transition-opacity duration-500"
          :class="
            songBannerVisible || (isFullscreen && fsControlsVisible)
              ? 'opacity-100'
              : 'opacity-0'
          "
          style="background: rgba(10,10,18,0.68); border: 1px solid rgba(255,255,255,0.12)"
        >
          <div class="text-sm font-semibold truncate flex items-center gap-2">
            <span class="truncate">{{ bi("正在唱：", "Now Playing: ") }}{{ currentSong.title }}</span>
            <span
              v-if="addedBy && !addedBy.startsWith('c-')"
              class="text-[11px] px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-200 border border-cyan-400/35 shrink-0"
            >
              {{ addedBy }}{{ bi(" 点", "") }}
            </span>
          </div>
          <div v-if="nextSong" class="text-xs text-white/60 truncate">
            {{ bi("下一首：", "Up Next: ") }}{{ nextSong.song.title }}<span v-if="nextSong.added_by && !nextSong.added_by.startsWith('c-')">（{{ nextSong.added_by }}）</span>
          </div>
        </div>

        <!-- Top-only flying danmaku bullets (never cover center MV or bottom lyrics) -->
        <div class="pointer-events-none absolute inset-0 overflow-hidden z-20">
          <div
            v-for="d in danmakus"
            :key="d.id"
            class="absolute whitespace-nowrap font-bold text-lg md:text-xl ktv-danmaku-fly"
            :style="{
              top: d.topPct + '%',
              color: d.color,
              animationDuration: d.durationMs + 'ms',
              textShadow: '0 2px 8px rgba(0,0,0,0.95)',
            }"
          >
            <span v-if="d.sender" class="text-sm opacity-80 mr-1">[{{ d.sender }}]</span>{{ d.text }}
          </div>
        </div>

        <!-- End-of-song celebratory KTV score card -->
        <div
          v-if="scoreOverlay"
          class="pointer-events-none absolute inset-0 grid place-items-center z-30"
        >
          <div
            class="px-8 py-6 rounded-3xl backdrop-blur-xl text-center shadow-glow ktv-toast-pop max-w-sm"
            style="
              background: linear-gradient(145deg, rgba(20,16,42,0.92), rgba(45,16,58,0.92));
              border: 1px solid rgba(255,255,255,0.22);
            "
          >
            <div class="text-xs uppercase tracking-widest text-amber-300/90 font-semibold">
              {{ bi("演唱评分", "Performance Score") }}
            </div>
            <div class="text-5xl font-black tracking-tight mt-1 text-gradient-brand">
              {{ scoreOverlay.rank }} · {{ scoreOverlay.score }}{{ bi("分", " pts") }}
            </div>
            <div class="text-sm font-semibold text-white mt-2 truncate">
              {{ scoreOverlay.title }}
            </div>
            <div class="text-xs text-cyan-200 mt-1">
              <span v-if="scoreOverlay.singer">{{ scoreOverlay.singer }} · </span>{{ scoreOverlay.comment }}
            </div>
          </div>
        </div>

        <!-- Crowd reaction celebration: 60fps canvas fireworks/confetti + ambient edge pulse + combo counter -->
        <div
          class="pointer-events-none absolute inset-0 overflow-hidden z-20 transition-shadow duration-300"
          :style="reactionEdgeGlow ? { boxShadow: reactionEdgeGlow } : undefined"
        >
          <ReactionFxCanvas ref="fxCanvasRef" />

          <div
            v-if="reactionCombo && reactionCombo.count >= 2"
            :key="reactionCombo.key"
            class="absolute left-6 top-16 flex items-center gap-2.5 px-4 py-2 rounded-2xl backdrop-blur-md shadow-glow ktv-combo-pop"
            style="
              background: linear-gradient(135deg, rgba(255,46,107,0.86), rgba(245,158,11,0.86));
              border: 1px solid rgba(255,255,255,0.35);
            "
          >
            <span class="text-2xl leading-none">{{ reactionCombo.emoji }}</span>
            <span class="font-black italic tracking-tight text-white text-xl md:text-2xl drop-shadow">
              x{{ reactionCombo.count }}
            </span>
            <span class="text-xs font-bold text-amber-100 uppercase tracking-wider">
              {{ reactionCombo.count >= 8 ? bi("超神氛围!!", "LEGENDARY!!") : reactionCombo.count >= 5 ? bi("全场狂热!", "ON FIRE!") : bi("连击!", "COMBO!") }}
            </span>
          </div>

          <div
            v-if="reactionToasts.length"
            class="absolute right-4 flex flex-col items-end gap-2 transition-all"
            :class="isFullscreen && showFsQr ? 'top-44' : 'top-4'"
          >
            <div
              v-for="t in reactionToasts"
              :key="t.id"
              class="px-4 py-2 rounded-full backdrop-blur-md text-sm font-semibold text-white shadow-glow flex items-center gap-2 ktv-toast-pop"
              style="
                background: linear-gradient(135deg, rgba(255,46,107,0.85), rgba(139,92,246,0.85));
                border: 1px solid rgba(255,255,255,0.28);
              "
            >
              <span class="text-xl leading-none">{{ t.emoji }}</span>
              <span>{{ t.label }}！</span>
            </div>
          </div>
        </div>

        <!-- Top-right QR badge in Fullscreen mode (sofa-scannable) -->
        <div
          v-if="isFullscreen && showFsQr && qrDataUrl"
          class="absolute top-4 right-4 p-2.5 rounded-2xl backdrop-blur-md text-center shadow-deep transition-opacity duration-300"
          style="background: rgba(10,10,18,0.72); border: 1px solid rgba(255,255,255,0.14)"
        >
          <img
            :src="qrDataUrl"
            class="w-32 h-32 md:w-36 md:h-36 rounded-xl bg-white p-1.5 block"
          />
          <div class="text-xs font-medium text-white/85 mt-1.5">{{ bi("扫码点歌", "Scan to Sing") }}</div>
        </div>

        <!-- Synced Lyrics / Custom Teleprompter Overlay (bottom safe area, unobstructed) -->
        <div
          v-if="currentSong && showLyrics && (currentLyricText || visiblePlainWindow.length > 0 || !lyricsLoading)"
          class="pointer-events-none absolute left-4 right-4 text-center transition-all duration-300 z-10"
          :class="isFullscreen && (fsControlsVisible || reactionBarOpen) ? 'bottom-40' : 'bottom-6'"
        >
          <div
            v-if="currentLyricText"
            class="inline-block max-w-[92%] px-6 py-3 rounded-2xl"
            style="background: rgba(5,5,12,0.62); backdrop-filter: blur(8px)"
          >
            <div
              class="font-bold tracking-wide leading-snug text-white"
              :class="isFullscreen ? 'text-4xl md:text-5xl lg:text-6xl' : 'text-2xl md:text-3xl lg:text-4xl'"
              style="text-shadow: 0 3px 14px rgba(0,0,0,0.96), 0 0 22px rgba(34,211,238,0.5)"
            >
              {{ currentLyricText }}
            </div>
            <div
              v-if="nextLyricText"
              class="text-white/75 mt-1.5 font-medium"
              :class="isFullscreen ? 'text-xl md:text-2xl' : 'text-base md:text-lg'"
              style="text-shadow: 0 2px 8px rgba(0,0,0,0.95)"
            >
              {{ nextLyricText }}
            </div>
          </div>
          <div
            v-else-if="visiblePlainWindow.length > 0"
            class="inline-block max-w-[92%] px-6 py-3.5 rounded-2xl space-y-1.5"
            style="background: rgba(5,5,12,0.72); backdrop-filter: blur(10px); border: 1px solid rgba(255,255,255,0.12)"
          >
            <div class="text-[11px] font-medium text-cyan-300/80 mb-1">
              {{ customActive ? bi("📝 手机投屏提词板", "📝 Cast Lyrics") : bi("📄 纯文本歌词提词", "📄 Plain Lyrics") }} · {{ activePlainIdx + 1 }}/{{ customPlainLines.length }}
            </div>
            <div
              v-for="row in visiblePlainWindow"
              :key="row.idx"
              class="leading-snug transition-all"
              :class="
                row.active
                  ? isFullscreen
                    ? 'font-bold text-3xl md:text-4xl text-white'
                    : 'font-bold text-xl md:text-2xl text-white'
                  : isFullscreen
                    ? 'text-lg md:text-xl text-white/60'
                    : 'text-sm md:text-base text-white/60'
              "
              :style="row.active ? 'text-shadow: 0 3px 14px rgba(0,0,0,0.96), 0 0 20px rgba(34,211,238,0.5)' : 'text-shadow: 0 2px 8px rgba(0,0,0,0.9)'"
            >
              {{ row.text }}
            </div>
          </div>
          <div
            v-else
            class="inline-block px-3.5 py-1 rounded-full text-xs text-white/65"
            style="background: rgba(5,5,12,0.55)"
          >
            {{ bi("暂无匹配时间轴歌词（可用手机搜词或贴歌词投屏）", "No synced lyrics found (use phone remote to search or paste)") }}
          </div>
        </div>

        <!-- Autoplay / AudioContext unlock button if browser blocked unmuted audio -->
        <div
          v-if="currentSong && (needsUserUnlock || audioNeedsResume)"
          class="absolute inset-0 bg-black/65 backdrop-blur-sm flex flex-col items-center justify-center gap-3 p-6 text-center z-20 cursor-pointer"
          @click="unlockAndPlay"
        >
          <button
            type="button"
            class="btn-primary px-7 py-3.5 text-base font-semibold shadow-glow"
            @click.stop="unlockAndPlay"
          >
            {{
              needsUserUnlock
                ? bi(`▶ 点击解锁声音并播放《${currentSong.title}》`, `▶ Click to Unlock Audio & Play "${currentSong.title}"`)
                : bi("🔊 浏览器暂停了音频，点击恢复声音", "🔊 Browser paused audio — click to resume")
            }}
          </button>
          <p class="text-xs text-white/60 max-w-md leading-relaxed">
            {{ bi("由于浏览器安全策略，新开/刷新页面后需在页面点一次才能出声", "Browser autoplay policy requires one click after opening or refreshing") }}（<span class="text-white/85 font-mono">{{ currentHost }}</span>）<br />
            {{ browserAutoplayHint }}
          </p>
        </div>

        <!-- Video error fallback pill -->
        <div
          v-if="videoErrorMsg"
          class="absolute inset-x-6 top-16 mx-auto max-w-md px-4 py-2.5 rounded-xl bg-rose-950/90 border border-rose-500/40 text-xs text-rose-100 flex items-center justify-between gap-3 z-20"
        >
          <span class="truncate">{{ videoErrorMsg }}</span>
          <button class="shrink-0 underline" @click="doSkip">{{ bi("切下一首", "Skip") }}</button>
        </div>

        <!-- FULLSCREEN-ONLY sleek widescreen glass dock (auto-hides after 3.2s idle) -->
        <div
          v-if="isFullscreen"
          class="absolute bottom-4 inset-x-4 mx-auto max-w-5xl z-30 rounded-2xl px-4 py-3 space-y-2 backdrop-blur-2xl transition-all duration-300 shadow-deep"
          :class="
            fsControlsVisible || reactionBarOpen
              ? 'opacity-100 translate-y-0'
              : 'opacity-0 translate-y-3 pointer-events-none'
          "
          style="background: rgba(12,12,22,0.82); border: 1px solid rgba(255,255,255,0.14)"
          @mousemove="bumpFsControls"
          @click="bumpFsControls"
        >
          <!-- Row 1: Progress / Seek bar -->
          <div class="flex items-center gap-3">
            <span class="text-[11px] font-mono tabular-nums text-white/60 w-10 text-right shrink-0">
              {{ fmtTime(position) }}
            </span>
            <div
              class="flex-1 h-1.5 rounded-full cursor-pointer overflow-hidden"
              style="background: rgba(255,255,255,0.12)"
              @click="onSeekClick"
            >
              <div
                class="h-full rounded-full transition-all"
                :style="{
                  width: progressPct + '%',
                  background: 'linear-gradient(90deg, #ff2e6b, #8b5cf6)',
                }"
              ></div>
            </div>
            <span class="text-[11px] font-mono tabular-nums text-white/60 w-10 shrink-0">
              {{ fmtTime(duration) }}
            </span>
          </div>

          <!-- Row 2: Main Playback, Vocal, Key, Lyrics, Volume, Exit -->
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                class="whitespace-nowrap shrink-0 px-3 py-1.5 rounded-full text-xs font-semibold text-white transition-all active:scale-95"
                style="background: linear-gradient(135deg, #6366f1, #8b5cf6)"
                :disabled="!currentSong"
                @click="togglePause"
              >
                {{ paused ? bi("▶ 继续", "▶ Play") : bi("⏸ 暂停", "⏸ Pause") }}
              </button>
              <button
                type="button"
                class="whitespace-nowrap shrink-0 px-2.5 py-1.5 rounded-full text-xs text-white/85 bg-white/10 hover:bg-white/20"
                :disabled="!currentSong"
                @click="doReplay"
              >
                ↻ {{ bi("重唱", "Replay") }}
              </button>
              <button
                type="button"
                class="whitespace-nowrap shrink-0 px-2.5 py-1.5 rounded-full text-xs text-white/85 bg-white/10 hover:bg-white/20"
                @click="doSkip"
              >
                ⏭ {{ bi("切歌", "Skip") }}
              </button>
              <button
                type="button"
                class="whitespace-nowrap shrink-0 px-3 py-1.5 rounded-full text-xs font-medium transition-all"
                :style="
                  vocalActive
                    ? 'background: linear-gradient(135deg, #ff2e6b, #d946ef); color: #fff'
                    : 'background: rgba(255,255,255,0.10); color: rgba(255,255,255,0.88)'
                "
                :disabled="!currentSong"
                @click="doToggleVocal"
              >
                🎙 {{ vocalLabel }}
              </button>
              <div class="inline-flex items-center rounded-full bg-white/10 p-0.5 text-[11px] shrink-0">
                <button
                  v-for="ch in (['both', 'L', 'R'] as const)"
                  :key="ch"
                  type="button"
                  class="whitespace-nowrap px-2 py-1 rounded-full transition-colors"
                  :class="channel === ch && !vocalReduce ? 'bg-white/25 text-white font-semibold' : 'text-white/65 hover:text-white'"
                  :disabled="!currentSong"
                  @click="setAudioChannel(ch)"
                >
                  {{ ch === 'both' ? bi('双', 'ST') : ch === 'L' ? bi('左', 'L') : bi('右', 'R') }}
                </button>
              </div>
              <div class="inline-flex items-center rounded-full bg-white/10 p-0.5 text-[11px] shrink-0">
                <button
                  type="button"
                  class="whitespace-nowrap px-2 py-1 rounded-full text-white/80 hover:text-white disabled:opacity-35"
                  :disabled="!currentSong || pitch <= -6"
                  @click="doPitch(-1)"
                >
                  ♭
                </button>
                <button
                  type="button"
                  class="whitespace-nowrap px-1.5 py-1 font-mono tabular-nums"
                  :class="pitch !== 0 ? 'text-cyan-300 font-semibold' : 'text-white/70'"
                  :title="bi('重置原调', 'Reset key')"
                  :disabled="!currentSong"
                  @click="doResetPitch"
                >
                  {{ pitch === 0 ? bi("原调", "Key 0") : (pitch > 0 ? `+${pitch}` : pitch) }}
                </button>
                <button
                  type="button"
                  class="whitespace-nowrap px-2 py-1 rounded-full text-white/80 hover:text-white disabled:opacity-35"
                  :disabled="!currentSong || pitch >= 6"
                  @click="doPitch(1)"
                >
                  ♯
                </button>
              </div>
              <div class="inline-flex items-center rounded-full bg-white/10 p-0.5 text-[11px] shrink-0">
                <button
                  type="button"
                  class="whitespace-nowrap px-2.5 py-1 rounded-full text-xs"
                  :class="showLyrics ? 'bg-cyan-500/30 text-cyan-200 font-semibold' : 'text-white/55'"
                  @click="doToggleLyrics"
                >
                  {{ bi("词", "Lyrics") }}
                </button>
                <template v-if="showLyrics && lyricsLines.length">
                  <button
                    type="button"
                    class="whitespace-nowrap px-1.5 py-1 text-white/75 hover:text-white"
                    title="歌词提前 0.5 秒"
                    @click="doLyricsOffset(-0.5)"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    class="whitespace-nowrap px-1 py-1 font-mono tabular-nums"
                    :class="lyricsOffset !== 0 ? 'text-cyan-300 font-semibold' : 'text-white/55'"
                    title="重置时间偏移"
                    @click="doResetLyricsOffset"
                  >
                    {{ lyricsOffset >= 0 ? `+${lyricsOffset.toFixed(1)}` : lyricsOffset.toFixed(1) }}
                  </button>
                  <button
                    type="button"
                    class="whitespace-nowrap px-1.5 py-1 text-white/75 hover:text-white"
                    title="歌词延后 0.5 秒"
                    @click="doLyricsOffset(0.5)"
                  >
                    +0.5s
                  </button>
                </template>
              </div>
            </div>

            <div class="flex items-center gap-2 shrink-0">
              <div class="flex items-center gap-1.5 px-1">
                <span class="text-xs text-white/65">🔊</span>
                <input
                  v-model.number="volume"
                  type="range"
                  min="0"
                  max="300"
                  class="w-20"
                  @input="onVolumeInput"
                />
                <span class="text-[11px] font-mono tabular-nums text-white/75 w-9">{{ volume }}%</span>
              </div>
              <button
                type="button"
                class="whitespace-nowrap shrink-0 px-2.5 py-1.5 rounded-full text-xs"
                :class="showFsQr ? 'bg-white/20 text-white font-medium' : 'bg-white/5 text-white/55'"
                @click="showFsQr = !showFsQr"
              >
                QR
              </button>
              <button
                type="button"
                class="whitespace-nowrap shrink-0 px-3 py-1.5 rounded-full text-xs font-medium text-white bg-white/15 hover:bg-white/25"
                @click="setFullscreen(false)"
              >
                {{ bi("退出全屏", "Exit Full") }}
              </button>
            </div>
          </div>

          <!-- Row 3: Smart Accompaniment Profiles, AI Separation & Party Reactions -->
          <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5 border-t border-white/10 text-[11px]">
            <div class="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                class="whitespace-nowrap px-2.5 py-1 rounded-full transition-all"
                :class="vocalReduceLevel === 'gentle' ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35' : 'bg-rose-500/20 text-rose-200 border border-rose-400/35'"
                @click="toggleVocalReduceLevel"
              >
                {{ vocalReduceLevel === "gentle" ? bi("🎵 伴奏保真", "🎵 Gentle") : bi("🔇 深度消音", "🔇 Deep") }}
              </button>
              <button
                type="button"
                class="whitespace-nowrap px-2.5 py-1 rounded-full transition-all"
                :class="autoAccompaniment ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/40' : 'text-white/65 bg-white/5 border border-white/10 hover:text-white'"
                @click="toggleAutoAccomp"
              >
                {{ autoAccompaniment ? bi("✓ 自动伴奏", "✓ Auto Inst") : bi("自动伴奏", "Auto Inst") }}
              </button>
              <button
                type="button"
                class="whitespace-nowrap px-2.5 py-1 rounded-full transition-all"
                :class="idleFiller ? 'bg-indigo-500/25 text-indigo-200 border border-indigo-400/40' : 'text-white/65 bg-white/5 border border-white/10 hover:text-white'"
                @click="toggleIdleFiller"
              >
                {{ idleFiller ? bi("✓ 暖场轮播", "✓ Idle Radio") : bi("暖场", "Radio") }}
              </button>
              <div
                v-if="currentSong"
                class="inline-flex items-center rounded-full bg-white/10 p-0.5 text-[11px] shrink-0"
                :title="bi('让视频画面（包括视频自带字幕）提前音乐出现，非 KTV 版字幕 MV 也能提前看词开唱', 'Show video frames & burned-in subtitles ahead of audio')"
              >
                <span class="px-1.5 text-white/70">🎬 {{ bi("画面提前", "Video Lead") }}</span>
                <button
                  type="button"
                  class="px-1.5 py-0.5 text-white/75 hover:text-white disabled:opacity-35"
                  :disabled="videoLeadSec <= 0"
                  @click="doVideoLead(-0.5)"
                >
                  -0.5s
                </button>
                <button
                  type="button"
                  class="px-1 py-0.5 font-mono tabular-nums"
                  :class="videoLeadSec > 0 ? 'text-cyan-300 font-semibold' : 'text-white/60'"
                  @click="doResetVideoLead"
                >
                  +{{ videoLeadSec.toFixed(1) }}s
                </button>
                <button
                  type="button"
                  class="px-1.5 py-0.5 text-white/75 hover:text-white disabled:opacity-35"
                  :disabled="videoLeadSec >= 4"
                  @click="doVideoLead(0.5)"
                >
                  +0.5s
                </button>
              </div>
            </div>
            <div class="relative shrink-0">
              <button
                type="button"
                class="whitespace-nowrap px-2.5 py-1 rounded-full text-white/85 bg-white/10 hover:bg-white/20 border border-white/15"
                @click="reactionBarOpen = !reactionBarOpen"
              >
                🎉 {{ bi("互动 / 弹幕", "React / Chat") }}
              </button>
              <div
                v-if="reactionBarOpen"
                class="absolute bottom-full mb-2 right-0 p-2 rounded-2xl backdrop-blur-xl shadow-deep z-40 space-y-2 w-64"
                style="background: rgba(18,18,30,0.96); border: 1px solid rgba(255,255,255,0.16)"
              >
                <div class="flex items-center justify-between gap-1">
                  <button
                    v-for="r in REACTION_CHOICES"
                    :key="r.kind"
                    type="button"
                    class="px-1.5 py-1 rounded-full hover:bg-white/15 active:scale-90 text-base leading-none"
                    :title="r.label"
                    @click="triggerReaction(r.kind)"
                  >
                    {{ r.emoji }}
                  </button>
                </div>
                <div class="flex gap-1.5">
                  <input
                    v-model="danmakuInput"
                    type="text"
                    maxlength="48"
                    :placeholder="bi('发句弹幕...', 'Send comment...')"
                    class="flex-1 min-w-0 px-2.5 py-1 rounded-full text-[11px] bg-white/10 border border-white/15 text-white placeholder-white/45 focus:outline-none focus:border-cyan-400/50"
                    @keyup.enter="sendTvDanmaku"
                  />
                  <button
                    type="button"
                    class="px-2.5 py-1 rounded-full text-[11px] bg-accent/80 text-white shrink-0"
                    @click="sendTvDanmaku"
                  >
                    {{ bi("发送", "Send") }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- NON-FULLSCREEN Sleek Glass Console Dock BELOW video (never blocks MV!) -->
      <div
        class="card px-4 py-3 space-y-2.5 shrink-0"
      >
        <!-- Progress bar -->
        <div class="flex items-center gap-3">
          <span class="text-[11px] font-mono tabular-nums text-white/55 w-10 text-right">
            {{ fmtTime(position) }}
          </span>
          <div
            class="flex-1 h-1.5 rounded-full cursor-pointer overflow-hidden"
            style="background: rgba(255,255,255,0.08)"
            @click="onSeekClick"
          >
            <div
              class="h-full rounded-full transition-all"
              :style="{
                width: progressPct + '%',
                background: 'linear-gradient(90deg, #ff2e6b, #8b5cf6)',
              }"
            ></div>
          </div>
          <span class="text-[11px] font-mono tabular-nums text-white/55 w-10">
            {{ fmtTime(duration) }}
          </span>
        </div>

        <!-- Tactile Control Row -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              class="px-3.5 py-1.5 rounded-full text-xs font-semibold text-white transition-all active:scale-95"
              style="background: linear-gradient(135deg, #6366f1, #8b5cf6)"
              :disabled="!currentSong"
              @click="togglePause"
            >
              {{ paused ? bi("▶ 继续", "▶ Play") : bi("⏸ 暂停", "⏸ Pause") }}
            </button>
            <button
              type="button"
              class="px-3 py-1.5 rounded-full text-xs font-medium text-white/85 bg-white/5 hover:bg-white/10 border border-white/10"
              :disabled="!currentSong"
              @click="doReplay"
            >
              ↻ {{ bi("重唱", "Replay") }}
            </button>
            <button
              type="button"
              class="px-3 py-1.5 rounded-full text-xs font-medium text-white/85 bg-white/5 hover:bg-white/10 border border-white/10"
              @click="doSkip"
            >
              ⏭ {{ bi("切歌", "Skip") }}
            </button>
            <button
              type="button"
              class="px-3.5 py-1.5 rounded-full text-xs font-medium transition-all"
              :class="vocalActive ? 'text-white' : 'text-white/85'"
              :style="
                vocalActive
                  ? 'background: linear-gradient(135deg, #ff2e6b, #d946ef)'
                  : 'background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1)'
              "
              :disabled="!currentSong"
              @click="doToggleVocal"
            >
              🎙 {{ vocalLabel }}
            </button>

            <!-- Quick L/R channel isolation (essential for 左伴右唱/左唱右伴 KTV videos) -->
            <div
              class="inline-flex items-center rounded-full p-0.5 text-[11px]"
              style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09)"
              title="若某首歌左/右声道自带纯伴奏，可直接点左声道或右声道"
            >
              <button
                v-for="ch in (['both', 'L', 'R'] as const)"
                :key="ch"
                type="button"
                class="px-2.5 py-1 rounded-full transition-all"
                :class="channel === ch && !vocalReduce ? 'bg-white/20 text-white font-semibold' : 'text-white/60 hover:text-white'"
                :disabled="!currentSong"
                @click="setAudioChannel(ch)"
              >
                {{ ch === "both" ? bi("双声道", "Stereo") : ch === "L" ? bi("左声道", "Left") : bi("右声道", "Right") }}
              </button>
            </div>

            <!-- Real-time Pitch Shift (Key -6..+6) -->
            <div
              class="inline-flex items-center rounded-full p-0.5 text-[11px]"
              style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09)"
            >
              <button
                type="button"
                class="px-2.5 py-1 rounded-full text-white/80 hover:text-white disabled:opacity-35"
                :disabled="!currentSong || pitch <= -6"
                title="降调 -1"
                @click="doPitch(-1)"
              >
                ♭ -1
              </button>
              <button
                type="button"
                class="px-2 py-1 font-mono tabular-nums transition-colors"
                :class="pitch !== 0 ? 'text-cyan-300 font-semibold' : 'text-white/65'"
                :disabled="!currentSong"
                title="点回原调 Key 0"
                @click="doResetPitch"
              >
                Key {{ pitch > 0 ? `+${pitch}` : pitch }}
              </button>
              <button
                type="button"
                class="px-2.5 py-1 rounded-full text-white/80 hover:text-white disabled:opacity-35"
                :disabled="!currentSong || pitch >= 6"
                title="升调 +1"
                @click="doPitch(1)"
              >
                ♯ +1
              </button>
            </div>

            <!-- Lyrics toggle, time sync offset (-2/-0.5/+0.5/+2s), & version/search -->
            <div class="flex items-center gap-1 flex-wrap pl-1">
              <button
                type="button"
                class="px-2.5 py-1.5 rounded-full text-xs font-medium transition-all"
                :class="showLyrics ? 'text-cyan-200 bg-cyan-500/20 border border-cyan-400/35' : 'text-white/55 bg-white/5 border border-white/10'"
                @click="doToggleLyrics"
              >
                {{ bi("词", "Lyrics") }} {{ lyricsLines.length ? `(${lyricsLines.length})` : "" }}
              </button>
              <div
                v-if="currentSong && lyricsLines.length"
                class="inline-flex items-center rounded-full p-0.5 text-[11px]"
                style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09)"
              >
                <button
                  type="button"
                  class="px-2 py-1 rounded-full text-white/65 hover:text-white"
                  title="歌词提前 2 秒"
                  @click="doLyricsOffset(-2)"
                >
                  -2s
                </button>
                <button
                  type="button"
                  class="px-2 py-1 rounded-full text-white/75 hover:text-white"
                  title="歌词提前 0.5 秒"
                  @click="doLyricsOffset(-0.5)"
                >
                  -0.5s
                </button>
                <button
                  type="button"
                  class="px-1.5 py-1 font-mono tabular-nums"
                  :class="lyricsOffset !== 0 ? 'text-cyan-300 font-semibold' : 'text-white/60'"
                  title="点回 0.0s"
                  @click="doResetLyricsOffset"
                >
                  {{ lyricsOffset > 0 ? `+${lyricsOffset.toFixed(1)}s` : `${lyricsOffset.toFixed(1)}s` }}
                </button>
                <button
                  type="button"
                  class="px-2 py-1 rounded-full text-white/75 hover:text-white"
                  title="歌词延后 0.5 秒"
                  @click="doLyricsOffset(0.5)"
                >
                  +0.5s
                </button>
                <button
                  type="button"
                  class="px-2 py-1 rounded-full text-white/65 hover:text-white"
                  title="歌词延后 2 秒"
                  @click="doLyricsOffset(2)"
                >
                  +2s
                </button>
              </div>
              <button
                v-if="lyricsCandidates.length > 1"
                type="button"
                class="px-2 py-1 rounded-full text-[11px] text-white/75 hover:text-white bg-white/5 border border-white/10"
                :title="`当前匹配：${lyricsMatchedLabel || '默认'}（点击切换下一版）`"
                @click="doCycleLyricsCandidate"
              >
                {{ bi("换歌词", "Ver") }} ({{ lyricsCandIdx + 1 }}/{{ lyricsCandidates.length }})
              </button>
              <button
                v-if="currentSong"
                type="button"
                class="px-2 py-1 rounded-full text-[11px] text-white/70 hover:text-white bg-white/5 border border-white/10"
                @click="lyricsSearchOpen = !lyricsSearchOpen"
              >
                {{ bi("搜词", "Find") }}
              </button>
              <div v-if="lyricsSearchOpen && currentSong" class="flex items-center gap-1">
                <input
                  v-model="lyricsQuery"
                  type="text"
                  :placeholder="bi('输歌名重搜歌词', 'Search lyrics...')"
                  class="w-36 px-2.5 py-1 rounded-full text-[11px] bg-white/10 border border-white/15 text-white placeholder-white/45 focus:outline-none focus:border-cyan-400/50"
                  @keyup.enter="doManualLyricsSearch"
                />
                <button
                  type="button"
                  class="px-2.5 py-1 rounded-full text-[11px] bg-cyan-500/25 text-cyan-200 border border-cyan-400/35"
                  @click="doManualLyricsSearch"
                >
                  {{ bi("匹配", "Go") }}
                </button>
              </div>
            </div>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              class="px-2.5 py-1.5 rounded-full text-[11px] transition-all"
              :class="autoAccompaniment ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/40' : 'text-white/65 bg-white/5 border border-white/10 hover:text-white'"
              title="开启后每次切新歌自动切为伴奏/消音"
              @click="toggleAutoAccomp"
            >
              {{ autoAccompaniment ? bi("✓ 自动伴奏", "✓ Auto Inst") : bi("自动伴奏", "Auto Inst") }}
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 rounded-full text-[11px] transition-all"
              :class="vocalReduceLevel === 'gentle' ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35' : 'bg-rose-500/20 text-rose-200 border border-rose-400/35'"
              :title="bi('伴奏保真：尽量完整保留伴奏和乐器；深度消音：尽可能消掉原唱', 'Gentle keeps rich instruments; Deep cuts vocals harder')"
              @click="toggleVocalReduceLevel"
            >
              {{ vocalReduceLevel === "gentle" ? bi("🎵 伴奏保真", "🎵 Gentle") : bi("🔇 深度消音", "🔇 Deep") }}
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 rounded-full text-[11px] transition-all"
              :class="idleFiller ? 'bg-indigo-500/25 text-indigo-200 border border-indigo-400/40' : 'text-white/65 bg-white/5 border border-white/10 hover:text-white'"
              :title="bi('无人点歌时随机播放已缓存MV暖场', 'Play cached MVs automatically when queue is empty')"
              @click="toggleIdleFiller"
            >
              {{ idleFiller ? bi("✓ 暖场轮播", "✓ Idle Radio") : bi("暖场", "Radio") }}
            </button>
            <div
              v-if="currentSong"
              class="inline-flex items-center rounded-full p-0.5 text-[11px]"
              style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09)"
              :title="bi('让视频画面与自带字幕提前于声音播放，非 KTV 字幕视频也能提前提词', 'Show video & burned-in subtitles ahead of audio')"
            >
              <span class="px-2 text-white/70">🎬 {{ bi("画面提前", "Video Lead") }}</span>
              <button
                type="button"
                class="px-1.5 py-1 rounded-full text-white/75 hover:text-white disabled:opacity-35"
                :disabled="videoLeadSec <= 0"
                @click="doVideoLead(-0.5)"
              >
                -0.5s
              </button>
              <button
                type="button"
                class="px-1.5 py-1 font-mono tabular-nums"
                :class="videoLeadSec > 0 ? 'text-cyan-300 font-semibold' : 'text-white/60'"
                title="点回 0.0s 音画同步"
                @click="doResetVideoLead"
              >
                +{{ videoLeadSec.toFixed(1) }}s
              </button>
              <button
                type="button"
                class="px-1.5 py-1 rounded-full text-white/75 hover:text-white disabled:opacity-35"
                :disabled="videoLeadSec >= 4"
                @click="doVideoLead(0.5)"
              >
                +0.5s
              </button>
            </div>
            <div class="relative">
              <button
                type="button"
                class="px-2.5 py-1.5 rounded-full text-xs text-white/85 bg-white/5 hover:bg-white/10 border border-white/10"
                title="气氛互动与弹幕"
                @click="reactionBarOpen = !reactionBarOpen"
              >
                🎉 {{ bi("互动", "React") }}
              </button>
              <div
                v-if="reactionBarOpen"
                class="absolute bottom-full mb-2 right-0 p-2 rounded-2xl backdrop-blur-xl shadow-deep z-40 space-y-2 w-64"
                style="background: rgba(18,18,30,0.96); border: 1px solid rgba(255,255,255,0.16)"
              >
                <div class="flex items-center justify-between gap-1">
                  <button
                    v-for="r in REACTION_CHOICES"
                    :key="r.kind"
                    type="button"
                    class="px-1.5 py-1 rounded-full hover:bg-white/15 active:scale-90 text-base leading-none"
                    :title="r.label"
                    @click="triggerReaction(r.kind)"
                  >
                    {{ r.emoji }}
                  </button>
                </div>
                <div class="flex gap-1.5">
                  <input
                    v-model="danmakuInput"
                    type="text"
                    maxlength="48"
                    :placeholder="bi('发句弹幕到大屏', 'Send TV bullet comment')"
                    class="flex-1 min-w-0 px-2.5 py-1 rounded-full text-[11px] bg-white/10 border border-white/15 text-white placeholder-white/45 focus:outline-none"
                    @keyup.enter="sendTvDanmaku"
                  />
                  <button
                    type="button"
                    class="px-2.5 py-1 rounded-full text-[11px] bg-accent/80 text-white shrink-0"
                    @click="sendTvDanmaku"
                  >
                    {{ bi("发送", "Send") }}
                  </button>
                </div>
              </div>
            </div>
            <div class="flex items-center gap-1.5">
              <span class="text-xs text-white/60">🔊</span>
              <input
                v-model.number="volume"
                type="range"
                min="0"
                max="300"
                class="w-24"
                @input="onVolumeInput"
              />
              <span class="text-[11px] font-mono tabular-nums text-white/70 w-9">{{ volume }}%</span>
            </div>
            <button
              type="button"
              class="px-3 py-1.5 rounded-full text-xs text-white/80 bg-white/5 hover:bg-white/10 border border-white/10"
              @click="sidebarOpen = !sidebarOpen"
            >
              {{ sidebarOpen ? bi("◧ 收起侧栏", "◧ Hide Panel") : bi("◨ 展开点歌", "◨ Show Panel") }}
            </button>
            <button
              type="button"
              class="btn-primary px-4 py-1.5 text-xs font-semibold"
              @click="setFullscreen(true)"
            >
              ⛶ {{ bi("全屏投电视", "Fullscreen TV") }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- RIGHT SIDEBAR: QR + Queue / Instant Search -->
    <aside
      v-if="sidebarOpen"
      class="flex flex-col gap-2.5 min-h-0 overflow-hidden"
    >
      <div
        class="grid grid-cols-2 p-1 rounded-full shrink-0"
        style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)"
      >
        <button
          type="button"
          class="py-1.5 rounded-full text-xs font-medium transition-all"
          :class="sideTab === 'qr' ? 'bg-accent text-white shadow-glow' : 'text-white/60 hover:text-white'"
          @click="sideTab = 'qr'"
        >
          📱 {{ bi("扫码 & 已点", "QR & Queue") }} ({{ queueItems.length }})
        </button>
        <button
          type="button"
          class="py-1.5 rounded-full text-xs font-medium transition-all"
          :class="sideTab === 'search' ? 'bg-accent text-white shadow-glow' : 'text-white/60 hover:text-white'"
          @click="sideTab = 'search'"
        >
          🌐 {{ bi("电脑直接搜歌", "Search Songs") }}
        </button>
      </div>

      <div
        v-if="sideTab === 'qr'"
        class="flex-1 min-h-0 flex flex-col gap-2.5 overflow-y-auto pr-1"
      >
        <QrPanel size="compact" />
        <div class="card p-3.5 flex-1 min-h-0 overflow-y-auto">
          <h3 class="h-section mb-2.5">{{ bi("已点队列", "Up Next") }}</h3>
          <QueueList variant="full" />
        </div>
      </div>

      <div
        v-else
        class="card p-3 flex-1 min-h-0 overflow-y-auto"
      >
        <OnlineList compact />
      </div>
    </aside>
  </div>
</template>

<style scoped>
@keyframes ktv-toast-pop {
  0% {
    opacity: 0;
    transform: translateY(-10px) scale(0.85);
  }
  18% {
    opacity: 1;
    transform: translateY(0) scale(1.04);
  }
  30% {
    transform: translateY(0) scale(1);
  }
  85% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translateY(-12px) scale(0.96);
  }
}

.ktv-toast-pop {
  animation: ktv-toast-pop 2.5s ease-out forwards;
}

@keyframes ktv-combo-pop {
  0% {
    opacity: 0;
    transform: scale(0.6) rotate(-6deg);
  }
  35% {
    opacity: 1;
    transform: scale(1.18) rotate(2deg);
  }
  65% {
    transform: scale(0.98) rotate(0deg);
  }
  100% {
    opacity: 1;
    transform: scale(1) rotate(0deg);
  }
}

.ktv-combo-pop {
  animation: ktv-combo-pop 0.34s cubic-bezier(0.2, 0.9, 0.3, 1.2) forwards;
}

@keyframes ktv-danmaku-fly {
  0% {
    transform: translate3d(100vw, 0, 0);
  }
  100% {
    transform: translate3d(-120%, 0, 0);
  }
}

.ktv-danmaku-fly {
  left: 0;
  animation-name: ktv-danmaku-fly;
  animation-timing-function: linear;
  animation-fill-mode: forwards;
}
</style>
