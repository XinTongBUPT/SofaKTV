<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed } from "vue";
import { useRouter } from "vue-router";
import { api, type Song } from "../lib/api";
import { onWs } from "../lib/ws";
import { bi } from "../lib/i18n";

const router = useRouter();
const song = ref<Song | null>(null);
const position = ref(0);
const duration = ref(0);
const channel = ref<"L" | "R" | "both">("both");
const vocalReduce = ref(false);
const isOnline = ref(false);
const pitch = ref(0);

async function refresh() {
  try {
    const s = await api.player();
    song.value = s.current_song;
    if (typeof s.position === "number") position.value = s.position;
    if (typeof s.duration === "number") duration.value = s.duration;
    if (s.vocal_channel) channel.value = s.vocal_channel;
    if (typeof s.vocal_reduce === "boolean") vocalReduce.value = s.vocal_reduce;
    if (typeof s.is_online === "boolean") isOnline.value = s.is_online;
    if (typeof s.pitch === "number") pitch.value = s.pitch;
  } catch {
    /* ignore */
  }
}

let unsub: (() => void) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  refresh();
  unsub = onWs((m) => {
    if (m.type === "player.state") {
      const p = m.payload as {
        current_song: Song | null;
        vocal_channel?: "L" | "R" | "both";
        vocal_reduce?: boolean;
        is_online?: boolean;
        pitch?: number;
      };
      song.value = p.current_song;
      if (p.vocal_channel) channel.value = p.vocal_channel;
      if (typeof p.vocal_reduce === "boolean") vocalReduce.value = p.vocal_reduce;
      if (typeof p.is_online === "boolean") isOnline.value = p.is_online;
      if (typeof p.pitch === "number") pitch.value = p.pitch;
    }
  });
  timer = setInterval(refresh, 2000);
});
onUnmounted(() => {
  unsub?.();
  if (timer) clearInterval(timer);
});

const progressPct = computed(() =>
  duration.value > 0
    ? Math.min(100, (position.value / duration.value) * 100)
    : 0,
);

// "orig" when vocals are active, else "inst" / "reduced".
const vocalMode = computed<"orig" | "inst" | "reduced">(() => {
  if (!song.value) return "orig";
  if (isOnline.value) return vocalReduce.value ? "reduced" : "orig";
  if (channel.value === "both") return "orig";
  return channel.value === song.value.vocal_channel ? "orig" : "inst";
});
const vocalModeLabel = computed(() =>
  vocalMode.value === "reduced"
    ? bi("消音", "Reduced")
    : vocalMode.value === "inst"
      ? bi("伴唱", "Inst")
      : bi("原唱", "Orig"),
);

function open() {
  router.push("/now");
}
async function skip() {
  await api.skip();
}
async function toggleVocal() {
  if (isOnline.value) {
    vocalReduce.value = !vocalReduce.value;
  } else {
    channel.value = channel.value === "L" ? "R" : channel.value === "R" ? "L" : "R";
  }
  await api.toggleVocal();
}
</script>

<template>
  <div
    v-if="song"
    class="fixed left-2 right-2 bottom-[calc(84px+env(safe-area-inset-bottom))] z-20 animate-slide-up"
  >
    <div
      class="bg-panel/95 backdrop-blur-md rounded-2xl px-3 py-2.5 shadow-deep border border-border/60 flex items-center gap-3"
      @click="open"
    >
      <div
        class="w-10 h-10 rounded-lg bg-accent/20 grid place-items-center text-lg shrink-0"
      >
        🎤
      </div>
      <div class="flex-1 min-w-0">
        <div class="truncate text-sm font-medium">{{ song.title }}</div>
        <div class="text-[11px] text-muted truncate">{{ song.artist }}</div>
        <div class="mt-1 h-0.5 bg-black/30 rounded overflow-hidden">
          <div
            class="h-full bg-accent transition-all"
            :style="{ width: progressPct + '%' }"
          ></div>
        </div>
      </div>
      <div class="flex items-center gap-1.5 shrink-0" @click.stop>
        <!-- Original/accompaniment toggle: shows the CURRENT mode, tap to switch -->
        <button
          class="btn-icon !w-auto !h-9 px-3 text-xs font-medium flex items-center gap-1 whitespace-nowrap"
          :class="vocalMode !== 'orig' ? 'text-accent' : ''"
          :title="bi('点击切换 原唱/伴唱', 'Toggle Vocals / Instrumental')"
          @click="toggleVocal"
        >
          🎙<span>{{ vocalModeLabel }}</span>
        </button>
        <button
          class="btn-icon !w-9 !h-9 text-sm"
          :title="bi('切歌', 'Next song')"
          @click="skip"
        >
          ⏭
        </button>
      </div>
    </div>
  </div>
</template>
