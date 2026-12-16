<script setup lang="ts">
import { ref, watch, onMounted, computed } from "vue";
import { useRoute, useRouter, RouterLink } from "vue-router";
import { api, type Song } from "../lib/api";
import SongRow from "./SongRow.vue";
import PopularArtistsRail from "./PopularArtistsRail.vue";
import ArtistTile from "./ArtistTile.vue";
import OnlineList from "./OnlineList.vue";
import { bi } from "../lib/i18n";
void RouterLink; // referenced in template

type ArtistRow = { artist: string; count: number; portrait: string | null };

const props = withDefaults(
  defineProps<{
    /** "row" for phone list, "card" for desktop grid */
    variant?: "row" | "card";
    /** Tailwind grid-cols class applied when variant=card */
    gridClass?: string;
    /** Limit for unfiltered (heat / search) view. Artist mode pulls full
        list regardless. */
    limit?: number;
  }>(),
  {
    variant: "row",
    gridClass: "grid-cols-2 md:grid-cols-3 lg:grid-cols-4",
    limit: 50,
  },
);

const q = ref("");
const loading = ref(false);
const songs = ref<Song[]>([]);
const error = ref("");
const queuedIds = ref<Set<number>>(new Set());
const heading = computed(() => {
  if (selectedArtist.value) return bi(`${selectedArtist.value}的歌`, `${selectedArtist.value}`);
  if (q.value.trim()) return `${bi("搜索", "Search")} "${q.value.trim()}"`;
  return hasLocalCollection.value ? bi("热门", "Popular") : bi("⚡ 秒播常唱", "⚡ Cached Favorites");
});
const selectedArtist = ref<string | null>(null);
const portraitByArtist = ref<Map<string, string>>(new Map());
type SortMode = "popular" | "pinyin" | "length" | "year";
const sort = ref<SortMode>("popular");
// "popular" = heat list with rail; "artists" = grid of artists (tap one
// to drill into their songs). Lets the user pick a singer first instead
// of always landing on the heat list. Persisted in URL ?mode= so the
// browser back button works.
type ListMode = "popular" | "artists" | "online";
const mode = ref<ListMode>("popular");
const artists = ref<ArtistRow[]>([]);
const artistsLoading = ref(false);

// Stable for the lifetime of the page — used to gate desktop-only UI hints
// (e.g. "go to admin" links). The route guard already prevents phones
// from actually navigating to /admin, this just hides the dangling link.
const isDesktop =
  typeof window !== "undefined" && window.innerWidth >= 1024;

const hasQuery = computed(() => q.value.trim().length > 0);
const hasLocalCollection = computed(
  () => portraitByArtist.value.size > 0 || songs.value.some((s) => !s.cloud_path?.startsWith("online://")),
);
const showRail = computed(
  // Hide the popular-artists rail when there are no real portraits or when searching/drilling.
  () =>
    mode.value === "popular" &&
    !hasQuery.value &&
    !selectedArtist.value &&
    portraitByArtist.value.size > 0,
);

async function loadPortraits() {
  try {
    const r = (await fetch("/api/artists").then((rr) => rr.json())) as {
      artists: Array<{ artist: string; portrait: string | null }>;
    };
    const map = new Map<string, string>();
    for (const a of r.artists) {
      if (a.portrait) map.set(a.artist, a.portrait);
    }
    portraitByArtist.value = map;
  } catch {
    /* not fatal */
  }
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

watch(q, (val) => {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => run(val), 150);
});

const route = useRoute();
const router = useRouter();

async function loadArtists() {
  artistsLoading.value = true;
  try {
    const u = new URLSearchParams({
      limit: "300",
      // Same min_count default as /artists page; cuts filename-parsed
      // junk artists (~25k single-song noise rows) out.
      min_count: "2",
    });
    if (q.value.trim()) u.set("q", q.value.trim());
    const res = (await fetch(`/api/artists?${u}`).then((r) => r.json())) as {
      artists: ArtistRow[];
    };
    artists.value = res.artists ?? [];
  } catch {
    /* not fatal */
  } finally {
    artistsLoading.value = false;
  }
}

