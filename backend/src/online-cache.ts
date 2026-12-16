import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.ts";
import { probeAudioLayout } from "./audio-probe.ts";
import { aiInstPathForVideo } from "./ai-separator.ts";
import {
  buildYtDlpArgs,
  makeCloudPath,
  probeYtDlp,
  waitForInFlightResolve,
  watchUrlFor,
  type OnlineConfig,
  type OnlineSource,
} from "./online-source.ts";

/**
 * Background cache for online (YouTube) KTV tracks.
 * While mpv streams the video right away, this downloads a 1080p MP4 copy
 * into `<libraryPath>/yt-cache/<videoId>.mp4` so future plays load from SSD
 * with zero buffering, and evicts oldest files once `cache_max_gb` is hit.
 */
export class OnlineCacheManager extends EventEmitter {
  private cacheDir: string;
  private inFlight = new Set<string>();
  private activeDownloads = new Set<string>();
  private queue: Array<{ source: OnlineSource; videoId: string }> = [];
  private activeWorkers = 0;
  private readonly maxWorkers = 2;

  constructor(
    private db: Db,
    private libraryPath: string,
    private cfg: OnlineConfig,
  ) {
    super();
    this.cacheDir = join(libraryPath, "yt-cache");
  }

  enqueue(source: OnlineSource, videoId: string, opts?: { priority?: boolean }): void {
    if (!this.cfg.enabled || !this.cfg.auto_cache) return;
    if (source !== "yt" && source !== "bili") return;
    if (!/^[a-zA-Z0-9_-]{4,40}$/.test(videoId)) return;

    const key = `${source}/${videoId}`;
    if (this.inFlight.has(key)) {
      if (opts?.priority && !this.activeDownloads.has(key)) {
        const idx = this.queue.findIndex(
          (q) => q.source === source && q.videoId === videoId,
        );
        if (idx > 0) {
          const [item] = this.queue.splice(idx, 1);
          this.queue.unshift(item);
        }
      }
      return;
    }

    const targetPath = join(this.cacheDir, `${videoId}.mp4`);
    if (existsSync(targetPath)) {
      this.markCached(makeCloudPath(source, videoId), targetPath);
      void this.analyzeCachedLayout(makeCloudPath(source, videoId), targetPath);
      this.emit("cached", { source, videoId });
      return;
    }

    this.inFlight.add(key);
    if (opts?.priority) {
      this.queue.unshift({ source, videoId });
    } else {
      this.queue.push({ source, videoId });
    }
    // Brief 1.5s yield so initial playback resolution kicks off cleanly first,
    // then immediately pre-cache upcoming queued songs in parallel.
    setTimeout(() => void this.pump(), 1500);
  }

  isCaching(source: OnlineSource, videoId: string): boolean {
    return this.inFlight.has(`${source}/${videoId}`);
  }

  private pump(): void {
    while (this.activeWorkers < this.maxWorkers && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const key = `${next.source}/${next.videoId}`;
      this.activeWorkers++;
      this.activeDownloads.add(key);
      void (async () => {
        try {
          await this.downloadOne(next.source, next.videoId);
          this.emit("cached", next);
        } catch (err) {
          console.warn(`[online-cache] failed for ${key}:`, err);
        } finally {
          this.activeDownloads.delete(key);
          this.inFlight.delete(key);
          this.activeWorkers--;
          this.pump();
        }
      })();
    }
  }

  private async analyzeCachedLayout(
    cloudPath: string,
    filePath: string,
  ): Promise<void> {
    try {
      const row = this.db
        .prepare("SELECT audio_layout FROM songs WHERE cloud_path = ?")
        .get(cloudPath) as { audio_layout?: string } | undefined;
      if (row && row.audio_layout && row.audio_layout !== "unknown") return;
      const probed = await probeAudioLayout(filePath);
      if (!probed) return;
      if (probed.vocalChannel) {
        this.db
          .prepare(
            "UPDATE songs SET audio_layout = ?, vocal_channel = ? WHERE cloud_path = ?",
          )
          .run(probed.layout, probed.vocalChannel, cloudPath);
      } else {
        this.db
          .prepare("UPDATE songs SET audio_layout = ? WHERE cloud_path = ?")
          .run(probed.layout, cloudPath);
      }
    } catch {
      /* ignore */
    }
  }

