<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { api, type AiStatus } from "../lib/api";
import { onWs } from "../lib/ws";

type LyricCandSummary = {
  title: string;
  artist: string;
  source: string;
  duration: number | null;
  synced_count: number;
  has_plain: boolean;
};

const volume = ref(100);
const lastAction = ref("");
const paused = ref(false);
const playing = ref(false);
const pitch = ref(0);
const vocalReduce = ref(false);
const isOnline = ref(false);
const vocalChannel = ref<"L" | "R" | "both">("both");
const audioLayout = ref<"unknown" | "stereo" | "dual-L" | "dual-R">("unknown");
const showLyrics = ref(true);
const lyricsOffset = ref(0);
const videoLead = ref(0);
const lyricsQuery = ref("");
const lyricsCandidates = ref<LyricCandSummary[]>([]);
const lyricsCandIdx = ref(0);
const lyricsMatchedLabel = ref("");
const customLyricsActive = ref(false);
const customLyricsOpen = ref(false);
const customLyricsText = ref("");
const candidatesOpen = ref(false);
const danmakuText = ref("");
const autoAccompaniment = ref(false);
const aiMode = ref<"auto" | "realtime">("auto");
const vocalReduceLevel = ref<"gentle" | "deep">("gentle");
const hasAiInst = ref(false);
const currentSongId = ref<number | null>(null);
const currentSongCached = ref(false);
const aiStatus = ref<AiStatus | null>(null);
const playbackMode = ref<"web" | "mpv">("web");

let unsub: (() => void) | null = null;
onMounted(() => {
  unsub = onWs((m) => {
    if (m.type === "player.state") {
      const p = m.payload as {
        current_song?: { id: number; cached?: 0 | 1; ai_inst_path?: string | null } | null;
        playing?: boolean;
        paused?: boolean;
        pitch?: number;
        vocal_channel?: "L" | "R" | "both";
        vocal_reduce?: boolean;
        show_lyrics?: boolean;
        lyrics_offset?: number;
        video_lead?: number;
        auto_accompaniment?: boolean;
        ai_mode?: "auto" | "realtime";
        vocal_reduce_level?: "gentle" | "deep";
        is_online?: boolean;
        audio_layout?: "unknown" | "stereo" | "dual-L" | "dual-R";
        has_ai_inst?: boolean;
        ai_status?: AiStatus | null;
      };
      if (p.current_song !== undefined) {
        currentSongId.value = p.current_song?.id ?? null;
        currentSongCached.value = Boolean(p.current_song?.cached);
      }
      if (typeof p.playing === "boolean") playing.value = p.playing;
      if (typeof p.paused === "boolean") paused.value = p.paused;
      if (typeof p.pitch === "number") pitch.value = p.pitch;
      if (p.vocal_channel) vocalChannel.value = p.vocal_channel;
      if (typeof p.vocal_reduce === "boolean") vocalReduce.value = p.vocal_reduce;
      if (typeof p.show_lyrics === "boolean") showLyrics.value = p.show_lyrics;
      if (typeof p.lyrics_offset === "number") lyricsOffset.value = p.lyrics_offset;
      if (typeof p.video_lead === "number") videoLead.value = p.video_lead;
      if (typeof p.auto_accompaniment === "boolean") autoAccompaniment.value = p.auto_accompaniment;
      if (p.ai_mode === "auto" || p.ai_mode === "realtime") aiMode.value = p.ai_mode;
      if (p.vocal_reduce_level === "gentle" || p.vocal_reduce_level === "deep") {
        vocalReduceLevel.value = p.vocal_reduce_level;
      }
      if (typeof p.is_online === "boolean") isOnline.value = p.is_online;
      if (p.audio_layout) audioLayout.value = p.audio_layout;
      if (typeof p.has_ai_inst === "boolean") hasAiInst.value = p.has_ai_inst;
      if (p.ai_status !== undefined) aiStatus.value = p.ai_status;
    } else if (m.type === "lyrics.state") {
      const ls = m.payload;
      if (ls.song_id === currentSongId.value || ls.song_id === null) {
        lyricsCandidates.value = ls.candidates ?? [];
        lyricsCandIdx.value = ls.candidate_index ?? 0;
        customLyricsActive.value = Boolean(ls.custom_active);
        if (ls.custom_active && ls.custom_text && !customLyricsText.value) {
          customLyricsText.value = ls.custom_text;
        }
        lyricsMatchedLabel.value = ls.matched_title
          ? `${ls.matched_title}${ls.matched_artist ? " - " + ls.matched_artist : ""}${ls.matched_source ? " · " + ls.matched_source : ""}`
          : "";
      }
    } else if (m.type === "ai.status") {
      aiStatus.value = m.payload;
    } else if (m.type === "ai.progress") {
      if (aiStatus.value) {
        aiStatus.value = {
          ...aiStatus.value,
          active_song_id: m.payload.song_id,
          active_progress: m.payload.progress,
        };
      }
    } else if (m.type === "ai.ready") {
      if (currentSongId.value === m.payload.song_id) {
        hasAiInst.value = true;
      }
    }
  });
  // Initial fetch so the button labels are right even before WS fires.
  api
    .lyricsState()
    .then((ls) => {
      lyricsCandidates.value = ls.candidates ?? [];
      lyricsCandIdx.value = ls.candidate_index ?? 0;
      customLyricsActive.value = Boolean(ls.custom_active);
      if (ls.custom_active && ls.custom_text) {
        customLyricsText.value = ls.custom_text;
      }
      lyricsMatchedLabel.value = ls.matched_title
        ? `${ls.matched_title}${ls.matched_artist ? " - " + ls.matched_artist : ""}${ls.matched_source ? " · " + ls.matched_source : ""}`
        : "";
    })
    .catch(() => {});
  api
    .player()
    .then((p) => {
      paused.value = !!p.paused;
      playing.value = !!p.current_song;
      currentSongId.value = p.current_song?.id ?? null;
      currentSongCached.value = Boolean(p.current_song?.cached);
      if (typeof p.pitch === "number") pitch.value = p.pitch;
      if (p.vocal_channel) vocalChannel.value = p.vocal_channel;
      if (typeof p.vocal_reduce === "boolean") vocalReduce.value = p.vocal_reduce;
      if (typeof p.show_lyrics === "boolean") showLyrics.value = p.show_lyrics;
      if (typeof p.lyrics_offset === "number") lyricsOffset.value = p.lyrics_offset;
      if (typeof p.video_lead === "number") videoLead.value = p.video_lead;
      if (typeof p.auto_accompaniment === "boolean") autoAccompaniment.value = p.auto_accompaniment;
      if (p.ai_mode === "auto" || p.ai_mode === "realtime") aiMode.value = p.ai_mode;
      if (p.vocal_reduce_level === "gentle" || p.vocal_reduce_level === "deep") {
        vocalReduceLevel.value = p.vocal_reduce_level;
      }
      if (typeof p.is_online === "boolean") isOnline.value = p.is_online;
      if (p.audio_layout) audioLayout.value = p.audio_layout;
      if (typeof p.has_ai_inst === "boolean") hasAiInst.value = p.has_ai_inst;
      if (p.ai_status !== undefined) aiStatus.value = p.ai_status;
      if (p.playback_mode) playbackMode.value = p.playback_mode;
      if (typeof p.volume === "number" && p.volume > 0) volume.value = Math.round(p.volume);
    })
    .catch(() => {});
});
onUnmounted(() => unsub?.());

