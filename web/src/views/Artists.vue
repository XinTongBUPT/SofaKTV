<script setup lang="ts">
import { onMounted, ref, computed, watch } from "vue";
import { useRouter } from "vue-router";
import ArtistTile from "../components/ArtistTile.vue";
import { bi } from "../lib/i18n";

type Row = { artist: string; count: number; portrait: string | null };

const all = ref<Row[]>([]);
const error = ref("");
const q = ref("");
const loading = ref(false);

const router = useRouter();

// Filter on the server: there are ~25k filename-parsed "artists" in the DB
// (most with just 1 song). Pulling all of them, JSON-encoding, and rendering
// 25k buttons in the DOM stalls the phone for several seconds. We let the
// backend trim by query + min_count and cap to 300 results.
async function load() {
  loading.value = true;
  try {
    const u = new URLSearchParams();
    if (q.value.trim()) u.set("q", q.value.trim());
    const res = await fetch(`/api/artists?${u}`).then((r) => r.json());
    all.value = res.artists ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
watch(q, () => {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(load, 200);
});

const filtered = computed(() => all.value);

function pickArtist(a: string) {
  // Always navigate to "/" — the router's redirect rule + the phone
  // beforeEach guard pick the right home (/tv on desktop, /search on
  // phone). Hardcoding /tv used to drag phones onto the 3-column layout.
  router.push({ path: "/", query: { artist: a } });
}

const haveAny = computed(() => filtered.value.some((r) => !!r.portrait));
</script>

<template>
  <div class="p-4 lg:p-6 space-y-4">
    <div class="flex items-baseline justify-between">
      <h1 class="text-2xl font-bold">{{ bi("全部歌手", "All Artists") }}</h1>
      <span class="text-xs text-muted">
        {{ filtered.length }} {{ bi("位", "artists") }}
        <span v-if="loading" class="text-muted/70">· {{ bi("加载中", "Loading") }}</span>
      </span>
    </div>

    <input
      v-model="q"
      class="input"
      :placeholder="bi('搜歌手名', 'Search artist')"
      autocomplete="off"
      spellcheck="false"
    />

    <div v-if="error" class="text-rose-400 text-sm">{{ error }}</div>

    <div
      v-if="filtered.length"
      class="grid gap-3 grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8"
    >
      <button
        v-for="row in filtered"
        :key="row.artist"
        class="group flex flex-col items-center text-center gap-2 p-2 rounded-xl hover:bg-panel-hover transition-colors"
        @click="pickArtist(row.artist)"
      >
        <ArtistTile
          :name="row.artist"
          :portrait="row.portrait"
          size-class="w-20 h-20 lg:w-24 lg:h-24"
          initial-class="text-2xl"
        />
        <div class="font-medium text-sm leading-tight truncate w-full">
          {{ row.artist }}
        </div>
        <div class="text-[11px] text-muted">{{ row.count }} {{ bi("首", "songs") }}</div>
      </button>
    </div>

    <div
      v-else-if="!error"
      class="text-center text-muted py-8 text-sm"
    >
      {{ bi("没找到", "No artists found") }}
    </div>

    <div
      v-if="all.length && !haveAny"
      class="text-xs text-muted text-center pt-4 border-t border-border/50"
    >
      头像还没抓取。去
      <RouterLink to="/admin" class="text-accent">管理页</RouterLink>
      点"抓取歌手头像"。
    </div>
  </div>
</template>
