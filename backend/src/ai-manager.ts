import { EventEmitter } from "node:events";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db, Song } from "./db.ts";
import { aiInstPathForVideo } from "./ai-separator.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface AiSeparationStatus {
  available: boolean;
  active_song_id: number | null;
  active_progress: number;
  queued_song_ids: number[];
  ready_count: number;
}

type WorkerMsg =
  | { type: "progress"; songId: number; progress: number }
  | { type: "done"; songId: number; outputPath: string }
  | { type: "error"; songId: number; error: string };

/**
 * Background priority queue that separates cached stereo songs into
 * `<video>.inst.m4a` using an isolated child worker process so HTTP/WS and
 * audio playback never stutter.
 */
export class AiSeparationManager extends EventEmitter {
  private queue: Array<{ songId: number; force: boolean; priority: boolean }> = [];
  private activeSongId: number | null = null;
  private activePriority = false;
  private activeForce = false;
  private activeProgress = 0;
  private activeTmpPath: string | null = null;
  private worker: ChildProcess | null = null;
  private stopped = false;

  constructor(
    private db: Db,
    private modelPath: string,
    private opts: { threads?: number } = {},
  ) {
    super();
  }

  isAvailable(): boolean {
    return existsSync(this.modelPath);
  }

  getStatus(): AiSeparationStatus {
    const readyRow = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM songs WHERE ai_inst_path IS NOT NULL AND ai_inst_path != ''",
      )
      .get() as { c: number };
    return {
      available: this.isAvailable(),
      active_song_id: this.activeSongId,
      active_progress: this.activeProgress,
      queued_song_ids: this.queue.map((q) => q.songId),
      ready_count: readyRow?.c ?? 0,
    };
  }

  enqueue(
    songId: number,
    opts?: { priority?: boolean; front?: boolean; preempt?: boolean; force?: boolean },
  ): { accepted: boolean; reason?: string } {
    if (this.stopped) return { accepted: false, reason: "stopped" };
    if (!this.isAvailable()) return { accepted: false, reason: "model_missing" };

    const song = this.db
      .prepare("SELECT * FROM songs WHERE id = ?")
      .get(songId) as Song | undefined;
    if (!song || !song.cached || !song.local_path || !existsSync(song.local_path)) {
      return { accepted: false, reason: "not_cached" };
    }

    if (
      !opts?.force &&
      (song.audio_layout === "dual-L" || song.audio_layout === "dual-R")
    ) {
      return { accepted: false, reason: "dual_channel_ktv" };
    }

    const expectedInst = aiInstPathForVideo(song.local_path);
    if (!opts?.force && song.ai_inst_path && existsSync(song.ai_inst_path)) {
      return { accepted: true, reason: "already_ready" };
    }
    if (!opts?.force && existsSync(expectedInst)) {
      this.db
        .prepare("UPDATE songs SET ai_inst_path = ? WHERE id = ?")
        .run(expectedInst, song.id);
      this.emit("ready", { songId: song.id, aiInstPath: expectedInst });
      this.emit("status", this.getStatus());
      return { accepted: true, reason: "already_ready" };
    }

    if (this.activeSongId === songId) {
      return { accepted: true, reason: "in_progress" };
    }

    const existingIdx = this.queue.findIndex((q) => q.songId === songId);
    if (existingIdx >= 0) {
      const existing = this.queue[existingIdx];
      if (opts?.front) {
        if (existingIdx > 0) {
          this.queue.splice(existingIdx, 1);
          this.queue.unshift(existing);
        }
        existing.priority = true;
      } else if (opts?.priority && !existing.priority) {
        this.queue.splice(existingIdx, 1);
        existing.priority = true;
        const firstBatchIdx = this.queue.findIndex((q) => !q.priority);
        if (firstBatchIdx >= 0) this.queue.splice(firstBatchIdx, 0, existing);
        else this.queue.push(existing);
      }
      if (
        (opts?.priority || opts?.front) &&
        this.activeSongId !== null &&
        this.activeSongId !== songId &&
        (!this.activePriority || (opts?.preempt && this.activeProgress < 0.85))
      ) {
        this.preemptActive(true);
      }
      this.emit("status", this.getStatus());
      return { accepted: true, reason: "queued" };
    }

    const entry = {
      songId,
      force: Boolean(opts?.force),
      priority: Boolean(opts?.priority || opts?.front),
    };
    if (opts?.front) {
      this.queue.unshift(entry);
    } else if (opts?.priority) {
      // Singing queue songs stay ordered behind other queued songs, ahead of background library batch.
      const firstBatchIdx = this.queue.findIndex((q) => !q.priority);
      if (firstBatchIdx >= 0) this.queue.splice(firstBatchIdx, 0, entry);
      else this.queue.push(entry);
    } else {
      this.queue.push(entry);
    }
    if (
      (opts?.priority || opts?.front) &&
      this.activeSongId !== null &&
      this.activeSongId !== songId &&
      (!this.activePriority || (opts?.preempt && this.activeProgress < 0.85))
    ) {
      this.preemptActive(true);
    }
    this.emit("status", this.getStatus());
    void this.pump();
    return { accepted: true, reason: "queued" };
  }

  /** Abort an active separation if the song was skipped early (<70%) and is not queued elsewhere. */
  cancelIfNotQueued(songId: number): void {
    const stillQueued = Boolean(
      this.db.prepare("SELECT id FROM queue WHERE song_id = ? LIMIT 1").get(songId),
    );
    if (stillQueued) return;
    if (this.activeSongId === songId && this.activeProgress < 0.7) {
      this.preemptActive(false);
    } else {
      const idx = this.queue.findIndex((q) => q.songId === songId && q.priority);
      if (idx >= 0) {
        this.queue.splice(idx, 1);
        this.emit("status", this.getStatus());
      }
    }
  }

  private preemptActive(requeue: boolean): void {
    if (!this.worker || this.activeSongId === null) return;
    const prevId = this.activeSongId;
    const prevForce = this.activeForce;
    const prevPriority = this.activePriority;
    try {
      this.worker.kill();
    } catch {
      /* ignore */
    }
    if (requeue && !this.queue.some((q) => q.songId === prevId)) {
      const item = { songId: prevId, force: prevForce, priority: prevPriority };
      if (prevPriority) {
        // Put preempted singing-queue item right behind the new top priority item
        const insertAt = this.queue.length > 0 ? 1 : 0;
        this.queue.splice(insertAt, 0, item);
      } else {
        this.queue.push(item);
      }
    }
  }

  enqueueAllCached(): number {
    if (!this.isAvailable()) return 0;
    const rows = this.db
      .prepare(
        `SELECT id, local_path, ai_inst_path, audio_layout FROM songs
         WHERE cached = 1 AND local_path IS NOT NULL
           AND (audio_layout IS NULL OR audio_layout NOT IN ('dual-L', 'dual-R'))
         ORDER BY COALESCE(last_played_at, 0) DESC, id DESC`,
      )
      .all() as Array<{
      id: number;
      local_path: string;
      ai_inst_path: string | null;
      audio_layout: string | null;
    }>;
    let added = 0;
    for (const r of rows) {
      if (r.ai_inst_path && existsSync(r.ai_inst_path)) continue;
      const res = this.enqueue(r.id);
      if (res.accepted && res.reason === "queued") added++;
    }
    return added;
  }

  private pump(): void {
    if (this.stopped || this.activeSongId !== null || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    const song = this.db
      .prepare("SELECT * FROM songs WHERE id = ?")
      .get(next.songId) as Song | undefined;
    if (!song || !song.cached || !song.local_path || !existsSync(song.local_path)) {
      this.emit("status", this.getStatus());
      this.pump();
      return;
    }

    const outputPath = aiInstPathForVideo(song.local_path);
    this.activeSongId = song.id;
    this.activePriority = next.priority;
    this.activeForce = next.force;
    this.activeProgress = 0;
    this.emit("status", this.getStatus());
    this.emit("progress", { songId: song.id, progress: 0 });

    const workerPath = resolve(__dirname, "ai-worker.ts");
    const execArgv: string[] = [];
    for (let i = 0; i < process.execArgv.length; i++) {
      const arg = process.execArgv[i];
      if (arg === "--eval" || arg === "-e") {
        i++;
        continue;
      }
      execArgv.push(arg);
    }
    const child = fork(workerPath, [], {
      execArgv,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    if (child.pid) {
      try {
        setPriority(child.pid, constants.priority.PRIORITY_LOW);
      } catch {
        /* ignore if OS denies nice adjustment */
      }
    }
    this.worker = child;
    this.activeTmpPath = `${outputPath}.tmp-${child.pid}.m4a`;

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (this.activeTmpPath && existsSync(this.activeTmpPath)) {
        try {
          unlinkSync(this.activeTmpPath);
        } catch {
          /* ignore */
        }
      }
      this.activeTmpPath = null;
      this.activeSongId = null;
      this.activePriority = false;
      this.activeForce = false;
      this.activeProgress = 0;
      this.worker = null;
      this.emit("status", this.getStatus());
      this.pump();
    };

    child.on("message", (msg: WorkerMsg) => {
      if (msg.type === "progress" && msg.songId === song.id) {
        this.activeProgress = msg.progress;
        this.emit("progress", { songId: song.id, progress: msg.progress });
      } else if (msg.type === "done" && msg.songId === song.id) {
        this.db
          .prepare("UPDATE songs SET ai_inst_path = ? WHERE id = ?")
          .run(msg.outputPath, song.id);
        console.log(`[ai-sep] ready for "${song.title}" -> ${msg.outputPath}`);
        this.emit("ready", { songId: song.id, aiInstPath: msg.outputPath });
        child.kill();
        finish();
      } else if (msg.type === "error" && msg.songId === song.id) {
        console.warn(`[ai-sep] failed for "${song.title}": ${msg.error}`);
        this.emit("error", { songId: song.id, error: msg.error });
        child.kill();
        finish();
      }
    });

    child.on("exit", () => {
      finish();
    });

    child.send({
      songId: song.id,
      videoPath: song.local_path,
      outputPath,
      modelPath: this.modelPath,
      threads: this.opts.threads ?? 2,
    });
  }

  stop(): void {
    this.stopped = true;
    this.queue = [];
    if (this.worker) {
      try {
        this.worker.kill();
      } catch {
        /* ignore */
      }
      this.worker = null;
    }
    this.activeSongId = null;
  }
}