// Shared by setMode / selectArtist / the q watcher so we can clear a
// pending debounced loadArtists when an explicit handler is about to
// fetch synchronously — otherwise resetting q.value to "" inside the
// handler triggers a duplicate fetch ~200 ms later.
let artistDebounce: ReturnType<typeof setTimeout> | null = null;
function clearArtistDebounce() {
  if (artistDebounce) {
    clearTimeout(artistDebounce);
    artistDebounce = null;
  }
}

function setMode(m: ListMode) {
  if (mode.value === m) return;
  mode.value = m;
  selectedArtist.value = null;
  q.value = "";
  clearArtistDebounce();
  const query = { ...route.query };
  if (m === "artists") query.mode = "artists";
  else if (m === "online") query.mode = "online";
  else delete query.mode;
  delete query.artist;
  router.replace({ path: route.path, query });
  if (m === "artists") loadArtists();
  else if (m === "popular") run("");
  // online mode: OnlineList component owns its own fetches
}

onMounted(async () => {
  // Honor ?artist=… and ?mode= in the URL so /artists or the rail can
  // deep-link a filter and the back button restores the current view.
  const fromUrl = (route.query.artist as string | undefined) ?? null;
  if (fromUrl) selectedArtist.value = fromUrl;
  if (route.query.mode === "artists") mode.value = "artists";
  else if (route.query.mode === "online") mode.value = "online";
  else if (!fromUrl && !route.query.mode) {
    // If no local songs are indexed yet, land directly on Online/YouTube
    // search so guests can immediately pick fresh songs on their phones.
    try {
      const h = await api.health();
      if (h.db_songs === 0) mode.value = "online";
    } catch {
      /* ignore */
    }
  }
  if (mode.value === "online") return;
  // Skip the heat-search song fetch when we're going to render the
  // artist grid anyway — its results are unused in that view.
  const inArtistGrid =
    mode.value === "artists" && !selectedArtist.value;
  const fetches: Array<Promise<unknown>> = [loadPortraits()];
  if (inArtistGrid) fetches.push(loadArtists());
  else fetches.push(run(""));
  await Promise.all(fetches);
});

// In "artists" mode (no specific artist selected), q reloads the artist
// grid; in song-list mode, q is the song text search.
watch(q, () => {
  if (mode.value !== "artists" || selectedArtist.value) return;
  clearArtistDebounce();
  artistDebounce = setTimeout(loadArtists, 200);
});

watch(
  () => route.query.artist,
  (v) => {
    const next = (v as string | undefined) ?? null;
    if (next !== selectedArtist.value) {
      selectedArtist.value = next;
      run("");
    }
  },
);

