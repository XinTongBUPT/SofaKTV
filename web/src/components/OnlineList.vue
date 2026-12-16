<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch, computed } from "vue";
import { api, type OnlineResult, type OnlineHotCategory } from "../lib/api";
import { onWs } from "../lib/ws";
import { bi } from "../lib/i18n";

const props = withDefaults(defineProps<{ compact?: boolean }>(), {
  compact: false,
});

const KTV_MODE_STORAGE_KEY = "ktv_search_accompaniment_priority";
function loadSavedKtvMode(): boolean {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KTV_MODE_STORAGE_KEY) : null;
    if (raw === "0") return false;
    if (raw === "1") return true;
  } catch {
    /* ignore */
  }
  return true;
}

const source = ref<"yt" | "bili" | "dy">("yt");
const category = ref<OnlineHotCategory>("new");
const ktvMode = ref(loadSavedKtvMode());
const q = ref("");
const results = ref<OnlineResult[]>([]);
const loading = ref(false);
const error = ref("");
const queuedIds = ref<Set<string>>(new Set());
const status = ref<{
  yt_dlp_installed: boolean;
  youtube_enabled: boolean;
  bilibili_enabled?: boolean;
  douyin_enabled: boolean;
} | null>(null);
const mode = ref<"hot" | "search">("hot");

const availableSources = computed(() => {
  const list: Array<{ id: "yt" | "bili" | "dy"; label: string }> = [];
  if (!status.value || status.value.youtube_enabled) {
    list.push({ id: "yt", label: "▶ YouTube" });
  }
  if (!status.value || status.value.bilibili_enabled !== false) {
    list.push({ id: "bili", label: bi("📺 B站", "📺 Bilibili") });
  }
  if (status.value?.douyin_enabled) {
    list.push({ id: "dy", label: bi("🎵 抖音", "🎵 Douyin") });
  }
  return list;
});

const HOT_TABS = computed<Array<{ id: OnlineHotCategory; label: string }>>(() => [
  { id: "new", label: bi("新歌速递", "New Hits") },
  { id: "zh", label: bi("华语KTV", "Mandopop KTV") },
  { id: "en", label: bi("英文Party", "English Party") },
  { id: "hk", label: bi("粤语经典", "Cantopop") },
]);

async function loadStatus() {
  try {
    status.value = await api.onlineStatus();
    if (
      availableSources.value.length > 0 &&
      !availableSources.value.some((s) => s.id === source.value)
    ) {
      source.value = availableSources.value[0].id;
    }
  } catch {
    /* not fatal */
  }
}

async function loadHot() {
  // yt-dlp doesn't expose a Douyin trending/search feed, so the only
  // valid path in 抖音 mode is "paste a video URL". Skip the auto-hot
  // call and clear results so the user sees the empty-state prompt.
  if (source.value === "dy") {
    results.value = [];
    mode.value = "hot";
    return;
  }
  loading.value = true;
  error.value = "";
  try {
    const r = await api.onlineHot(source.value, 25, category.value);
    results.value = r.results;
    mode.value = "hot";
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    results.value = [];
  } finally {
    loading.value = false;
  }
}

async function runSearch() {
  const query = q.value.trim();
  if (!query) {
    await loadHot();
    return;
  }
  loading.value = true;
  error.value = "";
  try {
    const r = await api.onlineSearch(source.value, query, 20, ktvMode.value);
    results.value = r.results;
    mode.value = "search";
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    results.value = [];
  } finally {
    loading.value = false;
  }
}

async function pickResult(r: OnlineResult, top = false) {
  const key = `${r.source}/${r.video_id}`;
  queuedIds.value.add(key);
  try {
    await api.onlineEnqueue({
      source: r.source,
      video_id: r.video_id,
      title: r.title,
      channel: r.channel,
      duration_seconds: r.duration_seconds,
      thumbnail: r.thumbnail,
      top,
    });
  } catch (err) {
    queuedIds.value.delete(key);
    error.value = err instanceof Error ? err.message : String(err);
  }
}

// Keep the "已点" badges in sync with the REAL queue: an online song's badge
// must clear once it has played (or been skipped) and left the queue. We
// rebuild queuedIds from the queue (online:// rows) on load and on every
// queue.updated event — local optimistic add in pickResult is just for snappy
// feedback until this reconciles.
async function syncQueue() {
  try {
    const { items } = await api.listQueue();
    const s = new Set<string>();
    for (const it of items) {
      const cp = it.song?.cloud_path || "";
      if (cp.startsWith("online://")) s.add(cp.slice("online://".length));
    }
    queuedIds.value = s;
  } catch {
    /* ignore */
  }
}

