<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { api, type QueueItem, type DownloadTask } from "../lib/api";
import { onWs } from "../lib/ws";
import { bi } from "../lib/i18n";

withDefaults(
  defineProps<{
    /** "compact" hides 删除/置顶 buttons (TV display); "full" shows them (phone) */
    variant?: "compact" | "full";
    /** Limit number of items rendered */
    limit?: number;
  }>(),
  { variant: "full", limit: 0 },
);

const items = ref<QueueItem[]>([]);
const error = ref("");
const shuffleNotice = ref("");

async function refresh() {
  try {
    const res = await api.listQueue();
    items.value = res.items;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

let unsub: (() => void) | null = null;
onMounted(() => {
  refresh();
  unsub = onWs((msg) => {
    if (msg.type === "queue.updated") {
      refresh();
    } else if (msg.type === "download.progress") {
      const task = msg.payload as DownloadTask;
      const item = items.value.find((i) => i.song.id === task.song_id);
      if (item) item.download = task;
    }
  });
});
onUnmounted(() => unsub?.());

async function remove(it: QueueItem) {
  await api.removeQueue(it.queue_id);
  await refresh();
}
async function toTop(it: QueueItem) {
  await api.moveToFront(it.queue_id);
  await refresh();
}
const canShuffle = computed(
  () => items.value.filter((it) => !it.is_current).length >= 2,
);
async function shuffleAll() {
  if (!canShuffle.value) return;
  try {
    const res = await api.shuffleQueue();
    items.value = res.items;
    shuffleNotice.value = bi("已按缓存优先 + 点歌人轮转打乱", "Shuffled (cached first + fair rotation)");
    setTimeout(() => {
      shuffleNotice.value = "";
    }, 1800);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

function pct(t: DownloadTask | null): number {
  if (!t) return 0;
  return Math.round((t.progress ?? 0) * 100);
}
function dlLabel(t: DownloadTask | null): string {
  if (!t) return "";
  if (t.status === "done") return bi("已缓存", "Cached");
  if (t.status === "pending") return bi("排队", "Queued");
  if (t.status === "downloading") return `${pct(t)}%`;
  if (t.status === "failed") return bi("失败", "Failed");
  return "";
}
function dlClass(t: DownloadTask | null): string {
  if (!t) return "text-muted";
  if (t.status === "done") return "text-emerald-400";
  if (t.status === "failed") return "text-rose-400";
  if (t.status === "downloading") return "text-accent";
  return "text-muted";
}
</script>

<template>
  <div>
    <div
      v-if="!items.length"
      class="text-center py-12 space-y-3"
    >
      <div class="text-5xl opacity-60">🎵</div>
      <div class="text-base font-medium text-white/75">{{ bi("队列空空如也", "Queue is empty") }}</div>
      <div class="text-xs text-white/40">{{ bi("去搜歌 tab 点几首开始吧", "Search for songs to add them to the queue") }}</div>
    </div>

    <div v-if="error" class="text-rose-400 text-sm">{{ error }}</div>

    <div v-if="variant === 'full' && items.length > 0" class="flex items-center justify-between gap-2 mb-2">
      <span class="text-[11px] text-cyan-300/90 truncate">{{ shuffleNotice }}</span>
      <div class="flex items-center gap-2 shrink-0">
        <button
          type="button"
          class="text-xs px-2.5 py-1 rounded-full transition-colors"
          :class="canShuffle ? 'text-cyan-200 hover:text-white active:scale-95' : 'text-white/35 cursor-not-allowed'"
          :style="
            canShuffle
              ? 'background: rgba(34,211,238,0.14); border: 1px solid rgba(34,211,238,0.32)'
              : 'background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.06)'
          "
          :disabled="!canShuffle"
          :title="canShuffle ? bi('缓存优先 + 点歌人公平轮转打乱后续队列', 'Fairly shuffle queue prioritizing cached tracks') : bi('至少需要 2 首待唱歌曲才能打乱', 'Need at least 2 upcoming songs to shuffle')"
          @click="shuffleAll"
        >
          🔀 {{ bi("随机打乱", "Shuffle") }}
        </button>
      </div>
    </div>

    <ul class="space-y-2">
      <li
        v-for="it in (limit ? items.slice(0, limit) : items)"
        :key="it.queue_id"
        class="bg-panel rounded-xl px-3 py-2.5 border border-transparent transition-colors"
        :class="
          it.is_current
            ? 'ring-1 ring-accent/60 border-accent/30 bg-accent/5'
            : ''
        "
      >
        <div class="flex items-center gap-3">
          <div
            class="w-8 h-8 rounded-lg shrink-0 grid place-items-center text-xs font-bold"
            :class="
              it.is_current
                ? 'bg-accent text-white'
                : 'bg-elevated text-muted'
            "
          >
            <span v-if="it.is_current">▶</span>
            <span v-else>{{ it.position }}</span>
          </div>
          <div class="flex-1 min-w-0">
            <div class="truncate text-sm font-medium">{{ it.song.title }}</div>
            <div class="text-[11px] text-muted truncate flex items-center gap-1.5">
              <span
                v-if="it.song.cached === 1"
                class="px-1.5 py-px rounded text-[10px] font-medium text-emerald-300 shrink-0"
                style="background: rgba(16,185,129,0.16); border: 1px solid rgba(16,185,129,0.35)"
              >
                ⚡ {{ bi("秒播", "Cached") }}
              </span>
              <span
                v-else-if="it.song.cloud_path?.startsWith('online://')"
                class="px-1.5 py-px rounded text-[10px] text-amber-300/90 shrink-0"
                style="background: rgba(245,158,11,0.14); border: 1px solid rgba(245,158,11,0.3)"
              >
                {{ bi("预缓存中", "Caching") }}
              </span>
              <span
                v-if="it.song.audio_layout === 'dual-L' || it.song.audio_layout === 'dual-R'"
                class="px-1.5 py-px rounded text-[10px] font-medium text-cyan-200 shrink-0"
                style="background: rgba(6,182,212,0.15); border: 1px solid rgba(6,182,212,0.3)"
              >
                🎹 {{ bi("纯伴奏轨", "Dual-Ch Inst") }}
              </span>
              <span class="truncate">
                {{ it.song.artist }}<span v-if="it.song.lang"> · {{ it.song.lang }}</span>
              </span>
              <span
                v-if="it.added_by && !it.added_by.startsWith('c-')"
                class="px-1.5 py-px rounded text-[10px] text-cyan-200/90 shrink-0"
                style="background: rgba(34,211,238,0.12); border: 1px solid rgba(34,211,238,0.28)"
              >
                {{ it.added_by }}
              </span>
            </div>
          </div>
          <div
            v-if="variant === 'full'"
            class="flex items-center gap-1.5 shrink-0"
          >
            <button
              v-if="!it.is_current && it.position !== 1"
              class="text-[11px] text-muted hover:text-white px-2 py-1 rounded transition-colors"
              @click="toTop(it)"
            >
              ↑ {{ bi("置顶", "Top") }}
            </button>
            <button
              class="text-[11px] text-muted hover:text-rose-400 px-2 py-1 rounded transition-colors"
              @click="remove(it)"
            >
              {{ bi("删除", "Remove") }}
            </button>
          </div>
          <div
            v-else-if="it.download"
            class="text-[11px] shrink-0"
            :class="dlClass(it.download)"
          >
            {{ dlLabel(it.download) }}
          </div>
        </div>

        <div
          v-if="
            variant === 'full' &&
            it.download &&
            it.download.status !== 'done'
          "
          class="flex items-center gap-2 mt-2"
        >
          <div class="flex-1 h-1 bg-black/30 rounded overflow-hidden">
            <div
              class="h-full transition-all"
              :class="
                it.download.status === 'failed'
                  ? 'bg-rose-500'
                  : 'bg-accent'
              "
              :style="{ width: pct(it.download) + '%' }"
            ></div>
          </div>
          <div class="text-[11px] w-16 text-right" :class="dlClass(it.download)">
            {{ dlLabel(it.download) }}
          </div>
        </div>
      </li>
    </ul>
  </div>
</template>