  private markCached(cloudPath: string, filePath: string): void {
    try {
      const st = statSync(filePath);
      if (st.size <= 0) return;
      const instPath = aiInstPathForVideo(filePath);
      const aiInst = existsSync(instPath) ? instPath : null;
      this.db
        .prepare(
          "UPDATE songs SET cached = 1, local_path = ?, size_bytes = ?, ai_inst_path = COALESCE(ai_inst_path, ?) WHERE cloud_path = ?",
        )
        .run(filePath, st.size, aiInst, cloudPath);
    } catch {
      /* ignore */
    }
  }

  private async downloadOne(
    source: OnlineSource,
    videoId: string,
  ): Promise<void> {
    const bin = probeYtDlp(this.cfg);
    if (!bin) return;
    mkdirSync(this.cacheDir, { recursive: true });
    const targetPath = join(this.cacheDir, `${videoId}.mp4`);
    const url = watchUrlFor(source, videoId);
    // Let live playback URL resolution finish first so two yt-dlp processes
    // don't contend over Safari cookies and CPU on the exact same video.
    await waitForInFlightResolve(url);
    if (existsSync(targetPath)) {
      const cloudPath = makeCloudPath(source, videoId);
      this.markCached(cloudPath, targetPath);
      await this.analyzeCachedLayout(cloudPath, targetPath);
      return;
    }

    const args = [
      url,
      "--no-playlist",
      "--format",
      "bestvideo[height<=1080][vcodec^=avc1]+bestaudio[acodec^=mp4a]/best[height<=1080][ext=mp4]/bestvideo[height<=1080]+bestaudio/best",
      "--merge-output-format",
      "mp4",
      "-o",
      targetPath,
      "--paths",
      `temp:${this.cacheDir}`,
      ...buildYtDlpArgs(this.cfg, { withCookies: true }),
    ];

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(bin, args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      proc.stderr.on("data", (b: Buffer) => {
        if (stderr.length < 1000) stderr += b.toString();
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code === 0 && existsSync(targetPath)) resolve();
        else reject(new Error(`yt-dlp exit ${code}: ${stderr.trim()}`));
      });
    });

    const cloudPath = makeCloudPath(source, videoId);
    this.markCached(cloudPath, targetPath);
    await this.analyzeCachedLayout(cloudPath, targetPath);
    console.log(`[online-cache] cached ${source}/${videoId} -> ${targetPath}`);
    this.enforceMaxSize();
  }

  private enforceMaxSize(): void {
    const maxBytes = (this.cfg.cache_max_gb ?? 40) * 1024 * 1024 * 1024;
    if (!existsSync(this.cacheDir)) return;
    const files = readdirSync(this.cacheDir)
      .filter((f) => f.endsWith(".mp4"))
      .map((f) => {
        const full = join(this.cacheDir, f);
        const st = statSync(full);
        return { name: f, full, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    let total = files.reduce((acc, f) => acc + f.size, 0);
    for (const f of files) {
      if (total <= maxBytes) break;
      try {
        unlinkSync(f.full);
        const instPath = aiInstPathForVideo(f.full);
        if (existsSync(instPath)) unlinkSync(instPath);
        total -= f.size;
        this.db
          .prepare(
            "UPDATE songs SET cached = 0, local_path = NULL, ai_inst_path = NULL WHERE local_path = ?",
          )
          .run(f.full);
        console.log(`[online-cache] evicted old cache ${f.name}`);
      } catch {
        /* ignore */
      }
    }
  }
}