// 3-band EQ: -12..+12 dB. Default flat (0/0/0). Pushed to mpv lazily —
// nothing happens until the user moves a slider.
const eqOpen = ref(false);
const eqLow = ref(0);
const eqMid = ref(0);
const eqHigh = ref(0);

const REACTION_ITEMS = [
  { kind: "clap", emoji: "👏", label: "鼓掌" },
  { kind: "flower", emoji: "🌸", label: "撒花" },
  { kind: "cheer", emoji: "🎉", label: "喝彩" },
  { kind: "fire", emoji: "🔥", label: "666" },
  { kind: "heart", emoji: "❤️", label: "比心" },
  { kind: "cheers", emoji: "🥂", label: "干杯" },
  { kind: "laugh", emoji: "😂", label: "哈哈" },
] as const;

const sendingReaction = ref<string | null>(null);
async function sendReaction(kind: string, label: string) {
  sendingReaction.value = kind;
  setTimeout(() => {
    if (sendingReaction.value === kind) sendingReaction.value = null;
  }, 320);
  await flash(label, () => api.sendReaction(kind));
}

async function sendDanmaku() {
  const txt = danmakuText.value.trim();
  if (!txt) return;
  danmakuText.value = "";
  await flash("已发弹幕", () => api.sendDanmaku(txt));
}

async function toggleAutoAccomp() {
  const next = !autoAccompaniment.value;
  autoAccompaniment.value = next;
  await flash(next ? "自动伴奏已开" : "恢复默认原唱", () =>
    api.setPreferences({ auto_accompaniment: next }),
  );
}

async function toggleAiMode() {
  const next: "auto" | "realtime" = aiMode.value === "auto" ? "realtime" : "auto";
  aiMode.value = next;
  await flash(next === "auto" ? "智能升档：实时+AI" : "切换为仅实时消音", () =>
    api.setPreferences({ ai_mode: next }),
  );
}

