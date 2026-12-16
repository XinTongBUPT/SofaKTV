import { getClientId, guestNickname } from "./session";

export type OnlineHotCategory = "new" | "zh" | "en" | "hk" | "hot";

export type OnlineResult = {
  source: "yt" | "bili" | "dy";
  video_id: string;
  url: string;
  title: string;
  channel: string | null;
  duration_seconds: number | null;
  thumbnail: string | null;
  cached?: boolean;
  has_ai_inst?: boolean;
};

export type AiStatus = {
  available: boolean;
  active_song_id: number | null;
  active_progress: number;
  queued_song_ids: number[];
  ready_count: number;
};

export type Song = {
  id: number;
  title: string;
  artist: string;
  lang: string | null;
  genre: string | null;
  pinyin: string;
  cloud_path: string;
  size_bytes: number | null;
  cached: 0 | 1;
  local_path: string | null;
  vocal_channel: "L" | "R";
  audio_layout?: "unknown" | "stereo" | "dual-L" | "dual-R";
  ai_inst_path?: string | null;
  last_played_at: number | null;
  play_count: number;
};

export type DownloadTask = {
  id: number;
  song_id: number;
  status: "pending" | "downloading" | "done" | "failed";
  progress: number;
  speed_bps: number | null;
  eta_seconds: number | null;
  error: string | null;
};

export type QueueItem = {
  queue_id: number;
  position: number;
  song: Song;
  added_by?: string | null;
  download: DownloadTask | null;
  is_current: boolean;
};

export type HistoryItem = {
  song: Song;
  added_by: string | null;
  played_at: number;
  score: number | null;
  rank: string | null;
};

function clientId(): string {
  let id = localStorage.getItem("ktv_client_id");
  if (!id) {
    id = generateClientId();
    localStorage.setItem("ktv_client_id", id);
  }
  return id;
}

/**
 * Stable per-browser identifier. Doesn't need cryptographic strength — it
 * only tags "who pointed this song" in the queue. crypto.randomUUID() is
 * unavailable in non-secure contexts (http on a LAN IP, which is exactly
 * how phones reach us), so we hand-roll.
 */
function generateClientId(): string {
  const bytes = new Uint8Array(8);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 8; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `c-${Date.now().toString(36)}-${hex}`;
}