let unsubQueue: (() => void) | null = null;
onMounted(async () => {
  await loadStatus();
  await loadHot();
  await syncQueue();
  unsubQueue = onWs((m) => {
    if (m.type === "queue.updated") void syncQueue();
  });
});
onUnmounted(() => unsubQueue?.());

watch(source, () => {
  q.value = "";
  loadHot();
});

watch(category, () => {
  if (!q.value.trim()) loadHot();
});

watch(ktvMode, (val) => {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(KTV_MODE_STORAGE_KEY, val ? "1" : "0");
    }
  } catch {
    /* ignore */
  }
  if (q.value.trim()) runSearch();
});

let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(q, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 350);
});

function fmtDuration(s: number | null): string {
  if (!s || s < 0) return "";
  const mm = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${mm}:${ss.toString().padStart(2, "0")}`;
}

const showInstallHint = computed(
  () => status.value && !status.value.yt_dlp_installed,
);

function isAccompanimentTitle(title: string): boolean {
  return /(伴奏|karaoke|instrumental|纯音乐|純音樂|消音|卡拉ok|ktv伴奏)/i.test(title);
}

const displayResults = computed(() => {
  if (!ktvMode.value || mode.value !== "search") return results.value;
  return [...results.value].sort((a, b) => {
    const score = (x: OnlineResult) =>
      (isAccompanimentTitle(x.title) ? 2 : 0) + (x.cached ? 1 : 0);
    return score(b) - score(a);
  });
});
</script>

<template>
  <div class="space-y-4">
    <!-- Source toggle (YouTube / Bilibili / Douyin) -->
    <div
      v-if="availableSources.length > 1"
      class="grid p-1 gap-1 rounded-full backdrop-blur-md"
      :style="{
        gridTemplateColumns: `repeat(${availableSources.length}, minmax(0, 1fr))`,
        background: 'rgba(255,255,255,0.04)',
        border: '1px solid rgba(255,255,255,0.06)',
      }"
    >
      <button
        v-for="src in availableSources"
        :key="src.id"
        type="button"
        class="py-1.5 rounded-full text-xs sm:text-sm font-medium transition-all"
        :class="source === src.id ? 'text-white' : 'text-white/55 hover:text-white/85'"
        :style="
          source === src.id
            ? {
                background:
                  src.id === 'bili'
                    ? 'linear-gradient(135deg, #ec4899, #06b6d4)'
                    : 'linear-gradient(135deg, #ef4444, #f97316)',
                boxShadow: '0 0 14px rgba(236,72,153,0.35), inset 0 1px 0 rgba(255,255,255,0.2)',
              }
            : undefined
        "
        @click="source = src.id"
      >
        {{ src.label }}
      </button>
    </div>

    <div class="flex items-center gap-2">
      <input
        v-model="q"
        class="input flex-1 min-w-0"
        :placeholder="
          source === 'dy'
            ? bi('粘贴抖音视频链接（v.douyin.com / douyin.com/video/...）', 'Paste Douyin video URL...')
            : source === 'bili'
              ? bi('B站免梯子搜歌名 / 歌手 / 伴奏', 'Search Bilibili song / artist / KTV')
              : bi('搜歌名 / 歌手（支持新歌与英文歌）', 'Search song or artist...')
        "
        autocomplete="off"
        spellcheck="false"
        inputmode="search"
      />
      <button
        v-if="source === 'yt' || source === 'bili'"
        type="button"
        class="shrink-0 rounded-xl text-xs font-medium transition-all"
        :class="[
          props.compact ? 'px-2 py-2' : 'px-3 py-2.5',
          ktvMode ? 'text-white' : 'text-white/55',
        ]"
        :style="
          ktvMode
            ? {
                background: 'linear-gradient(135deg, rgba(255,46,107,0.35), rgba(139,92,246,0.35))',
                border: '1px solid rgba(255,46,107,0.55)',
              }
            : {
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.08)',
              }
        "
        :title="bi('开启后搜索自动优先匹配 KTV 伴奏版', 'Prioritize KTV / instrumental results')"
        @click="ktvMode = !ktvMode"
      >
        {{ props.compact ? bi("🎤 伴奏", "🎤 Inst") : bi("🎤 伴奏优先", "🎤 KTV First") }}
      </button>
    </div>

    <div v-if="(source === 'yt' || source === 'bili') && !q.trim()" class="flex gap-2 overflow-x-auto pb-1">
      <button
        v-for="tab in HOT_TABS"
        :key="tab.id"
        type="button"
        class="shrink-0 px-3.5 py-1.5 rounded-full text-xs font-medium transition-all"
        :class="category === tab.id ? 'text-white' : 'text-white/60 hover:text-white'"
        :style="
          category === tab.id
            ? {
                background: 'linear-gradient(135deg, #06b6d4, #8b5cf6)',
                boxShadow: '0 0 12px rgba(34,211,238,0.35)',
              }
            : {
                background: 'rgba(255,255,255,0.05)',
                border: '1px solid rgba(255,255,255,0.08)',
              }
        "
        @click="category = tab.id"
      >
        {{ tab.label }}
      </button>
    </div>

    <div v-if="showInstallHint" class="card text-xs text-amber-300 space-y-2">
      <div class="font-semibold">{{ bi("线上模式需要 yt-dlp", "Online search requires yt-dlp") }}</div>
      <div class="text-white/60">
        Win: <code>winget install yt-dlp.yt-dlp</code><br />
        mac: <code>brew install yt-dlp</code>
      </div>
    </div>

    <div v-if="error" class="card text-rose-300 text-sm break-all">
      {{ error }}
    </div>

    <div class="flex items-center justify-between gap-2 pt-1">
      <h2 class="text-lg font-bold tracking-tight">
        {{
          source === "dy"
            ? bi("粘贴抖音链接", "Paste Douyin Link")
            : mode === "hot"
              ? source === "bili"
                ? bi("B站热门 KTV", "Bilibili Hot KTV")
                : bi("YouTube 热门音乐", "YouTube Trending")
              : bi("搜索结果", "Search Results")
        }}
      </h2>
      <span v-if="results.length" class="text-white/40 text-xs tabular-nums">
        {{ results.length }}
      </span>
    </div>

    <div v-if="loading" class="text-white/55 text-sm">{{ bi("加载中...", "Loading...") }}</div>

    <ul v-if="displayResults.length" class="space-y-2">
      <li
        v-for="r in displayResults"
        :key="`${r.source}/${r.video_id}`"
        class="relative rounded-2xl overflow-hidden backdrop-blur-md transition-all active:scale-[0.99]"
        :style="{
          background: 'linear-gradient(145deg, rgba(255,255,255,0.05), rgba(255,255,255,0.02))',
          border: '1px solid rgba(255,255,255,0.06)',
        }"
      >
        <div
          v-if="props.compact"
          class="p-2.5 space-y-2"
        >
          <div class="flex items-start gap-2.5">
            <div
              class="relative w-9 h-9 shrink-0 rounded-lg overflow-hidden ring-1 ring-white/10 bg-black/50 mt-0.5"
            >
              <img
                v-if="r.thumbnail"
                :src="r.thumbnail"
                class="absolute inset-0 w-full h-full object-cover"
                loading="lazy"
                referrerpolicy="no-referrer"
              />
              <div
                v-else
                class="absolute inset-0 grid place-items-center text-xs text-white/60"
              >
                {{ r.source === "yt" ? "▶" : "🎵" }}
              </div>
            </div>
            <div class="flex-1 min-w-0 text-[13px] font-semibold leading-snug line-clamp-2 tracking-tight">
              {{ r.title }}
            </div>
          </div>
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 min-w-0 text-[11px] text-white/50">
              <span
                v-if="r.cached"
                class="px-1.5 py-px rounded text-[10px] font-medium text-emerald-300 shrink-0"
                style="background: rgba(16,185,129,0.18); border: 1px solid rgba(16,185,129,0.35)"
              >
                ⚡ {{ bi("秒播", "Cached") }}
              </span>
              <span
                v-if="isAccompanimentTitle(r.title)"
                class="px-1.5 py-px rounded text-[10px] font-medium text-fuchsia-300 shrink-0"
                style="background: rgba(217,70,239,0.15); border: 1px solid rgba(217,70,239,0.3)"
              >
                🎹 {{ bi("伴奏", "Inst") }}
              </span>
              <span v-if="r.duration_seconds" class="font-mono tabular-nums shrink-0 text-white/60">
                {{ fmtDuration(r.duration_seconds) }}
              </span>
              <span class="truncate">{{ r.channel || "YouTube" }}</span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                v-if="!queuedIds.has(`${r.source}/${r.video_id}`)"
                :aria-label="bi('置顶', 'Play next')"
                class="w-7 h-7 rounded-full grid place-items-center text-xs text-white/75 hover:text-white transition-colors"
                style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1)"
                @click="pickResult(r, true)"
              >
                ↑
              </button>
              <button
                class="rounded-full px-3 h-7 font-medium text-xs transition-all active:scale-[0.95]"
                :class="
                  queuedIds.has(`${r.source}/${r.video_id}`)
                    ? 'text-white/50'
                    : 'text-white'
                "
                :style="
                  queuedIds.has(`${r.source}/${r.video_id}`)
                    ? {
                        background: 'rgba(255,255,255,0.08)',
                        border: '1px solid rgba(255,255,255,0.10)',
                      }
                    : {
                        background:
                          'linear-gradient(135deg, #ff2e6b, #d946ef)',
                        boxShadow:
                          '0 0 12px rgba(255,46,107,0.4), inset 0 1px 0 rgba(255,255,255,0.2)',
                      }
                "
                :disabled="queuedIds.has(`${r.source}/${r.video_id}`)"
                @click="pickResult(r, false)"
              >
                {{
                  queuedIds.has(`${r.source}/${r.video_id}`) ? bi("已点", "Queued") : bi("点歌", "Sing")
                }}
              </button>
            </div>
          </div>
        </div>

        <div v-else class="flex items-center gap-3 p-3">
          <div
            class="relative w-12 h-12 shrink-0 rounded-lg overflow-hidden ring-1 ring-white/10 bg-black/50"
          >
            <img
              v-if="r.thumbnail"
              :src="r.thumbnail"
              class="absolute inset-0 w-full h-full object-cover"
              loading="lazy"
              referrerpolicy="no-referrer"
            />
            <div
              v-else
              class="absolute inset-0 grid place-items-center text-white/60"
            >
              {{ r.source === "yt" ? "▶" : "🎵" }}
            </div>
            <span
              v-if="r.duration_seconds"
              class="absolute right-0.5 bottom-0.5 px-1 py-px text-[9px] rounded font-mono tabular-nums"
              style="background: rgba(0,0,0,0.75)"
            >
              {{ fmtDuration(r.duration_seconds) }}
            </span>
          </div>
          <div class="flex-1 min-w-0">
            <div class="text-[14px] font-semibold leading-snug line-clamp-2 tracking-tight">
              {{ r.title }}
            </div>
            <div class="text-xs text-white/50 truncate mt-0.5 flex items-center gap-1.5">
              <span
                v-if="r.cached"
                class="px-1.5 py-px rounded text-[10px] font-medium text-emerald-300 shrink-0"
                style="background: rgba(16,185,129,0.18); border: 1px solid rgba(16,185,129,0.35)"
              >
                ⚡ {{ bi("秒播", "Cached") }}
              </span>
              <span
                v-if="isAccompanimentTitle(r.title)"
                class="px-1.5 py-px rounded text-[10px] font-medium text-fuchsia-300 shrink-0"
                style="background: rgba(217,70,239,0.15); border: 1px solid rgba(217,70,239,0.3)"
              >
                🎹 {{ bi("伴奏", "Inst") }}
              </span>
              <span class="truncate">{{ r.channel || (r.source === "yt" ? "YouTube" : r.source === "bili" ? bi("B站", "Bilibili") : bi("抖音", "Douyin")) }}</span>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button
              v-if="!queuedIds.has(`${r.source}/${r.video_id}`)"
              :aria-label="bi('置顶', 'Play next')"
              class="w-9 h-9 rounded-full grid place-items-center text-white/70 hover:text-white transition-colors"
              style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08)"
              @click="pickResult(r, true)"
            >
              ↑
            </button>
            <button
              class="rounded-full px-4 h-9 font-medium text-sm transition-all active:scale-[0.95]"
              :class="
                queuedIds.has(`${r.source}/${r.video_id}`)
                  ? 'text-white/50'
                  : 'text-white'
              "
              :style="
                queuedIds.has(`${r.source}/${r.video_id}`)
                  ? {
                      background: 'rgba(255,255,255,0.08)',
                      border: '1px solid rgba(255,255,255,0.10)',
                    }
                  : {
                      background:
                        'linear-gradient(135deg, #ff2e6b, #d946ef)',
                      boxShadow:
                        '0 0 18px rgba(255,46,107,0.45), inset 0 1px 0 rgba(255,255,255,0.2)',
                    }
              "
              :disabled="queuedIds.has(`${r.source}/${r.video_id}`)"
              @click="pickResult(r, false)"
            >
              {{
                queuedIds.has(`${r.source}/${r.video_id}`) ? "已点" : "点歌"
              }}
            </button>
          </div>
        </div>
      </li>
    </ul>

    <div
      v-else-if="!loading && !error"
      class="text-center text-white/45 text-sm py-12 space-y-2"
    >
      <div class="text-3xl">🌐</div>
      <div v-if="source === 'dy'">
        {{ bi("抖音不支持搜索", "Douyin search is unavailable") }}<br />
        {{ bi("请在抖音 app 复制视频链接粘进上方", "Copy a video URL from Douyin and paste it above") }}
      </div>
      <div v-else>{{ bi("没找到", "No results") }}</div>
    </div>
  </div>
</template>
