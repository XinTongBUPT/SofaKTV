<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { api, type HistoryItem } from "../lib/api";
import { onWs, type ManagerTask } from "../lib/ws";
import QueueList from "../components/QueueList.vue";
import { bi } from "../lib/i18n";

type Tab = "queue" | "history" | "downloads";
const tab = ref<Tab>("queue");
const historyItems = ref<HistoryItem[]>([]);
const historyLoading = ref(false);

// --- Play queue (only used to show count next to the tab label) ----------
const queueLength = ref(0);

// --- Download manager state ---------------------------------------------
const tasks = ref<Map<number, ManagerTask>>(new Map());
const aborting = ref(false);
const error = ref("");

async function loadDownloadState() {
  try {
    const r = await api.downloadState();
    const m = new Map<number, ManagerTask>();
    for (const t of r.tasks) m.set(t.id, t as ManagerTask);
    tasks.value = m;
  } catch {
    /* ws will fill in */
  }
}

async function refreshQueueCount() {
  try {
    const res = await api.listQueue();
    queueLength.value = res.items.length;
  } catch {
    /* ignore */
  }
}

async function loadHistory() {
  historyLoading.value = true;
  try {
    const res = await api.history();
    historyItems.value = res.items ?? [];
  } catch {
    /* ignore */
  } finally {
    historyLoading.value = false;
  }
}