async function request<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    if (res.status === 401) location.reload();
    const text = await res.text();
    throw new Error(`${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

export const api = {
  searchSongs(
    q: string,
    limit = 30,
    artist?: string,
    sort?: "popular" | "pinyin" | "length" | "year",
    cachedOnly = false,
  ) {
    const u = new URLSearchParams({ q, limit: String(limit) });
    if (artist) u.set("artist", artist);
    if (sort) u.set("sort", sort);
    if (cachedOnly) u.set("cached_only", "1");
    return request<{ songs: Song[]; count: number }>(`/api/songs?${u}`);
  },
  deleteSongCache(song_id: number) {
    return request<{ ok: true; id: number }>(`/api/songs/${song_id}/cache`, {
      method: "DELETE",
    });
  },
  popularArtists() {
    return request<{
      artists: Array<{
        artist: string;
        count: number;
        portrait: string | null;
      }>;
    }>("/api/popular-artists");
  },
  fetchPortraits(opts?: { min_song_count?: number; force?: boolean }) {
    return request<{
      running: boolean;
      progress: {
        total: number;
        done: number;
        ok: number;
        missed: number;
        current: string | null;
      } | null;
    }>("/api/admin/fetch-portraits", {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    });
  },
  portraitProgress() {
    return request<{
      running: boolean;
      progress: {
        total: number;
        done: number;
        ok: number;
        missed: number;
        current: string | null;
      } | null;
    }>("/api/admin/portrait-progress");
  },
  listQueue() {
    return request<{ items: QueueItem[] }>("/api/queue");
  },
  enqueue(song_id: number, opts?: { top?: boolean }) {
    const nick = guestNickname.value.trim();
    return request<{ queued: unknown }>("/api/queue", {
      method: "POST",
      body: JSON.stringify({
        song_id,
        added_by: nick || getClientId(),
        top: !!opts?.top,
      }),
    });
  },
  removeQueue(queue_id: number) {
    return request<{ ok: true }>(`/api/queue/${queue_id}`, { method: "DELETE" });
  },
  clearQueue() {
    return request<{ ok: true }>("/api/queue/clear", { method: "POST" });
  },
  shuffleQueue() {
    return request<{ ok: true; items: QueueItem[] }>("/api/queue/shuffle", {
      method: "POST",
    });
  },
  moveToFront(queue_id: number) {
    return request<{ ok: true }>(`/api/queue/${queue_id}/top`, {
      method: "POST",
    });
  },
  skip() {
    return request<{ ok: true }>("/api/control/skip", { method: "POST" });
  },
  replay() {
    return request<{ ok: true }>("/api/control/replay", { method: "POST" });
  },
  reopen() {
    return request<{ ok: boolean }>("/api/control/reopen", { method: "POST" });
  },
  toggleVocal() {
    return request<{
      ok: true;
      channel?: "L" | "R" | "both";
      vocal_reduce?: boolean;
      audio_layout?: "unknown" | "stereo" | "dual-L" | "dual-R";
    }>("/api/control/toggle-vocal", {
      method: "POST",
    });
  },
  setPitch(opts: { pitch?: number; delta?: number }) {
    return request<{ ok: true; pitch: number }>("/api/control/pitch", {
      method: "POST",
      body: JSON.stringify(opts),
    });
  },
  setVocalReduce(on?: boolean) {
    return request<{ ok: true; vocal_reduce: boolean }>("/api/control/vocal-reduce", {
      method: "POST",
      body: JSON.stringify(typeof on === "boolean" ? { on } : {}),
    });
  },
  swapVocalChannel() {
    return request<{ ok: true }>("/api/control/swap-vocal-channel", {
      method: "POST",
    });
  },
  setChannel(channel: "L" | "R" | "both") {
    return request<{ ok: true }>("/api/control/channel", {
      method: "POST",
      body: JSON.stringify({ channel }),
    });
  },
  pause(paused: boolean) {
    return request<{ ok: true }>("/api/control/pause", {
      method: "POST",
      body: JSON.stringify({ paused }),
    });
  },
  stop() {
    return request<{ ok: true }>("/api/control/stop", { method: "POST" });
  },
  resume() {
    return request<{ ok: true }>("/api/control/resume", { method: "POST" });
  },
  toggleFullscreen(on?: boolean) {
    return request<{ ok: true; fullscreen: boolean }>(
      "/api/control/fullscreen",
      {
        method: "POST",
        body: JSON.stringify(typeof on === "boolean" ? { on } : {}),
      },
    );
  },
  setVolume(volume: number) {
    return request<{ ok: true; volume: number }>("/api/control/volume", {
      method: "POST",
      body: JSON.stringify({ volume }),
    });
  },
  setEq(bands: { low: number; mid: number; high: number } | { off: true }) {
    return request<{ ok: true }>("/api/control/eq", {
      method: "POST",
      body: JSON.stringify(bands),
    });
  },
  seek(position: number) {
    return request<{ ok: true; position: number }>("/api/control/seek", {
      method: "POST",
      body: JSON.stringify({ position }),
    });
  },
  setLyricsControl(opts: {
    show_lyrics?: boolean;
    lyrics_offset?: number;
    offset_delta?: number;
    query?: string;
    candidate_index?: number;
    custom_text?: string;
    clear_custom?: boolean;
    plain_step?: number;
  }) {
    return request<{ ok: true; show_lyrics: boolean; lyrics_offset: number }>(
      "/api/control/lyrics",
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    );
  },
  setVideoLead(opts: { video_lead?: number; delta?: number }) {
    return request<{ ok: true; video_lead: number }>("/api/control/video-lead", {
      method: "POST",
      body: JSON.stringify(opts),
    });
  },
  lyricsState() {
    return request<{
      song_id: number | null;
      candidate_index: number;
      matched_title: string | null;
      matched_artist: string | null;
      matched_source: string | null;
      custom_active: boolean;
      custom_line_count: number;
      custom_text: string | null;
      candidates: Array<{
        title: string;
        artist: string;
        source: string;
        duration: number | null;
        synced_count: number;
        has_plain: boolean;
      }>;
    }>("/api/lyrics/state");
  },
  sendReaction(kind: string, sender?: string) {
    const nick = sender ?? (guestNickname.value.trim() || undefined);
    return request<{ ok: true }>("/api/control/reaction", {
      method: "POST",
      body: JSON.stringify({ kind, ...(nick ? { sender: nick } : {}) }),
    });
  },
  sendDanmaku(text: string, sender?: string, color?: string) {
    const nick = sender ?? (guestNickname.value.trim() || undefined);
    return request<{ ok: true }>("/api/control/danmaku", {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(nick ? { sender: nick } : {}),
        ...(color ? { color } : {}),
      }),
    });
  },
  submitFeedback(opts: {
    category: string;
    message: string;
    sender?: string | null;
    page?: string | null;
    song_id?: number | null;
    song_title?: string | null;
  }) {
    const nick = opts.sender ?? (guestNickname.value.trim() || null);
    return request<{ ok: true; id: number; created_at: number }>("/api/feedback", {
      method: "POST",
      body: JSON.stringify({
        category: opts.category,
        message: opts.message,
        ...(nick ? { sender: nick } : {}),
        ...(opts.page ? { page: opts.page } : {}),
        ...(opts.song_id ? { song_id: opts.song_id } : {}),
        ...(opts.song_title ? { song_title: opts.song_title } : {}),
      }),
    });
  },
  listFeedback() {
    return request<{
      items: Array<{
        id: number;
        category: string;
        message: string;
        sender: string | null;
        song_id: number | null;
        song_title: string | null;
        page: string | null;
        created_at: number;
      }>;
    }>("/api/feedback");
  },
  deleteFeedback(id: number) {
    return request<{ ok: true }>(`/api/feedback/${id}`, { method: "DELETE" });
  },
  setPreferences(opts: {
    auto_accompaniment?: boolean;
    idle_filler?: boolean;
    ai_mode?: "auto" | "realtime";
    vocal_reduce_level?: "gentle" | "deep";
  }) {
    return request<{
      ok: true;
      auto_accompaniment?: boolean;
      idle_filler?: boolean;
      ai_mode?: "auto" | "realtime";
      vocal_reduce_level?: "gentle" | "deep";
    }>(
      "/api/control/preferences",
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    );
  },
  history() {
    return request<{ items: HistoryItem[] }>("/api/history");
  },
  aiStatus() {
    return request<AiStatus>("/api/ai/status");
  },
  separateSong(
    song_id: number,
    opts?: { force?: boolean; priority?: boolean; front?: boolean; preempt?: boolean },
  ) {
    return request<{ ok: boolean; accepted: boolean; reason?: string; status: AiStatus }>(
      `/api/songs/${song_id}/separate`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? { priority: true }),
      },
    );
  },
  separateAllCached() {
    return request<{ ok: boolean; queued: number; status: AiStatus }>(
      "/api/ai/separate-cached",
      { method: "POST" },
    );
  },
  reportWebProgress(info: {
    song_id: number | null;
    position: number;
    duration: number;
    paused: boolean;
  }) {
    return request<{ ok: true }>("/api/web-player/progress", {
      method: "POST",
      body: JSON.stringify(info),
    });
  },
  reportWebEnded(song_id: number | null) {
    return request<{ ok: true }>("/api/web-player/ended", {
      method: "POST",
      body: JSON.stringify({ song_id }),
    });
  },
  lyrics(opts: { song_id?: number; title?: string; artist?: string; q?: string }) {
    const u = new URLSearchParams();
    if (opts.song_id) u.set("song_id", String(opts.song_id));
    if (opts.title) u.set("title", opts.title);
    if (opts.artist) u.set("artist", opts.artist);
    if (opts.q) u.set("q", opts.q);
    return request<{
      synced: Array<{ time: number; text: string }>;
      plain: string | null;
      matched_title: string | null;
      matched_artist: string | null;
      matched_source?: string | null;
      candidates?: Array<{
        title: string;
        artist: string;
        source: string;
        duration: number | null;
        synced: Array<{ time: number; text: string }>;
        plain: string | null;
      }>;
    }>(`/api/lyrics?${u}`);
  },
  player() {
    return request<{
      current_song: Song | null;
      stream_url?: string | null;
      paused?: boolean;
      position?: number;
      duration?: number;
      volume?: number;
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
      playback_mode?: "web" | "mpv";
    }>("/api/player");
  },
  health() {
    return request<{
      ok: boolean;
      playback_mode?: "web" | "mpv";
      openlist_up: boolean;
      openlist_admin_url: string;
      mpv_ready: boolean;
      library_path: string;
      db_songs: number;
      db_cached: number;
    }>("/api/health");
  },
  qr() {
    return request<{
      url: string;
      local_domain_url?: string | null;
      qr_data_url: string;
      lan_ips: string[];
    }>(
      "/api/admin/qrcode",
    );
  },
  qrWifi() {
    return request<{
      configured: boolean;
      qr_data_url: string | null;
      ssid?: string;
      security?: string;
    }>("/api/admin/qrcode/wifi");
  },
  scan(max_depth = 3) {
    return request<{ inserted: number; updated: number; skipped: number }>(
      "/api/admin/scan",
      {
        method: "POST",
        body: JSON.stringify({ max_depth }),
      },
    );
  },
  importLocal(path?: string) {
    return request<{
      added: number;
      skipped: number;
      scanned: number;
      scanned_path: string;
    }>("/api/admin/import-local", {
      method: "POST",
      body: JSON.stringify(path ? { path } : {}),
    });
  },
  pickFolder() {
    return request<{ path: string | null }>("/api/admin/pick-folder", {
      method: "POST",
      body: "{}",
    });
  },
  downloadBatch(ids: number[]) {
    return request<{ enqueued: number; total_in_session: number }>(
      "/api/admin/download/batch",
      {
        method: "POST",
        body: JSON.stringify({ ids }),
      },
    );
  },
  downloadState() {
    return request<{
      counts: Record<string, number>;
      tasks: Array<{
        id: number;
        cloud_path: string;
        artist: string;
        title: string;
        size_bytes: number | null;
        state: "queued" | "downloading" | "done" | "failed" | "skipped";
        bytesWritten: number;
        bytesTotal: number | null;
        error: string | null;
      }>;
    }>("/api/admin/download/state");
  },
  abortDownloads() {
    return request<{ aborted: true }>("/api/admin/download/abort", {
      method: "POST",
    });
  },
  baiduScan(opts?: { root?: string; max_depth?: number }) {
    return request<{
      running: boolean;
      progress: {
        phase: string;
        current_dir: string | null;
        dirs: number;
        inserted: number;
        updated: number;
        skipped: number;
      } | null;
    }>("/api/admin/baidu-scan", {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    });
  },
  baiduScanState() {
    return request<{
      running: boolean;
      progress: {
        phase: string;
        current_dir: string | null;
        dirs: number;
        inserted: number;
        updated: number;
        skipped: number;
        pruned?: number;
      } | null;
      last_scanned_at: number | null;
    }>("/api/admin/baidu-scan/state");
  },
  baiduScanAbort() {
    return request<{ aborted: true }>("/api/admin/baidu-scan/abort", {
      method: "POST",
    });
  },
  organizePlan() {
    return request<{
      total_local_rows: number;
      in_queue_skipped: number;
      already_organized: number;
      to_move: number;
      sample: Array<{
        id: number;
        artist: string;
        title: string;
        from: string;
        to: string;
        collides_with_plan: boolean;
      }>;
    }>("/api/admin/organize", { method: "POST", body: "{}" });
  },
  organizeApply(maxFiles?: number) {
    return request<{
      running: boolean;
      progress: {
        phase: string;
        total: number;
        moved: number;
        failed: number;
        current_from: string | null;
        current_to: string | null;
      } | null;
    }>("/api/admin/organize/apply", {
      method: "POST",
      body: JSON.stringify(maxFiles ? { max_files: maxFiles } : {}),
    });
  },
  organizeState() {
    return request<{
      running: boolean;
      progress: {
        phase: string;
        total: number;
        moved: number;
        failed: number;
        current_from: string | null;
        current_to: string | null;
        error?: string | null;
      } | null;
    }>("/api/admin/organize/state");
  },
  organizeAbort() {
    return request<{ aborted: true }>("/api/admin/organize/abort", {
      method: "POST",
    });
  },
  onlineStatus() {
    return request<{
      enabled: boolean;
      youtube_enabled: boolean;
      bilibili_enabled?: boolean;
      douyin_enabled: boolean;
      yt_dlp_installed: boolean;
      yt_dlp_path: string | null;
    }>("/api/online/status");
  },
  onlineSearch(source: "yt" | "bili" | "dy", query: string, limit = 20, ktv_mode = true) {
    return request<{ results: OnlineResult[] }>("/api/online/search", {
      method: "POST",
      body: JSON.stringify({ source, query, limit, ktv_mode }),
    });
  },
  onlineHot(source: "yt" | "bili" | "dy", limit = 30, category: OnlineHotCategory = "new") {
    return request<{ results: OnlineResult[] }>("/api/online/hot", {
      method: "POST",
      body: JSON.stringify({ source, limit, category }),
    });
  },
  onlineEnqueue(opts: {
    source: "yt" | "bili" | "dy";
    video_id: string;
    title: string;
    channel?: string | null;
    duration_seconds?: number | null;
    thumbnail?: string | null;
    top?: boolean;
    added_by?: string | null;
  }) {
    const nick = guestNickname.value.trim();
    return request<{ queued: unknown }>("/api/online/enqueue", {
      method: "POST",
      body: JSON.stringify({
        ...opts,
        added_by: opts.added_by ?? (nick || getClientId()),
      }),
    });
  },
  cleanupEmptyDirs(apply: boolean) {
    return request<{
      dry_run: boolean;
      attempted: number;
      removed: number;
      count?: number;
      sample?: string[];
      failed?: Array<{ dir: string; error: string }>;
    }>("/api/admin/organize/cleanup-empty-dirs", {
      method: "POST",
      body: JSON.stringify({ apply }),
    });
  },
  reparseFilenames(apply: boolean) {
    return request<{
      dry_run: boolean;
      scanned: number;
      changed: number;
      sample: Array<{
        id: number;
        before: { title: string; artist: string };
        after: { title: string; artist: string };
      }>;
    }>("/api/admin/reparse-filenames", {
      method: "POST",
      body: JSON.stringify({ apply }),
    });
  },
  dedupe(apply: boolean) {
    return request<{
      dry_run: boolean;
      groups_with_dupes: number | string;
      candidates_to_delete: number;
      deleted: number;
      sample: Array<{
        kept: { id: number; title: string; artist: string };
        removed: Array<{ id: number; title: string; artist: string }>;
      }>;
    }>("/api/admin/dedupe", {
      method: "POST",
      body: JSON.stringify({ apply }),
    });
  },
};