async function run(query: string) {
  loading.value = true;
  error.value = "";
  try {
    // In artist-filtered mode, pull EVERYTHING (capped at 5000) so the
    // sort order is meaningful and we don't truncate at 50. In free-text
    // search / heat mode, the prop limit still applies.
    const limitToUse = selectedArtist.value ? 5000 : props.limit;
    const res = await api.searchSongs(
      query.trim(),
      limitToUse,
      selectedArtist.value ?? undefined,
      sort.value,
      mode.value === "popular" && !hasLocalCollection.value,
    );
    songs.value = res.songs;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

watch(sort, () => run(q.value));

function selectArtist(name: string | null) {
  selectedArtist.value = selectedArtist.value === name ? null : name;
  q.value = "";
  clearArtistDebounce();
  // Default to pinyin order when entering artist mode (popularity sort
  // doesn't mean much within a single artist's discography).
  sort.value = selectedArtist.value ? "pinyin" : "popular";
  // Reflect the selection in the URL so it survives a refresh and the
  // browser history "back" button.
  const query = { ...route.query };
  if (selectedArtist.value) query.artist = selectedArtist.value;
  else delete query.artist;
  router.replace({ path: route.path, query });
  if (selectedArtist.value) {
    run("");
  } else if (mode.value === "artists") {
    // Backed out of an artist while in the artist-grid mode → show the
    // grid again instead of running a song search.
    loadArtists();
  } else {
    run("");
  }
}

async function add(song: Song, top: boolean) {
  queuedIds.value.add(song.id);
  try {
    await api.enqueue(song.id, { top });
  } catch (err) {
    queuedIds.value.delete(song.id);
    error.value = err instanceof Error ? err.message : String(err);
  }
}

async function deleteSongCache(song: Song) {
  try {
    await api.deleteSongCache(song.id);
    songs.value = songs.value.filter((s) => s.id !== song.id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- Mode toggle: 2 tabs (秒播常唱 / 在线) when pure online library, 3 tabs when local NAS library exists. -->
    <div
      class="relative grid p-1 rounded-full backdrop-blur-md"
      :class="hasLocalCollection ? 'grid-cols-3' : 'grid-cols-2'"
      style="background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.06)"
    >
      <span
        class="absolute top-1 bottom-1 left-1 rounded-full transition-transform duration-300 ease-out"
        :style="{
          width: hasLocalCollection ? 'calc(33.333% - 0.166rem)' : 'calc(50% - 0.25rem)',
          transform: hasLocalCollection
            ? mode === 'artists'
              ? 'translateX(100%)'
              : mode === 'online'
                ? 'translateX(200%)'
                : 'translateX(0)'
            : mode === 'online'
              ? 'translateX(100%)'
              : 'translateX(0)',
          background:
            mode === 'online'
              ? 'linear-gradient(135deg, #06b6d4, #8b5cf6)'
              : 'linear-gradient(135deg, #ff2e6b, #d946ef)',
          boxShadow:
            mode === 'online'
              ? '0 0 20px rgba(34,211,238,0.45), inset 0 1px 0 rgba(255,255,255,0.2)'
              : '0 0 20px rgba(255,46,107,0.45), inset 0 1px 0 rgba(255,255,255,0.2)',
        }"
      ></span>
      <button
        class="relative z-10 py-2 text-sm font-medium transition-colors"
        :class="mode === 'popular' ? 'text-white' : 'text-white/55'"
        @click="setMode('popular')"
      >
        {{ hasLocalCollection ? bi("🔥 热门", "🔥 Popular") : bi("⚡ 秒播常唱", "⚡ Cached") }}
      </button>
      <button
        v-if="hasLocalCollection"
        class="relative z-10 py-2 text-sm font-medium transition-colors"
        :class="mode === 'artists' ? 'text-white' : 'text-white/55'"
        @click="setMode('artists')"
      >
        🎤 {{ bi("歌手", "Artists") }}
      </button>
      <button
        class="relative z-10 py-2 text-sm font-medium transition-colors"
        :class="mode === 'online' ? 'text-white' : 'text-white/55'"
        @click="setMode('online')"
      >
        🌐 {{ bi("在线搜歌", "Online") }}
      </button>
    </div>

    <!-- Online mode hands the rest of the screen to its own component. -->
    <OnlineList v-if="mode === 'online'" />

    <input
      v-if="mode !== 'online'"
      v-model="q"
      class="input"
      :placeholder="
        mode === 'artists' && !selectedArtist
          ? bi('搜歌手名或拼音首字母', 'Search artist or initials')
          : bi('拼音首字母搜歌，例：zyn', 'Search song or initials...')
      "
      autocomplete="off"
      spellcheck="false"
      inputmode="search"
    />

    <!-- Rail only on popular mode without active query/filter; gets in
         the way when the user is actively searching or drilling. -->
    <PopularArtistsRail
      v-if="showRail && mode !== 'online'"
      :size="variant === 'card' ? 'hero' : 'compact'"
    />

    <button
      v-if="selectedArtist && mode !== 'online'"
      class="chip chip-active"
      @click="selectArtist(null)"
    >
      × {{ bi("清除筛选", "Clear") }} {{ selectedArtist }}
    </button>

    <div
      v-if="error && mode !== 'online'"
      class="text-red-400 text-sm"
    >
      {{ error }}
    </div>

    <div
      v-if="mode !== 'online' && (mode !== 'artists' || selectedArtist)"
      class="flex items-center justify-between gap-2 flex-wrap pt-1"
    >
      <h2 class="text-lg font-bold tracking-tight">{{ heading }}</h2>
      <div class="flex items-center gap-2">
        <select
          v-if="selectedArtist || q"
          v-model="sort"
          class="rounded-full px-3 py-1.5 text-xs outline-none"
          :title="bi('排序', 'Sort')"
        >
          <option value="popular">{{ bi("热度", "Popular") }}</option>
          <option value="pinyin">{{ bi("拼音", "A-Z") }}</option>
          <option value="length">{{ bi("字数", "Length") }}</option>
          <option value="year">{{ bi("年代", "Year") }}</option>
        </select>
        <span v-if="songs.length" class="text-white/40 text-xs tabular-nums">
          {{ songs.length }} {{ bi("首", "songs") }}
        </span>
      </div>
    </div>

    <div
      v-if="loading && !songs.length && mode !== 'online'"
      class="text-muted text-sm"
    >
      {{ bi("加载中...", "Loading...") }}
    </div>

    <!-- Artist grid (only in "artists" mode without a chosen artist).
         Tapping one drills into selectedArtist and the grid hides. -->
    <div
      v-if="mode === 'artists' && !selectedArtist"
      class="grid gap-3 grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6"
    >
      <button
        v-for="row in artists"
        :key="row.artist"
        class="group flex flex-col items-center text-center gap-2 p-2 rounded-xl hover:bg-panel-hover transition-colors"
        @click="selectArtist(row.artist)"
      >
        <ArtistTile
          :name="row.artist"
          :portrait="row.portrait"
          size-class="w-16 h-16 lg:w-20 lg:h-20"
          initial-class="text-xl"
        />
        <div class="font-medium text-xs leading-tight truncate w-full">
          {{ row.artist }}
        </div>
        <div class="text-[10px] text-muted">{{ row.count }} {{ bi("首", "songs") }}</div>
      </button>
      <div
        v-if="!artists.length && !artistsLoading"
        class="col-span-full text-center text-muted text-sm py-8"
      >
        {{ bi("没找到", "No artists found") }}
      </div>
    </div>

    <ul
      v-if="mode !== 'online' && (mode !== 'artists' || selectedArtist) && songs.length && variant === 'row'"
      class="space-y-2"
    >
      <SongRow
        v-for="song in songs"
        :key="song.id"
        :song="song"
        :queued="queuedIds.has(song.id)"
        :artist-portrait="portraitByArtist.get(song.artist) ?? null"
        variant="row"
        @queue="(s) => add(s, false)"
        @top="(s) => add(s, true)"
        @delete-cache="deleteSongCache"
      />
    </ul>

    <ul
      v-else-if="mode !== 'online' && (mode !== 'artists' || selectedArtist) && songs.length"
      class="grid gap-3"
      :class="gridClass"
    >
      <SongRow
        v-for="song in songs"
        :key="song.id"
        :song="song"
        :queued="queuedIds.has(song.id)"
        :artist-portrait="portraitByArtist.get(song.artist) ?? null"
        variant="card"
        @queue="(s) => add(s, false)"
        @top="(s) => add(s, true)"
      />
    </ul>

    <div
      v-else-if="mode !== 'online' && (mode !== 'artists' || selectedArtist) && !loading && q"
      class="text-center text-muted text-sm mt-12 space-y-2"
    >
      <div class="text-3xl">🤔</div>
      <div>{{ bi("没找到", "No results") }}</div>
      <div class="text-xs">{{ bi("换个首字母试试，或者从上方筛选歌手", "Try another search or browse by artist") }}</div>
    </div>

    <div
      v-else-if="mode !== 'online' && (mode !== 'artists' || selectedArtist) && !loading && !songs.length"
      class="text-center text-muted text-sm mt-12 space-y-2"
    >
      <div class="text-3xl">📀</div>
      <div>{{ bi("曲库还是空的", "Library is empty") }}</div>
      <div v-if="isDesktop" class="text-xs">
        {{ bi("去", "Go to ") }}
        <RouterLink to="/admin" class="text-accent">{{ bi("管理页", "Admin") }}</RouterLink>
        {{ bi("扫百度盘或导入本地视频", " to scan or import local videos") }}
      </div>
      <div v-else class="text-xs">{{ bi("联系主人去电脑端导入歌曲", "Ask the host to import songs on the host PC") }}</div>
    </div>
  </div>
</template>
