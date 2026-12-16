/**
 * yt-dlp wrapper for "online" video sources (YouTube + Douyin).
 *
 * Three operations:
 *   search(source, query, limit) — returns a list of {videoId, title, ...}
 *   hotlist(source, limit)       — top-N trending list (no query)
 *   resolveDirectUrl(cloudPath)  — converts our "online://yt/<id>" pseudo-
 *                                   path into a CDN URL mpv can stream.
 *
 * We spawn yt-dlp as a subprocess. Its JSON-Lines output (--dump-json
 * --flat-playlist) lets us collect entries without loading the entire
 * playlist into memory.
 *
 * Direct URLs from YouTube expire after ~6 hours; we never cache them.
 * Every play decision goes through resolveDirectUrl().
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

export type OnlineSource = "yt" | "bili" | "dy";

export type OnlineHotCategory = "new" | "zh" | "en" | "hk" | "hot";

export type OnlineResult = {
  source: OnlineSource;
  video_id: string;
  /** Original watch-page URL (used as yt-dlp input later) */
  url: string;
  title: string;
  channel: string | null;
  duration_seconds: number | null;
  thumbnail: string | null;
};

export type OnlineConfig = {
  enabled: boolean;
  youtube_enabled: boolean;
  bilibili_enabled?: boolean;
  douyin_enabled: boolean;
  proxy: string;
  yt_dlp_path: string;
  cookies_from_browser?: string;
  js_runtime?: string;
  auto_cache?: boolean;
  cache_max_gb?: number;
  search_timeout_ms: number;
  resolve_timeout_ms: number;
};

/** Cached probe so we don't shell out on every request. */
let probedBinary: string | null = null;
let probedAt = 0;