async function requeueHistory(it: HistoryItem, top = false) {
  try {
    await api.enqueue(it.song.id, { top });
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

async function deleteHistoryCache(it: HistoryItem) {
  try {
    await api.deleteSongCache(it.song.id);
    it.song.cached = 0;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

const counts = computed(() => {
  const c = { queued: 0, downloading: 0, done: 0, failed: 0, skipped: 0 };
  for (const t of tasks.value.values()) c[t.state]++;
  return c;
});

const taskList = computed(() => {
  const order: Record<ManagerTask["state"], number> = {
    downloading: 0,
    queued: 1,
    skipped: 2,
    done: 2,
    failed: 3,
  };
  return [...tasks.value.values()].sort(
    (a, b) => order[a.state] - order[b.state],
  );
});

// --- WS subscriptions ---------------------------------------------------
let unsub: (() => void) | null = null;
onMounted(() => {
  refreshQueueCount();
  loadDownloadState();
  loadHistory();
  unsub = onWs((msg) => {
    if (msg.type === "queue.updated") {
      refreshQueueCount();
    } else if (msg.type === "player.score") {
      loadHistory();
    } else if (msg.type === "downloads.snapshot") {
      const m = new Map<number, ManagerTask>();
      for (const t of msg.payload.tasks) m.set(t.id, t);
      tasks.value = m;
    } else if (msg.type === "downloads.task") {
      const m = new Map(tasks.value);
      m.set(msg.payload.id, msg.payload);
      tasks.value = m;
    }
  });
});
onUnmounted(() => unsub?.());

async function abortDownloads() {
  if (!confirm(bi("取消所有正在下载的任务?", "Cancel all active downloads?"))) return;
  aborting.value = true;
  try {
    await api.abortDownloads();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    aborting.value = false;
  }
}

// --- Helpers ------------------------------------------------------------
function fmtBytes(b: number | null): string {
  if (!b || b <= 0) return "0 B";
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
function progressPct(t: ManagerTask): number {
  if (t.state === "done" || t.state === "skipped" || t.state === "failed")
    return 100;
  if (!t.bytesTotal) return 0;
  return Math.min(100, Math.floor((t.bytesWritten / t.bytesTotal) * 100));
}
function statusIcon(state: ManagerTask["state"]): string {
  return { queued: "⏸", downloading: "⟳", done: "✓", skipped: "⊘", failed: "✗" }[state];
}
</script>

<template>
  <div class="p-4 space-y-3">
    <!-- Tab switcher: underline pill style -->
    <div class="flex items-stretch gap-6 text-sm pt-2 pb-1">
      <button
        class="relative pb-2 font-semibold transition-colors"
        :class="tab === 'queue' ? 'text-white' : 'text-white/45'"
        @click="tab = 'queue'"
      >
        {{ bi("播放队列", "Queue") }}
        <span class="ml-1 text-xs font-normal tabular-nums opacity-70">
          {{ queueLength }}
        </span>
        <span
          v-if="tab === 'queue'"
          class="absolute left-0 right-0 bottom-0 h-0.5 rounded-full"
          style="background: linear-gradient(90deg, #ff2e6b, #d946ef)"
        ></span>
      </button>
      <button
        class="relative pb-2 font-semibold transition-colors"
        :class="tab === 'history' ? 'text-white' : 'text-white/45'"
        @click="tab = 'history'; loadHistory()"
      >
        {{ bi("已唱回顾", "History") }}
        <span
          v-if="historyItems.length > 0"
          class="ml-1 text-xs font-normal tabular-nums opacity-70"
        >
          {{ historyItems.length }}
        </span>
        <span
          v-if="tab === 'history'"
          class="absolute left-0 right-0 bottom-0 h-0.5 rounded-full"
          style="background: linear-gradient(90deg, #ff2e6b, #d946ef)"
        ></span>
      </button>
      <button
        class="relative pb-2 font-semibold transition-colors"
        :class="tab === 'downloads' ? 'text-white' : 'text-white/45'"
        @click="tab = 'downloads'"
      >
        {{ bi("正在下载", "Downloads") }}
        <span
          v-if="counts.downloading + counts.queued > 0"
          class="ml-1 text-xs font-normal tabular-nums"
          style="color: #22d3ee"
        >
          {{ counts.downloading + counts.queued }}
        </span>
        <span
          v-if="tab === 'downloads'"
          class="absolute left-0 right-0 bottom-0 h-0.5 rounded-full"
          style="background: linear-gradient(90deg, #ff2e6b, #d946ef)"
        ></span>
      </button>
    </div>

    <div v-if="error" class="text-red-400 text-sm">{{ error }}</div>

    <!-- ===== Play queue tab — reuses the shared QueueList component ===== -->
    <div v-if="tab === 'queue'">
      <QueueList variant="full" />
    </div>

    <!-- ===== Session history tab ===== -->
    <div v-else-if="tab === 'history'" class="space-y-2">
      <div v-if="historyLoading && !historyItems.length" class="text-sm text-muted">
        {{ bi("加载中...", "Loading...") }}
      </div>
      <div v-else-if="!historyItems.length" class="text-center text-muted text-sm py-10">
        {{ bi("还没有唱完的歌，唱完一首会出现在这里", "No finished songs yet") }}
      </div>
      <ul v-else class="space-y-2">
        <li
          v-for="h in historyItems"
          :key="`${h.song.id}-${h.played_at}`"
          class="bg-panel rounded-xl px-3 py-2.5 flex items-center gap-3 border border-white/5"
        >
          <div class="flex-1 min-w-0">
            <div class="truncate text-sm font-medium">{{ h.song.title }}</div>
            <div class="text-[11px] text-muted truncate flex items-center gap-1.5 mt-0.5">
              <span
                v-if="h.rank && h.score"
                class="px-1.5 py-px rounded text-[10px] font-semibold text-amber-300"
                style="background: rgba(251,191,36,0.14); border: 1px solid rgba(251,191,36,0.35)"
              >
                {{ h.rank }} · {{ h.score }}{{ bi("分", " pts") }}
              </span>
              <span v-if="h.added_by && !h.added_by.startsWith('c-')">{{ h.added_by }}</span>
              <span class="truncate">{{ h.song.artist }}</span>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button
              v-if="h.song.cached && h.song.cloud_path?.startsWith('online://')"
              class="text-[11px] text-white/45 hover:text-rose-300 px-2 py-1 rounded"
              :title="bi('删除这个缓存版本', 'Delete cached file')"
              @click="deleteHistoryCache(h)"
            >
              {{ bi("删缓存", "Uncache") }}
            </button>
            <button
              class="text-[11px] text-white/75 hover:text-white px-2.5 py-1 rounded-full bg-white/5 border border-white/10"
              @click="requeueHistory(h, true)"
            >
              ↑ {{ bi("置顶", "Top") }}
            </button>
            <button
              class="text-[11px] text-white px-3 py-1 rounded-full font-medium"
              style="background: linear-gradient(135deg, #ff2e6b, #d946ef)"
              @click="requeueHistory(h, false)"
            >
              {{ bi("再点", "Again") }}
            </button>
          </div>
        </li>
      </ul>
    </div>

    <!-- ===== Downloads tab ===== -->
    <div v-else-if="tab === 'downloads'">
      <div class="grid grid-cols-4 gap-2 text-sm mb-3">
        <div class="bg-white/5 rounded p-2 text-center">
          <div class="text-xs text-muted">{{ bi("排队", "Queued") }}</div>
          <div class="text-lg font-mono">{{ counts.queued }}</div>
        </div>
        <div class="bg-white/5 rounded p-2 text-center">
          <div class="text-xs text-muted">{{ bi("下载中", "Active") }}</div>
          <div class="text-lg font-mono text-blue-400">
            {{ counts.downloading }}
          </div>
        </div>
        <div class="bg-white/5 rounded p-2 text-center">
          <div class="text-xs text-muted">{{ bi("完成", "Done") }}</div>
          <div class="text-lg font-mono text-green-400">
            {{ counts.done + counts.skipped }}
          </div>
        </div>
        <div class="bg-white/5 rounded p-2 text-center">
          <div class="text-xs text-muted">{{ bi("失败", "Failed") }}</div>
          <div class="text-lg font-mono text-red-400">{{ counts.failed }}</div>
        </div>
      </div>

      <button
        v-if="counts.downloading + counts.queued > 0"
        class="btn-ghost text-xs px-3 py-1 mb-2"
        :disabled="aborting"
        @click="abortDownloads"
      >
        {{ aborting ? "..." : bi("取消所有", "Cancel All") }}
      </button>

      <div v-if="!taskList.length" class="text-center text-muted text-sm mt-8">
        {{ bi("暂无下载任务。", "No download tasks.") }}
      </div>
      <ul v-else class="space-y-2">
        <li v-for="t in taskList" :key="t.id" class="card space-y-1">
          <div class="flex items-center gap-2">
            <span class="shrink-0 w-4 text-center">
              {{ statusIcon(t.state) }}
            </span>
            <div class="flex-1 min-w-0">
              <div class="truncate">{{ t.title }}</div>
              <div class="text-xs text-muted truncate">{{ t.artist }}</div>
            </div>
            <span class="text-xs text-muted shrink-0 font-mono">
              <template v-if="t.state === 'downloading'">
                {{ fmtBytes(t.bytesWritten) }} /
                {{ fmtBytes(t.bytesTotal || t.size_bytes) }} ·
                {{ progressPct(t) }}%
              </template>
              <template v-else-if="t.state === 'done'">
                {{ fmtBytes(t.bytesWritten) }}
              </template>
              <template v-else-if="t.state === 'skipped'">{{ bi("已存在", "Cached") }}</template>
              <template v-else-if="t.state === 'failed'">{{ bi("失败", "Failed") }}</template>
              <template v-else>{{ fmtBytes(t.size_bytes) }}</template>
            </span>
          </div>
          <div
            v-if="t.state !== 'queued'"
            class="h-1 bg-black/40 rounded overflow-hidden"
          >
            <div
              class="h-full transition-all"
              :class="{
                'bg-blue-500': t.state === 'downloading',
                'bg-green-500': t.state === 'done' || t.state === 'skipped',
                'bg-red-500': t.state === 'failed',
              }"
              :style="{ width: progressPct(t) + '%' }"
            />
          </div>
          <div v-if="t.error" class="text-xs text-red-400 truncate">
            {{ t.error }}
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>