async function toggleVocalReduceLevel() {
  const next: "gentle" | "deep" = vocalReduceLevel.value === "gentle" ? "deep" : "gentle";
  vocalReduceLevel.value = next;
  await flash(next === "gentle" ? "🎵 伴奏保真（留少许导唱）" : "🔇 深度消音", () =>
    api.setPreferences({ vocal_reduce_level: next }),
  );
}

async function triggerCurrentSeparate() {
  if (!currentSongId.value) return;
  await flash("已插队优先提纯", () =>
    api.separateSong(currentSongId.value!, { priority: true, front: true, preempt: true }),
  );
}

async function triggerBatchSeparate() {
  await flash("后台批量提取已开启", async () => {
    const res = await api.separateAllCached();
    aiStatus.value = res.status;
  });
}

async function flash(label: string, fn: () => Promise<unknown>) {
  lastAction.value = label;
  setTimeout(() => {
    if (lastAction.value === label) lastAction.value = "";
  }, 1200);
  try {
    await fn();
  } catch {
    /* ignore */
  }
}

const doSkip = () => flash("切歌", () => api.skip());
const doShuffle = () =>
  flash("已智能洗牌（缓存优先+公平轮转）", () => api.shuffleQueue());
const doReplay = () => flash("重唱", () => api.replay());
const doToggle = () =>
  flash(
    audioLayout.value === "dual-L" || audioLayout.value === "dual-R" || !isOnline.value
      ? "切声道"
      : "消音伴奏",
    async () => {
      const res = await api.toggleVocal();
      if (typeof res.vocal_reduce === "boolean") vocalReduce.value = res.vocal_reduce;
      if (res.channel) vocalChannel.value = res.channel;
      if (res.audio_layout) audioLayout.value = res.audio_layout;
    },
  );
const doPitch = (delta: number) => {
  const next = Math.max(-6, Math.min(6, pitch.value + delta));
  pitch.value = next;
  return flash(`Key ${next > 0 ? "+" + next : next}`, () => api.setPitch({ pitch: next }));
};
const doResetPitch = () => {
  pitch.value = 0;
  return flash("原调 Key 0", () => api.setPitch({ pitch: 0 }));
};
const doReopen = () => flash("重开视频", () => api.reopen());
const setChan = (c: "L" | "R" | "both") =>
  flash(`声道 ${c}`, () => api.setChannel(c));

const doToggleLyrics = () => {
  const next = !showLyrics.value;
  showLyrics.value = next;
  return flash(next ? "开启歌词" : "隐藏歌词", () =>
    api.setLyricsControl({ show_lyrics: next }),
  );
};

const doLyricsOffset = (delta: number) => {
  const next = Math.max(-30, Math.min(30, Math.round((lyricsOffset.value + delta) * 10) / 10));
  lyricsOffset.value = next;
  return flash(`歌词 ${next >= 0 ? "+" : ""}${next.toFixed(1)}s`, () =>
    api.setLyricsControl({ lyrics_offset: next }),
  );
};

const doResetLyricsOffset = () => {
  lyricsOffset.value = 0;
  return flash("歌词 0.0s", () => api.setLyricsControl({ lyrics_offset: 0 }));
};

const doVideoLead = (delta: number) => {
  const next = Math.max(0, Math.min(4, Math.round((videoLead.value + delta) * 10) / 10));
  videoLead.value = next;
  return flash(
    next === 0 ? "画面同步 0.0s" : `画面提前 +${next.toFixed(1)}s`,
    () => api.setVideoLead({ video_lead: next }),
  );
};

const doResetVideoLead = () => {
  videoLead.value = 0;
  return flash("画面同步 0.0s", () => api.setVideoLead({ video_lead: 0 }));
};

const doSearchLyrics = () => {
  const q = lyricsQuery.value.trim();
  if (!q) return;
  showLyrics.value = true;
  candidatesOpen.value = true;
  return flash("重搜歌词", () =>
    api.setLyricsControl({ query: q, show_lyrics: true, lyrics_offset: 0 }),
  );
};