/** Find yt-dlp on PATH (or use the explicit config override). */
export function probeYtDlp(cfg: OnlineConfig): string | null {
  if (cfg.yt_dlp_path) return cfg.yt_dlp_path;
  if (probedBinary && Date.now() - probedAt < 60_000) return probedBinary;
  const which = platform() === "win32" ? "where" : "which";
  const probe = spawnSync(which, ["yt-dlp"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim()) {
    probedBinary = probe.stdout.trim().split(/\r?\n/)[0];
    probedAt = Date.now();
    return probedBinary;
  }
  // Also try yt-dlp.exe on Windows in case `where` returns 1 (it does
  // for some PATH setups).
  if (platform() === "win32") {
    const probe2 = spawnSync(which, ["yt-dlp.exe"], { encoding: "utf8" });
    if (probe2.status === 0 && probe2.stdout.trim()) {
      probedBinary = probe2.stdout.trim().split(/\r?\n/)[0];
      probedAt = Date.now();
      return probedBinary;
    }
  }
  // Fallback well-known install locations when PATH inside service/launchd omits them.
  const fallbacks =
    platform() === "win32"
      ? []
      : [
          join(homedir(), ".local", "bin", "yt-dlp"),
          "/opt/homebrew/bin/yt-dlp",
          "/usr/local/bin/yt-dlp",
        ];
  for (const c of fallbacks) {
    if (existsSync(c)) {
      probedBinary = c;
      probedAt = Date.now();
      return c;
    }
  }
  return null;
}

/** Resolve Node JS runtime path for yt-dlp YouTube extraction. */
export function resolveJsRuntimeArg(cfg: OnlineConfig): string | null {
  const candidate = cfg.js_runtime?.trim() || process.execPath;
  if (candidate && existsSync(candidate)) {
    return `node:${candidate}`;
  }
  return null;
}

/** Build shared yt-dlp args (proxy, JS runtime, optional browser cookies). */
export function buildYtDlpArgs(
  cfg: OnlineConfig,
  opts?: { withCookies?: boolean },
): string[] {
  const args: string[] = ["--no-warnings"];
  if (cfg.proxy) args.push("--proxy", cfg.proxy);
  const runtime = resolveJsRuntimeArg(cfg);
  if (runtime) args.push("--js-runtimes", runtime);
  if (opts?.withCookies && cfg.cookies_from_browser?.trim()) {
    args.push("--cookies-from-browser", cfg.cookies_from_browser.trim());
  }
  return args;
}

/** Append KTV keyword when searching for singable versions unless already specified. */
export function applyKtvQueryHint(query: string, ktvMode: boolean): string {
  const trimmed = query.trim();
  if (!ktvMode || !trimmed || /^https?:\/\//i.test(trimmed)) return trimmed;
  if (/(ktv|karaoke|伴奏|纯音乐|消音|instrumental|lyric)/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed} KTV`;
}

/** Parse "mm:ss" or "hh:mm:ss" duration text into seconds. */
export function parseDurationText(text: string | undefined): number | null {
  if (!text) return null;
  const parts = text.trim().split(":").map((n) => Number(n));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  return parts.reduce((acc, v) => acc * 60 + v, 0);
}

/** Extract OnlineResult[] from YouTube InnerTube search JSON response. */
export function extractVideoRenderers(
  json: unknown,
  limit = 20,
): OnlineResult[] {
  const out: OnlineResult[] = [];
  const root = json as {
    contents?: {
      twoColumnSearchResultsRenderer?: {
        primaryContents?: {
          sectionListRenderer?: {
            contents?: Array<{
              itemSectionRenderer?: {
                contents?: Array<{ videoRenderer?: Record<string, unknown> }>;
              };
            }>;
          };
        };
      };
    };
  };
  const sections =
    root?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents ?? [];
  for (const sec of sections) {
    const items = sec?.itemSectionRenderer?.contents ?? [];
    for (const item of items) {
      const v = item?.videoRenderer;
      if (!v) continue;
      const videoId = String(v.videoId ?? "");
      if (!videoId) continue;
      const duration = parseDurationText(
        (v.lengthText as { simpleText?: string } | undefined)?.simpleText,
      );
      // Skip live streams (no duration) so KTV playback stays bounded.
      if (duration === null) continue;
      const runs = (v.title as { runs?: Array<{ text?: string }> } | undefined)?.runs;
      const title = runs?.map((r) => r.text ?? "").join("").trim() || "(untitled)";
      const channel =
        (v.ownerText as { runs?: Array<{ text?: string }> } | undefined)?.runs?.[0]
          ?.text ?? null;
      const thumbs = (
        v.thumbnail as { thumbnails?: Array<{ url?: string }> } | undefined
      )?.thumbnails;
      const thumbnail =
        thumbs && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url ?? null : null;
      out.push({
        source: "yt",
        video_id: videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title,
        channel,
        duration_seconds: duration,
        thumbnail,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

type CacheEntry = { expiresAt: number; results: OnlineResult[] };
const searchCache = new Map<string, CacheEntry>();

function getCached(key: string): OnlineResult[] | null {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    searchCache.delete(key);
    return null;
  }
  return hit.results;
}

function setCached(key: string, results: OnlineResult[], ttlMs: number): void {
  if (searchCache.size > 100) {
    const firstKey = searchCache.keys().next().value;
    if (firstKey) searchCache.delete(firstKey);
  }
  searchCache.set(key, { expiresAt: Date.now() + ttlMs, results });
}

function stripHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

export function extractBilibiliResults(
  json: unknown,
  limit = 20,
): OnlineResult[] {
  const out: OnlineResult[] = [];
  const list =
    (json as { data?: { result?: Array<Record<string, unknown>> } })?.data
      ?.result ?? [];
  for (const v of list) {
    const bvid = String(v.bvid ?? "").trim();
    if (!bvid) continue;
    const rawPic = typeof v.pic === "string" ? v.pic.trim() : "";
    const thumbnail = rawPic
      ? rawPic.startsWith("//")
        ? `https:${rawPic}`
        : rawPic
      : null;
    const duration =
      typeof v.duration === "number"
        ? Math.floor(v.duration)
        : parseDurationText(typeof v.duration === "string" ? v.duration : undefined);
    out.push({
      source: "bili",
      video_id: bvid,
      url: `https://www.bilibili.com/video/${bvid}`,
      title: stripHtml(String(v.title ?? "(untitled)")) || "(untitled)",
      channel: typeof v.author === "string" ? v.author : null,
      duration_seconds: duration,
      thumbnail,
    });
    if (out.length >= limit) break;
  }
  return out;
}

const BILI_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
  Referer: "https://www.bilibili.com/",
  Cookie: "buvid3=infoc",
};

async function fastBilibiliSearch(
  query: string,
  limit: number,
  timeoutMs = 7000,
): Promise<OnlineResult[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const url =
      `https://api.bilibili.com/x/web-interface/search/type` +
      `?search_type=video&keyword=${encodeURIComponent(query)}&page=1&page_size=${Math.min(limit, 30)}`;
    const res = await fetch(url, { signal: ac.signal, headers: BILI_HEADERS });
    if (!res.ok) throw new Error(`bilibili search HTTP ${res.status}`);
    const data = (await res.json()) as { code?: number };
    if (data.code && data.code !== 0) {
      throw new Error(`bilibili search code ${data.code}`);
    }
    return extractBilibiliResults(data, limit);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBilibiliDirectUrl(
  bvid: string,
  timeoutMs = 8000,
): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const plRes = await fetch(
      `https://api.bilibili.com/x/player/pagelist?bvid=${encodeURIComponent(bvid)}`,
      { signal: ac.signal, headers: BILI_HEADERS },
    );
    if (!plRes.ok) throw new Error(`bilibili pagelist HTTP ${plRes.status}`);
    const plJson = (await plRes.json()) as {
      data?: Array<{ cid?: number }>;
    };
    const cid = plJson.data?.[0]?.cid;
    if (!cid) throw new Error("bilibili pagelist missing cid");

    const puRes = await fetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=80&fnval=1&platform=html5&high_quality=1`,
      { signal: ac.signal, headers: BILI_HEADERS },
    );
    if (!puRes.ok) throw new Error(`bilibili playurl HTTP ${puRes.status}`);
    const puJson = (await puRes.json()) as {
      code?: number;
      data?: { durl?: Array<{ url?: string }> };
    };
    const direct = puJson.data?.durl?.[0]?.url;
    if (!direct) throw new Error(`bilibili playurl returned no durl (code=${puJson.code})`);
    return direct;
  } finally {
    clearTimeout(timer);
  }
}

async function fastYouTubeSearch(
  query: string,
  limit: number,
  timeoutMs = 7000,
): Promise<OnlineResult[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(
      "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
      {
        method: "POST",
        signal: ac.signal,
        headers: {
          "Content-Type": "application/json",
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: "WEB",
              clientVersion: "2.20250101.00.00",
              hl: "zh-CN",
              gl: "US",
            },
          },
          query,
        }),
      },
    );
    if (!res.ok) throw new Error(`youtubei HTTP ${res.status}`);
    const data = (await res.json()) as unknown;
    return extractVideoRenderers(data, limit);
  } finally {
    clearTimeout(timer);
  }
}

/** Run yt-dlp with the given args, capture stdout, enforce a timeout. */
function runYtDlp(
  bin: string,
  args: string[],
  timeoutMs: number,
  extraArgs: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const fullArgs = [...args, ...extraArgs];
    const proc = spawn(bin, fullArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    proc.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    proc.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      reject(new Error(`yt-dlp timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            `yt-dlp exit ${code}: ${stderr.trim().slice(0, 500) || "(no stderr)"}`,
          ),
        );
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/**
 * Parse the --dump-json output (one JSON object per line) into our
 * OnlineResult shape. Silently drops lines that don't parse.
 */
function parseEntries(
  source: OnlineSource,
  stdout: string,
): OnlineResult[] {
  const out: OnlineResult[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    try {
      const j = JSON.parse(trimmed) as Record<string, unknown>;
      const videoId = String(j.id ?? "");
      if (!videoId) continue;
      const url =
        (j.webpage_url as string | undefined) ??
        (j.url as string | undefined) ??
        (source === "yt"
          ? `https://www.youtube.com/watch?v=${videoId}`
          : source === "bili"
            ? `https://www.bilibili.com/video/${videoId}`
            : `https://www.douyin.com/video/${videoId}`);
      // yt-dlp sometimes emits thumbnail as an array of {url, ...}
      let thumbnail: string | null = null;
      if (typeof j.thumbnail === "string") thumbnail = j.thumbnail;
      else if (Array.isArray(j.thumbnails) && j.thumbnails.length > 0) {
        const last = j.thumbnails[j.thumbnails.length - 1] as
          | { url?: string }
          | undefined;
        thumbnail = last?.url ?? null;
      }
      out.push({
        source,
        video_id: videoId,
        url,
        title: String(j.title ?? "(untitled)"),
        channel:
          (j.uploader as string | undefined) ??
          (j.channel as string | undefined) ??
          null,
        duration_seconds:
          typeof j.duration === "number" ? Math.floor(j.duration) : null,
        thumbnail,
      });
    } catch {
      /* ignore bad lines */
    }
  }
  return out;
}