const activeCandIsPlain = computed(() => {
  if (customLyricsActive.value) {
    return !/\[(\d{1,3}):(\d{2})/.test(customLyricsText.value);
  }
  const c = lyricsCandidates.value[lyricsCandIdx.value];
  return Boolean(c && c.synced_count === 0 && c.has_plain);
});

const selectLyricsCandidate = (idx: number) => {
  if (lyricsCandidates.value.length === 0) return;
  const len = lyricsCandidates.value.length;
  const safe = ((idx % len) + len) % len;
  lyricsCandIdx.value = safe;
  customLyricsActive.value = false;
  showLyrics.value = true;
  const c = lyricsCandidates.value[safe];
  return flash(`切换歌词 ${safe + 1}/${len}`, () =>
    api.setLyricsControl({ candidate_index: safe, show_lyrics: true }),
  ).then(() => {
    if (c) {
      lyricsMatchedLabel.value = `${c.title}${c.artist ? " - " + c.artist : ""} · ${c.source}`;
    }
  });
};

const sendCustomLyrics = () => {
  const txt = customLyricsText.value.trim();
  if (!txt) return;
  showLyrics.value = true;
  customLyricsActive.value = true;
  return flash("歌词已投屏到电视", () =>
    api.setLyricsControl({ custom_text: txt, show_lyrics: true, lyrics_offset: 0 }),
  );
};

const clearCustomLyrics = () => {
  customLyricsActive.value = false;
  return flash("恢复自动匹配歌词", () =>
    api.setLyricsControl({ clear_custom: true }),
  );
};

const stepPlainLyrics = (delta: number) =>
  flash(delta > 0 ? "下一句" : "上一句", () =>
    api.setLyricsControl({ plain_step: delta }),
  );

const doPauseToggle = () => {
  const next = !paused.value;
  paused.value = next;
  return flash(next ? "暂停" : "继续", () => api.pause(next));
};
const doStop = () =>
  flash("停止", async () => {
    playing.value = false;
    paused.value = false;
    await api.stop();
  });
const doExitFullscreen = () =>
  flash("退出全屏", () => api.toggleFullscreen(false));
// Trailing-edge throttle: send at most one IPC per ~80 ms, but also
// guarantee the LAST value the user picked actually goes through —
// a fast drag that ends within the window otherwise drops its final
// position.
let volTimer: ReturnType<typeof setTimeout> | null = null;
let volPending = false;
function onVolume() {
  volPending = true;
  if (volTimer) return;
  const flush = async () => {
    volPending = false;
    try {
      await api.setVolume(volume.value);
    } catch {
      /* ignore */
    }
    if (volPending) {
      volTimer = setTimeout(flush, 80);
    } else {
      volTimer = null;
    }
  };
  volTimer = setTimeout(flush, 80);
}

function stepVolume(delta: number) {
  volume.value = Math.max(0, Math.min(300, volume.value + delta));
  onVolume();
}

let eqTimer: ReturnType<typeof setTimeout> | null = null;
function pushEq() {
  if (eqTimer) clearTimeout(eqTimer);
  eqTimer = setTimeout(async () => {
    try {
      await api.setEq({
        low: eqLow.value,
        mid: eqMid.value,
        high: eqHigh.value,
      });
    } catch {
      /* ignore */
    }
  }, 120);
}

async function resetEq() {
  eqLow.value = 0;
  eqMid.value = 0;
  eqHigh.value = 0;
  try {
    await api.setEq({ off: true });
  } catch {
    /* ignore */
  }
}
</script>

<template>
  <div class="card space-y-4 p-5">
    <div class="flex items-center justify-between">
      <h3 class="h-section">控制台</h3>
      <span
        v-if="lastAction"
        class="text-xs text-gradient-brand font-semibold animate-fade-in"
      >
        {{ lastAction }}
      </span>
    </div>

    <!-- Live KTV Crowd Reactions (triggers big-screen animations & SFX) -->
    <div class="space-y-1.5">
      <div class="text-[11px] text-white/55 font-medium flex items-center justify-between">
        <span>🎉 气氛互动（大屏特效 + 音效）</span>
      </div>
      <div class="grid grid-cols-7 gap-1">
        <button
          v-for="r in REACTION_ITEMS"
          :key="r.kind"
          type="button"
          class="flex flex-col items-center justify-center py-1.5 rounded-xl text-center transition-all active:scale-90"
          :class="sendingReaction === r.kind ? 'scale-110 bg-accent/35 border border-accent/60' : 'bg-white/5 hover:bg-white/10 border border-white/10'"
          @click="sendReaction(r.kind, `${r.emoji} ${r.label}`)"
        >
          <span class="text-lg leading-none">{{ r.emoji }}</span>
          <span class="text-[10px] text-white/75 mt-1 leading-none">{{ r.label }}</span>
        </button>
      </div>
      <div class="flex gap-1.5 pt-1">
        <input
          v-model="danmakuText"
          type="text"
          maxlength="48"
          placeholder="发句大屏弹幕（例：高音稳！）"
          class="flex-1 min-w-0 px-3 py-1.5 rounded-full text-xs bg-white/5 border border-white/10 text-white placeholder-white/40 focus:outline-none focus:border-accent/60"
          @keyup.enter="sendDanmaku"
        />
        <button
          type="button"
          class="px-3 py-1.5 rounded-full text-xs font-medium bg-white/10 hover:bg-white/20 text-white shrink-0"
          @click="sendDanmaku"
        >
          发弹幕
        </button>
      </div>
    </div>

    <div class="flex gap-2">
      <button class="btn-primary flex-1 py-3 text-base font-semibold" @click="doToggle">
        {{
          audioLayout === "dual-L" || audioLayout === "dual-R"
            ? vocalChannel === (audioLayout === "dual-R" ? "L" : "R")
              ? "🎙 已切纯伴奏（点回原唱）"
              : "🎙 原唱 / 切纯伴奏"
            : isOnline
              ? vocalReduce
                ? "⚡ 实时消音中（点回原唱）"
                : "🎙 原唱 / ⚡ 开实时消音"
              : "🎙 切原唱 / 伴唱"
        }}
      </button>
      <button
        type="button"
        class="px-3 rounded-2xl text-[11px] font-medium shrink-0 transition-all"
        :class="autoAccompaniment ? 'text-emerald-200' : 'text-white/60'"
        :style="
          autoAccompaniment
            ? 'background: rgba(16,185,129,0.2); border: 1px solid rgba(16,185,129,0.45)'
            : 'background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)'
        "
        title="开启后每次切新歌自动切换为伴奏/消音"
        @click="toggleAutoAccomp"
      >
        {{ autoAccompaniment ? "✓ 切歌自动伴奏" : "自动伴奏" }}
      </button>
    </div>

    <!-- Real-time vocal reduction profile & AI separation bar -->
    <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl text-[11px] bg-white/5 border border-white/10">
      <span class="text-white/70">实时消音风格</span>
      <div class="inline-flex rounded-full p-0.5 bg-black/30 border border-white/10">
        <button
          type="button"
          class="px-2.5 py-1 rounded-full transition-colors"
          :class="vocalReduceLevel === 'gentle' ? 'bg-amber-500/30 text-amber-200 font-semibold' : 'text-white/55'"
          @click="vocalReduceLevel !== 'gentle' && toggleVocalReduceLevel()"
        >
          🎵 伴奏保真
        </button>
        <button
          type="button"
          class="px-2.5 py-1 rounded-full transition-colors"
          :class="vocalReduceLevel === 'deep' ? 'bg-rose-500/30 text-rose-200 font-semibold' : 'text-white/55'"
          @click="vocalReduceLevel !== 'deep' && toggleVocalReduceLevel()"
        >
          🔇 深度消音
        </button>
      </div>
    </div>

    <!-- Real-time pitch shift (Key +/-) -->
    <div class="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
      <button
        class="rounded-full py-2 text-xs font-medium text-white/90 transition-all active:scale-[0.96]"
        style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1)"
        :disabled="pitch <= -6"
        @click="doPitch(-1)"
      >
        ♭ 降调 -1
      </button>
      <button
        class="px-3 py-2 rounded-full text-xs font-mono font-semibold tabular-nums transition-all"
        :class="pitch !== 0 ? 'text-cyan-300' : 'text-white/75'"
        style="background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08)"
        title="点击重置回原调"
        @click="doResetPitch"
      >
        Key {{ pitch > 0 ? `+${pitch}` : pitch }}
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium text-white/90 transition-all active:scale-[0.96]"
        style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1)"
        :disabled="pitch >= 6"
        @click="doPitch(1)"
      >
        ♯ 升调 +1
      </button>
    </div>

    <!-- Playback transport: pause/resume + stop + exit fullscreen -->
    <div class="grid grid-cols-3 gap-2">
      <button
        class="rounded-full py-2 text-sm font-semibold text-white transition-all active:scale-[0.96]"
        style="background: linear-gradient(135deg, #6366f1, #8b5cf6); box-shadow: 0 0 14px rgba(139,92,246,0.40), inset 0 1px 0 rgba(255,255,255,0.18)"
        @click="doPauseToggle"
      >
        {{ paused ? "▶ 继续" : "⏸ 暂停" }}
      </button>
      <button
        class="rounded-full py-2 text-sm font-semibold text-white transition-all active:scale-[0.96]"
        style="background: rgba(244,63,94,0.18); border: 1px solid rgba(244,63,94,0.45); color: #fda4af"
        @click="doStop"
      >
        ⏹ 停止
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium text-white/85 transition-all active:scale-[0.96]"
        style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)"
        @click="doExitFullscreen"
      >
        🗗 退出全屏
      </button>
    </div>

    <!-- Channel select: 3 pills in a segmented bar -->
    <div class="grid grid-cols-3 gap-2">
      <button
        class="rounded-full py-2 text-xs font-medium transition-all active:scale-[0.96]"
        :class="vocalChannel === 'L' && !vocalReduce ? 'text-white font-semibold' : 'text-white/85'"
        :style="
          vocalChannel === 'L' && !vocalReduce
            ? 'background: rgba(255,46,107,0.35); border: 1px solid rgba(255,46,107,0.65)'
            : 'background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)'
        "
        @click="setChan('L')"
      >
        只 L
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium transition-all active:scale-[0.96]"
        :class="vocalChannel === 'both' && !vocalReduce ? 'text-white font-semibold' : 'text-white/85'"
        :style="
          vocalChannel === 'both' && !vocalReduce
            ? 'background: rgba(255,46,107,0.35); border: 1px solid rgba(255,46,107,0.65)'
            : 'background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)'
        "
        @click="setChan('both')"
      >
        双声道
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium transition-all active:scale-[0.96]"
        :class="vocalChannel === 'R' && !vocalReduce ? 'text-white font-semibold' : 'text-white/85'"
        :style="
          vocalChannel === 'R' && !vocalReduce
            ? 'background: rgba(255,46,107,0.35); border: 1px solid rgba(255,46,107,0.65)'
            : 'background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)'
        "
        @click="setChan('R')"
      >
        只 R
      </button>
    </div>

    <div class="grid grid-cols-4 gap-1.5">
      <button
        class="rounded-full py-2 text-xs font-medium text-white/85 transition-all active:scale-[0.96]"
        style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)"
        @click="doReplay"
      >
        ↻ 重唱
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium text-white/85 transition-all active:scale-[0.96]"
        style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)"
        @click="doReopen"
      >
        🔁 重开
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium text-cyan-200 transition-all active:scale-[0.96]"
        style="background: rgba(34,211,238,0.12); border: 1px solid rgba(34,211,238,0.28)"
        title="缓存优先 + 点歌人公平轮转打乱待唱队列"
        @click="doShuffle"
      >
        🔀 打乱
      </button>
      <button
        class="rounded-full py-2 text-xs font-medium text-white/85 transition-all active:scale-[0.96]"
        style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)"
        @click="doSkip"
      >
        ⏭ 切歌
      </button>
    </div>

    <div class="space-y-2 pt-2">
      <div class="flex items-center justify-between text-xs">
        <span class="text-white/55 font-medium">🔊 音量</span>
        <span class="font-mono tabular-nums text-white/85 font-semibold">{{ volume }}%</span>
      </div>
      <div class="flex items-center gap-2">
        <button
          type="button"
          class="px-2.5 py-1 rounded-full text-xs bg-white/5 border border-white/10 text-white/85 active:scale-95 shrink-0"
          @click="stepVolume(-20)"
        >
          -20
        </button>
        <input
          v-model.number="volume"
          type="range"
          min="0"
          max="300"
          class="flex-1"
          @input="onVolume"
        />
        <button
          type="button"
          class="px-2.5 py-1 rounded-full text-xs bg-white/5 border border-white/10 text-white/85 active:scale-95 shrink-0"
          @click="stepVolume(20)"
        >
          +20
        </button>
      </div>
    </div>

    <!-- Lyrics controls: toggle on/off, time sync offset, manual re-search -->
    <div class="pt-2 border-t border-border/40 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <button
          class="flex-1 rounded-full py-2 text-xs font-medium transition-all active:scale-[0.96]"
          :class="showLyrics ? 'text-cyan-200' : 'text-white/60'"
          :style="
            showLyrics
              ? 'background: rgba(34,211,238,0.18); border: 1px solid rgba(34,211,238,0.4)'
              : 'background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)'
          "
          @click="doToggleLyrics"
        >
          💬 {{ showLyrics ? "歌词：已显示（点隐藏）" : "歌词：已隐藏（点开启）" }}
        </button>
      </div>
      <div class="grid grid-cols-5 gap-1.5 text-[11px]">
        <button
          class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
          title="歌词提前 2 秒"
          @click="doLyricsOffset(-2)"
        >
          -2s
        </button>
        <button
          class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
          title="歌词提前 0.5 秒"
          @click="doLyricsOffset(-0.5)"
        >
          -0.5s
        </button>
        <button
          class="rounded-full py-1.5 font-mono tabular-nums active:scale-95"
          :class="lyricsOffset !== 0 ? 'text-cyan-300 bg-cyan-500/15 border border-cyan-400/35' : 'text-white/65 bg-white/5 border border-white/10'"
          title="重置时间偏移"
          @click="doResetLyricsOffset"
        >
          {{ lyricsOffset > 0 ? `+${lyricsOffset.toFixed(1)}s` : `${lyricsOffset.toFixed(1)}s` }}
        </button>
        <button
          class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
          title="歌词延后 0.5 秒"
          @click="doLyricsOffset(0.5)"
        >
          +0.5s
        </button>
        <button
          class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
          title="歌词延后 2 秒"
          @click="doLyricsOffset(2)"
        >
          +2s
        </button>
      </div>
      <!-- Video Lead: delay audio in Web Audio so burned-in MV subtitles show earlier -->
      <div class="space-y-1 pt-0.5">
        <div class="flex items-center justify-between text-[11px] text-white/60 px-0.5">
          <span>🎬 视频提前（非KTV带字MV用）</span>
          <span v-if="videoLead > 0" class="text-amber-300">+{{ videoLead.toFixed(1) }}s</span>
        </div>
        <div class="grid grid-cols-5 gap-1.5 text-[11px]">
          <button
            class="rounded-full py-1.5 text-white/75 bg-white/5 border border-white/10 active:scale-95"
            title="重置为音画同步"
            @click="doResetVideoLead"
          >
            同步
          </button>
          <button
            class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
            title="视频提前减少 0.5 秒"
            @click="doVideoLead(-0.5)"
          >
            -0.5s
          </button>
          <button
            class="rounded-full py-1.5 font-mono active:scale-95"
            :class="videoLead > 0 ? 'text-amber-300 bg-amber-500/15 border border-amber-400/40' : 'text-white/65 bg-white/5 border border-white/10'"
            title="点击重置音画同步"
            @click="doResetVideoLead"
          >
            +{{ videoLead.toFixed(1) }}s
          </button>
          <button
            class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
            title="视频提前增加 0.5 秒"
            @click="doVideoLead(0.5)"
          >
            +0.5s
          </button>
          <button
            class="rounded-full py-1.5 text-white/80 bg-white/5 border border-white/10 active:scale-95"
            title="视频提前增加 1 秒"
            @click="doVideoLead(1)"
          >
            +1.0s
          </button>
        </div>
      </div>
      <div class="flex gap-1.5">
        <input
          v-model="lyricsQuery"
          type="text"
          placeholder="歌词不对/找不到？搜歌名重配"
          class="flex-1 min-w-0 px-3 py-1.5 rounded-full text-xs bg-white/5 border border-white/10 text-white placeholder-white/40 focus:outline-none focus:border-cyan-400/50"
          @keyup.enter="doSearchLyrics"
        />
        <button
          class="px-3 py-1.5 rounded-full text-xs font-medium bg-white/10 hover:bg-white/20 text-white/90 shrink-0"
          @click="doSearchLyrics"
        >
          搜词
        </button>
      </div>

      <!-- Candidate lyrics switcher (syncs with TV) -->
      <div
        v-if="lyricsMatchedLabel || lyricsCandidates.length > 0"
        class="rounded-2xl px-3 py-2 space-y-2 bg-white/5 border border-white/10 text-[11px]"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="truncate text-white/75">
            {{ customLyricsActive ? "📝 手机自定义歌词投屏中" : `当前：${lyricsMatchedLabel || "已匹配"}` }}
          </span>
          <div v-if="lyricsCandidates.length > 0" class="flex items-center gap-1 shrink-0">
            <button
              v-if="lyricsCandidates.length > 1"
              type="button"
              class="px-2 py-0.5 rounded-full bg-white/10 text-white/85 active:scale-95"
              @click="selectLyricsCandidate(lyricsCandIdx - 1)"
            >
              ◀
            </button>
            <button
              type="button"
              class="px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-200 border border-cyan-400/35"
              @click="candidatesOpen = !candidatesOpen"
            >
              选版本 {{ lyricsCandIdx + 1 }}/{{ lyricsCandidates.length }} {{ candidatesOpen ? "▴" : "▾" }}
            </button>
            <button
              v-if="lyricsCandidates.length > 1"
              type="button"
              class="px-2 py-0.5 rounded-full bg-white/10 text-white/85 active:scale-95"
              @click="selectLyricsCandidate(lyricsCandIdx + 1)"
            >
              ▶
            </button>
          </div>
        </div>
        <div v-if="candidatesOpen && lyricsCandidates.length > 0" class="space-y-1 max-h-40 overflow-y-auto pt-1 border-t border-white/10">
          <button
            v-for="(c, i) in lyricsCandidates"
            :key="`${c.source}-${c.title}-${i}`"
            type="button"
            class="w-full text-left px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 transition-colors"
            :class="
              !customLyricsActive && i === lyricsCandIdx
                ? 'bg-cyan-500/20 text-white border border-cyan-400/40'
                : 'bg-black/20 text-white/75 hover:bg-white/10'
            "
            @click="selectLyricsCandidate(i)"
          >
            <span class="truncate">{{ i + 1 }}. {{ c.title }}<span v-if="c.artist" class="text-white/50"> - {{ c.artist }}</span></span>
            <span class="shrink-0 text-[10px] font-mono text-white/55">
              {{ c.source }}·{{ c.synced_count > 0 ? `${c.synced_count}行` : "纯文本" }}
            </span>
          </button>
        </div>
      </div>

      <!-- Plain/Custom lyrics manual line nudge -->
      <div v-if="activeCandIsPlain" class="grid grid-cols-2 gap-1.5 text-[11px]">
        <button
          type="button"
          class="rounded-full py-1.5 bg-cyan-500/15 border border-cyan-400/30 text-cyan-200 active:scale-95"
          @click="stepPlainLyrics(-1)"
        >
          ⬆ 提词上一句
        </button>
        <button
          type="button"
          class="rounded-full py-1.5 bg-cyan-500/15 border border-cyan-400/30 text-cyan-200 active:scale-95"
          @click="stepPlainLyrics(1)"
        >
          ⬇ 提词下一句
        </button>
      </div>

      <!-- Backup: Paste any large lyrics text from phone directly to TV -->
      <div class="rounded-2xl bg-white/5 border border-white/10 px-3 py-2 space-y-2">
        <button
          type="button"
          class="w-full flex items-center justify-between text-[11px] text-white/80 hover:text-white"
          @click="customLyricsOpen = !customLyricsOpen"
        >
          <span>📝 手机贴大段歌词直接投屏（终极备用）</span>
          <span>{{ customLyricsOpen ? "▾" : "▸" }}</span>
        </button>
        <div v-if="customLyricsOpen" class="space-y-2 pt-1">
          <textarea
            v-model="customLyricsText"
            rows="5"
            placeholder="从 QQ音乐 / 网易云 / 浏览器复制整段歌词粘到这里（支持纯文本换行或带 [00:12.00] 的 LRC）..."
            class="w-full rounded-xl p-2.5 text-xs bg-black/35 border border-white/15 text-white placeholder-white/35 focus:outline-none focus:border-cyan-400/50 resize-y"
          ></textarea>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="flex-1 rounded-full py-2 text-xs font-semibold text-white active:scale-[0.97]"
              style="background: linear-gradient(135deg, #06b6d4, #6366f1)"
              @click="sendCustomLyrics"
            >
              📺 投屏到电视
            </button>
            <button
              v-if="customLyricsActive"
              type="button"
              class="px-3 py-2 rounded-full text-xs text-white/75 bg-white/10 hover:bg-white/20"
              @click="clearCustomLyrics"
            >
              恢复匹配
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 3-band EQ. Collapsed by default to keep the panel compact. -->
    <div class="pt-1 border-t border-border/40 space-y-2">
      <button
        class="w-full flex items-center justify-between text-[11px] text-muted hover:text-white transition-colors"
        @click="eqOpen = !eqOpen"
      >
        <span>🎚 音效 (低/中/高频)</span>
        <span class="tabular-nums">
          {{ eqLow }} / {{ eqMid }} / {{ eqHigh }} dB
          <span class="ml-1">{{ eqOpen ? "▾" : "▸" }}</span>
        </span>
      </button>
      <div v-if="eqOpen" class="space-y-1.5">
        <div class="grid grid-cols-[1.5rem_1fr_2.25rem] items-center gap-2">
          <span class="text-[11px] text-muted">低</span>
          <input
            v-model.number="eqLow"
            type="range" min="-12" max="12" step="1"
            class="w-full" @input="pushEq"
          />
          <span class="text-[11px] tabular-nums text-right">{{ eqLow }}</span>
        </div>
        <div class="grid grid-cols-[1.5rem_1fr_2.25rem] items-center gap-2">
          <span class="text-[11px] text-muted">中</span>
          <input
            v-model.number="eqMid"
            type="range" min="-12" max="12" step="1"
            class="w-full" @input="pushEq"
          />
          <span class="text-[11px] tabular-nums text-right">{{ eqMid }}</span>
        </div>
        <div class="grid grid-cols-[1.5rem_1fr_2.25rem] items-center gap-2">
          <span class="text-[11px] text-muted">高</span>
          <input
            v-model.number="eqHigh"
            type="range" min="-12" max="12" step="1"
            class="w-full" @input="pushEq"
          />
          <span class="text-[11px] tabular-nums text-right">{{ eqHigh }}</span>
        </div>
        <button
          class="btn-ghost text-[11px] py-1 w-full"
          @click="resetEq"
        >
          归零 / 关闭 EQ
        </button>
      </div>
    </div>
  </div>
</template>