export async function search(
  cfg: OnlineConfig,
  source: OnlineSource,
  query: string,
  limit = 20,
  opts?: { ktvMode?: boolean },
): Promise<OnlineResult[]> {
  if (source === "yt" && !cfg.youtube_enabled) {
    throw new Error("YouTube is disabled in config (online.youtube_enabled=false)");
  }
  if (source === "bili" && cfg.bilibili_enabled === false) {
    throw new Error("Bilibili is disabled in config (online.bilibili_enabled=false)");
  }
  if (source === "dy" && !cfg.douyin_enabled) {
    throw new Error("Douyin is disabled in config (online.douyin_enabled=false)");
  }
  const cappedLimit = Math.min(Math.max(1, limit), 50);
  const effectiveQuery =
    source === "yt" || source === "bili"
      ? applyKtvQueryHint(query, opts?.ktvMode ?? false)
      : query.trim();
  const cacheKey = `search:${source}:${cappedLimit}:${effectiveQuery}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // Fast InnerTube search for YouTube keywords (~0.8s instead of ~25s yt-dlp cold spawn).
  if (source === "yt" && !cfg.proxy && !/^https?:\/\//i.test(effectiveQuery)) {
    try {
      const fast = await fastYouTubeSearch(effectiveQuery, cappedLimit);
      if (fast.length > 0) {
        setCached(cacheKey, fast, 3 * 60_000);
        return fast;
      }
    } catch {
      /* fall back to yt-dlp below */
    }
  }

  // Fast Bilibili search API (~0.4s) — works without proxy even if YouTube proxy is configured.
  if (source === "bili" && !/^https?:\/\//i.test(effectiveQuery)) {
    const fast = await fastBilibiliSearch(effectiveQuery, cappedLimit);
    if (fast.length > 0) {
      setCached(cacheKey, fast, 3 * 60_000);
    }
    return fast;
  }

  const bin = probeYtDlp(cfg);
  if (!bin) throw new Error("yt-dlp not installed (run `winget install yt-dlp.yt-dlp` or `brew install yt-dlp`)");
  // yt-dlp doesn't implement Douyin search — only watch URLs and the
  // hot feed. For Douyin we accept the query AS a URL (someone pastes
  // a video link from the share sheet); YouTube uses ytsearch.
  const target =
    source === "yt"
      ? /^https?:\/\//i.test(effectiveQuery)
        ? effectiveQuery
        : `ytsearch${cappedLimit}:${effectiveQuery}`
      : effectiveQuery;
  if (source === "dy" && !/^https?:\/\//.test(target)) {
    throw new Error(
      "Douyin 搜索不支持关键词；请粘贴抖音视频链接（v.douyin.com 短链或 douyin.com/video/...）",
    );
  }
  const args = [
    target,
    "--dump-json",
    "--flat-playlist",
    "--no-playlist", // for single-video URLs that get accidentally matched
    "--playlist-end",
    String(cappedLimit),
  ];
  const { stdout } = await runYtDlp(
    bin,
    args,
    cfg.search_timeout_ms,
    buildYtDlpArgs(cfg, { withCookies: false }),
  );
  const parsed = parseEntries(source, stdout);
  if (parsed.length > 0) setCached(cacheKey, parsed, 3 * 60_000);
  return parsed;
}

const HOT_QUERIES: Record<OnlineHotCategory, string> = {
  new: "2026 华语新歌 KTV 伴奏",
  zh: "华语流行 热门 KTV 伴奏",
  en: "pop hits karaoke lyrics instrumental",
  hk: "粤语经典 KTV 伴奏",
  hot: "热门 KTV 伴奏",
};

export async function hotlist(
  cfg: OnlineConfig,
  source: OnlineSource,
  limit = 50,
  category: OnlineHotCategory = "new",
): Promise<OnlineResult[]> {
  if (source === "yt" && !cfg.youtube_enabled) {
    throw new Error("YouTube is disabled in config");
  }
  if (source === "bili" && cfg.bilibili_enabled === false) {
    throw new Error("Bilibili is disabled in config");
  }
  if (source === "dy" && !cfg.douyin_enabled) {
    throw new Error("Douyin is disabled in config");
  }
  const cappedLimit = Math.min(Math.max(1, limit), 50);
  const query = HOT_QUERIES[category] ?? HOT_QUERIES.new;
  const cacheKey = `hot:${source}:${category}:${cappedLimit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  if (source === "yt" && !cfg.proxy) {
    try {
      const fast = await fastYouTubeSearch(query, cappedLimit);
      if (fast.length > 0) {
        setCached(cacheKey, fast, 30 * 60_000);
        return fast;
      }
    } catch {
      /* fall back to yt-dlp below */
    }
  }

  if (source === "bili") {
    const fast = await fastBilibiliSearch(query, cappedLimit);
    if (fast.length > 0) {
      setCached(cacheKey, fast, 30 * 60_000);
    }
    return fast;
  }

  const bin = probeYtDlp(cfg);
  if (!bin) throw new Error("yt-dlp not installed");
  const target =
    source === "yt"
      ? `ytsearch${cappedLimit}:${query}`
      : "https://www.douyin.com/hot";
  const args = [
    target,
    "--dump-json",
    "--flat-playlist",
    "--playlist-end",
    String(cappedLimit),
  ];
  const { stdout } = await runYtDlp(
    bin,
    args,
    cfg.search_timeout_ms,
    buildYtDlpArgs(cfg, { withCookies: false }),
  );
  const parsed = parseEntries(source, stdout);
  if (parsed.length > 0) setCached(cacheKey, parsed, 30 * 60_000);
  return parsed;
}

const directUrlCache = new Map<string, { url: string; expiresAt: number }>();
const inFlightResolves = new Map<string, Promise<string>>();

/** Wait for an active direct-URL resolution of `url` (if any) to settle. */
export async function waitForInFlightResolve(url: string): Promise<void> {
  const existing = inFlightResolves.get(url);
  if (!existing) return;
  try {
    await existing;
  } catch {
    /* ignore */
  }
}

/**
 * Pull a direct-stream URL out of a YouTube/Douyin watch page. mpv
 * needs the actual media URL because we don't want it to spawn its
 * own yt-dlp (different binary path, different proxy, harder to debug).
 *
 * Caches resolved CDN URLs for 2 hours (YouTube links stay valid ~6h) and
 * deduplicates concurrent resolutions so prefetching and playback share work.
 */
export async function resolveDirectUrl(
  cfg: OnlineConfig,
  url: string,
): Promise<string> {
  const cached = directUrlCache.get(url);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.url;
  }
  const existing = inFlightResolves.get(url);
  if (existing) return existing;

  const task = (async () => {
    const biliMatch = !cfg.proxy
      ? url.match(/bilibili\.com\/video\/(BV[a-zA-Z0-9]+)/)
      : null;
    if (biliMatch) {
      try {
        const direct = await resolveBilibiliDirectUrl(biliMatch[1]);
        directUrlCache.set(url, {
          url: direct,
          expiresAt: Date.now() + 90 * 60_000,
        });
        return direct;
      } catch {
        /* fall back to yt-dlp below */
      }
    }

    const bin = probeYtDlp(cfg);
    if (!bin) throw new Error("yt-dlp not installed");
    const args = [
      url,
      "-g",
      "--no-playlist",
      "--format",
      "best[vcodec^=avc1][height<=1080]/best[ext=mp4][height<=1080]/best[height<=1080]/best",
    ];
    const { stdout } = await runYtDlp(
      bin,
      args,
      cfg.resolve_timeout_ms,
      buildYtDlpArgs(cfg, { withCookies: true }),
    );
    const lines = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) throw new Error("yt-dlp returned no direct URL");
    directUrlCache.set(url, {
      url: lines[0],
      expiresAt: Date.now() + 2 * 60 * 60_000,
    });
    return lines[0];
  })();

  inFlightResolves.set(url, task);
  try {
    return await task;
  } finally {
    inFlightResolves.delete(url);
  }
}

/**
 * Build the synthetic cloud_path used to represent an online video in
 * the songs table. We squeeze type + id into the URL so the
 * orchestrator can route by prefix without a new schema column.
 */
export function makeCloudPath(source: OnlineSource, videoId: string): string {
  return `online://${source}/${videoId}`;
}

/**
 * Inverse: parse a cloud_path back into (source, videoId). Returns null
 * if it isn't one of ours.
 */
export function parseCloudPath(
  cloudPath: string,
): { source: OnlineSource; videoId: string } | null {
  const m = cloudPath.match(/^online:\/\/(yt|bili|dy)\/(.+)$/);
  if (!m) return null;
  return { source: m[1] as OnlineSource, videoId: m[2] };
}

export function watchUrlFor(
  source: OnlineSource,
  videoId: string,
): string {
  if (source === "yt") return `https://www.youtube.com/watch?v=${videoId}`;
  if (source === "bili") return `https://www.bilibili.com/video/${videoId}`;
  return `https://www.douyin.com/video/${videoId}`;
}
