import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type { MpvController } from "./mpv-controller.ts";
import { withTransaction } from "./db.ts";
import type { Db, Song, QueueItem, DownloadTask } from "./db.ts";
import type { DownloadManager, DownloadTask as MgrTask } from "./download-manager.ts";
import { probeAudioLayout, type AudioLayout } from "./audio-probe.ts";
import type { AiSeparationManager, AiSeparationStatus } from "./ai-manager.ts";

export type QueueViewRow = {
  queue_id: number;
  position: number;
  song: Song;
  added_by: string | null;
  download: DownloadTask | null;
  is_current: boolean;
};

export type HistoryEntry = {
  song: Song;
  added_by: string | null;
  played_at: number;
  score: number | null;
  rank: string | null;
};

export type OrchestratorEvents = {
  "player.error": (error: { song_id: number; message: string }) => void;
  "queue.updated": () => void;
  "download.progress": (task: DownloadTask) => void;
  "player.state": (state: {
    current_song: Song | null;
    playing: boolean;
    paused: boolean;
    vocal_channel: "L" | "R" | "both";
    pitch: number;
    vocal_reduce: boolean;
    is_online: boolean;
    audio_layout?: AudioLayout;
    show_lyrics?: boolean;
    lyrics_offset?: number;
    video_lead?: number;
    added_by?: string | null;
    auto_accompaniment?: boolean;
    idle_filler?: boolean;
    ai_mode?: "auto" | "realtime";
    vocal_reduce_level?: "gentle" | "deep";
    has_ai_inst?: boolean;
    ai_status?: AiSeparationStatus | null;
  }) => void;
  "ai.progress": (info: { song_id: number; progress: number }) => void;
  "ai.ready": (info: { song_id: number; ai_inst_path: string }) => void;
  "ai.status": (status: AiSeparationStatus) => void;
  "lyrics.state": (state: unknown) => void;
  "player.reaction": (reaction: {
    kind: string;
    emoji: string;
    label: string;
    sender?: string | null;
    ts: number;
  }) => void;
  "player.danmaku": (danmaku: {
    text: string;
    sender?: string | null;
    color?: string;
    ts: number;
  }) => void;
  "player.score": (score: {
    song_id: number;
    title: string;
    singer: string | null;
    score: number;
    rank: "SSS" | "SS" | "S";
    comment: string;
    ts: number;
  }) => void;
};

export interface Orchestrator {
  on<K extends keyof OrchestratorEvents>(
    e: K,
    h: OrchestratorEvents[K],
  ): this;
  emit<K extends keyof OrchestratorEvents>(
    e: K,
    ...a: Parameters<OrchestratorEvents[K]>
  ): boolean;
}

export type PlayerLike = MpvController;

export class Orchestrator extends EventEmitter {
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;
  private currentSongId: number | null = null;
  private loadingInFlight = false;
  private playbackRequested = false;
  private playbackGeneration = 0;
  /**
   * True when mpv is playing a random cached song as filler because the
   * queue head can't play yet (uncached / downloading) or the queue is
   * empty. currentSongId stays null in this state — the filler is not a
   * "real" current song from the queue.
   */
  private fillerActive = false;
  /**
   * Artist + id of the last song loaded (real or filler). Idle filler plays
   * OTHER songs by `lastArtist` (a mini same-singer radio) until the queue
   * resumes; when that artist has no more cached songs it falls back to a
   * random one — and `lastArtist` then follows whatever played, so the radio
   * drifts naturally.
   */
  private lastArtist: string | null = null;
  private lastLoadedId: number | null = null;
  private currentChannelState: "L" | "R" | "both" = "both";
  private currentPitchState = 0;
  private currentVocalReduceState = false;
  /**
   * The user's remembered channel choice. Carries from one song to the
   * next so "上一首切了伴奏，下一首保持伴奏" works.
   *   "auto-accompaniment" — initial state, picks the side opposite the
   *      song's vocal_channel. (KTV default: tap a song, hear the
   *      accompaniment, sing along.)
   *   "L" / "R" / "both" — explicit raw channel the user landed on
   *      (toggleVocal flips L↔R; setChannel sets directly).
   * Filler uses currentVocalChannel directly to play the original
   * vocals during random filler — without disturbing this preference.
   */
  private lastChannel: "L" | "R" | "both" | "auto-accompaniment" =
    "auto-accompaniment";
  /** vocal_channel of whatever's currently loaded in mpv (real or filler). */
  private currentVocalChannel: "L" | "R" = "L";
  /**
   * True while a remote stream (YouTube / Douyin) is loaded. Those are
   * regular stereo files, not KTV vocal-on-one-channel encodes, so the
   * "切原唱/伴奏" L/R split makes the audio half-disappear. Force "both"
   * via applyChannelDecision while this is set.
   */
  private currentIsOnline = false;
  private currentAudioLayout: AudioLayout = "unknown";
  private currentShowLyricsState = true;
  private currentLyricsOffsetState = 0;
  private currentVideoLeadState = 0;
  private currentAddedBy: string | null = null;
  private autoAccompaniment = false;
  private aiMode: "auto" | "realtime" = "realtime";
  private vocalReduceLevel: "gentle" | "deep" = "gentle";
  private sessionHistory: HistoryEntry[] = [];
  /**
   * User explicitly hit "停止" (or closed the mpv window). Stays true
   * until the user enqueues a new song or hits resume — while it's set,
   * maybeAutoPlay and maybeStartIdleFallback both short-circuit so the
   * TV genuinely goes back to the desktop instead of immediately
   * starting a filler. enqueue() clears it (the user picking a song is
   * an unambiguous "play again" signal).
   */
  private userStopped = false;
  /**
   * Race guard for skipCurrent. mpv.stop() emits a "stopped" event
   * asynchronously; by the time it arrives we may have already loaded the
   * next song via maybeAutoPlay(). Without this flag, the stale stop event
   * triggers onTrackEnded which removes the freshly-loaded song from the
   * queue and advances again — i.e. one song silently gets skipped.
   * Set during the manual transition; auto-cleared after 600ms.
   */
  private skipping = false;
  private skippingTimer: ReturnType<typeof setTimeout> | null = null;
  private aiManager: AiSeparationManager | null = null;

  setAiManager(manager: AiSeparationManager): void {
    this.aiManager = manager;
    manager.on("progress", (p: { songId: number; progress: number }) => {
      this.emit("ai.progress", { song_id: p.songId, progress: p.progress });
    });
    manager.on("ready", (r: { songId: number; aiInstPath: string }) => {
      this.emit("ai.ready", { song_id: r.songId, ai_inst_path: r.aiInstPath });
      if (this.currentSongId === r.songId) {
        this.broadcastPlayerState();
      }
      this.emit("queue.updated");
    });
    manager.on("status", (status: AiSeparationStatus) => {
      this.emit("ai.status", status);
    });
  }

  getAiStatus(): AiSeparationStatus | null {
    return this.aiManager?.getStatus() ?? null;
  }

  constructor(
    private db: Db,
    private downloads: DownloadManager,
    private mpv: MpvController,
    private libraryPath: string,
    private opts: {
      prefetchAhead: number;
      pollIntervalMs: number;
      baiduRoot: string;
      idleFiller?: boolean;
      /** Resolver for online:// cloud_paths → direct mpv-playable URL.
       *  Optional: when missing, online rows are skipped (logged + popped
       *  from the queue so playback doesn't stall). */
      resolveOnlineUrl?: (cloudPath: string) => Promise<string>;
      resolveLibraryUrl?: (cloudPath: string) => Promise<string>;
    },
  ) {
    super();

    this.mpv.on("track-ended", () => {
      // Manual skip drives the advance itself; the stale "stopped" event
      // that arrives after mpv processes our explicit stop must NOT trigger
      // a second advance.
      if (this.skipping) return;
      void this.onTrackEnded();
    });
    this.mpv.on("channel-changed", (info: { channel: "L" | "R" | "both" }) => {
      this.currentChannelState = info.channel;
      // Filler runs on its own forced "vocal" channel; don't let that
      // pollute the user's remembered preference.
      if (!this.fillerActive) this.lastChannel = info.channel;
      this.broadcastPlayerState();
    });
    this.mpv.on("paused", () => this.broadcastPlayerState());
    this.mpv.on("resumed", () => this.broadcastPlayerState());
    this.mpv.on("track-started", () => {
      this.currentPitchState = this.mpv.getPitch?.() ?? 0;
      this.currentVocalReduceState = this.mpv.getVocalReduce?.() ?? false;
      const lc = (
        this.mpv as {
          getLyricsControl?: () => { show_lyrics: boolean; lyrics_offset: number };
        }
      ).getLyricsControl?.();
      if (lc) {
        this.currentShowLyricsState = lc.show_lyrics;
        this.currentLyricsOffsetState = lc.lyrics_offset;
      }
      const vl = (this.mpv as { getVideoLead?: () => number }).getVideoLead?.();
      this.currentVideoLeadState = typeof vl === "number" ? vl : 0;
      this.broadcastPlayerState();
    });
    this.mpv.on("pitch-changed", (info: { pitch: number }) => {
      this.currentPitchState = info.pitch;
      this.broadcastPlayerState();
    });
    this.mpv.on("vocal-reduce-changed", (info: { vocal_reduce: boolean }) => {
      this.currentVocalReduceState = info.vocal_reduce;
      this.broadcastPlayerState();
    });
    this.mpv.on(
      "lyrics-changed",
      (info: { show_lyrics: boolean; lyrics_offset: number }) => {
        this.currentShowLyricsState = info.show_lyrics;
        this.currentLyricsOffsetState = info.lyrics_offset;
        this.broadcastPlayerState();
      },
    );
    this.mpv.on("video-lead-changed", (info: { video_lead: number }) => {
      this.currentVideoLeadState = info.video_lead;
      this.broadcastPlayerState();
    });
    this.mpv.on("audio-detected", () => {
      void this.applyChannelDecision().catch(() => {});
    });

    // Bridge DownloadManager events into the legacy `download.progress`
    // event so the existing /ws fan-out keeps working unchanged.
    this.downloads.on("task_started", (t: MgrTask) =>
      this.handleManagerEvent(t, "downloading"),
    );
    this.downloads.on("task_progress", (t: MgrTask) =>
      this.handleManagerEvent(t, "downloading"),
    );
    this.downloads.on("task_done", (t: MgrTask) => {
      this.handleManagerEvent(t, "done");
      void this.maybeAutoPlay().catch(() => {});
    });
    this.downloads.on("task_skipped", (t: MgrTask) => {
      this.handleManagerEvent(t, "done");
      void this.maybeAutoPlay().catch(() => {});
    });
    this.downloads.on("task_failed", (t: MgrTask) =>
      this.handleManagerEvent(t, "failed"),
    );
  }

  private handleManagerEvent(
    t: MgrTask,
    status: "pending" | "downloading" | "done" | "failed",
  ): void {
    const progress =
      status === "done"
        ? 1
        : t.bytesTotal && t.bytesTotal > 0
          ? Math.min(1, t.bytesWritten / t.bytesTotal)
          : 0;
    const legacy: DownloadTask = {
      id: 0, // synthetic — frontend keys on song_id
      song_id: t.id,
      openlist_task_id: null,
      status,
      progress,
      speed_bps: null,
      eta_seconds: null,
      started_at: t.startedAt,
      finished_at: t.finishedAt,
      error: t.error,
    };
    this.emit("download.progress", legacy);
  }

  start(): void {
    // No periodic polling needed — DownloadManager pushes events directly.
    this.running = true;
    void this.scheduleDownloads().catch(() => {});
    void this.maybeAutoPlay().catch(() => {});
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // --- Queue ops -----------------------------------------------------------

  enqueue(
    songId: number,
    addedBy: string | null,
    opts?: { top?: boolean },
  ): QueueItem {
    // User actively picking a song is an unambiguous "play again" intent.
    this.userStopped = false;
    const song = this.db
      .prepare("SELECT * FROM songs WHERE id = ?")
      .get(songId) as Song | undefined;
    if (!song) throw new Error(`song ${songId} not found`);

    const maxPos = (
      this.db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM queue").get() as {
        m: number;
      }
    ).m;
    const info = this.db
      .prepare(
        "INSERT INTO queue (song_id, position, added_by, added_at) VALUES (?, ?, ?, ?)",
      )
      .run(songId, maxPos + 1, addedBy, Date.now());

    const item = this.db
      .prepare("SELECT * FROM queue WHERE id = ?")
      .get(info.lastInsertRowid) as QueueItem;

    if (opts?.top) {
      this.moveToFront(item.id);
    } else {
      this.emit("queue.updated");
    }
    if (song.cached && song.local_path && this.aiManager && this.aiMode === "auto") {
      this.aiManager.enqueue(songId, { priority: true, front: Boolean(opts?.top) });
    }
    void this.scheduleDownloads().catch(() => {});
    // If filler was playing, stop it so the new real song can take over
    // immediately (if cached) or so we drop back to a black mpv window
    // (if not — the download will then resolve and play kicks in).
    if (this.fillerActive) {
      void (async () => {
        try {
          this.armSkipGuard();
          await this.mpv.stop();
          this.fillerActive = false;
          await this.maybeAutoPlay();
          await this.maybeStartIdleFallback();
        } catch {
          /* ignore */
        }
      })();
    } else {
      void this.maybeAutoPlay().catch(() => {});
    }
    return item;
  }

  removeQueueItem(queueId: number): void {
    const item = this.db
      .prepare("SELECT id, song_id, position FROM queue WHERE id = ?")
      .get(queueId) as { id: number; song_id: number; position: number } | undefined;
    const wasCurrent =
      !!item &&
      this.currentSongId !== null &&
      item.song_id === this.currentSongId &&
      item.position === 1;

    this.db.prepare("DELETE FROM queue WHERE id = ?").run(queueId);
    this.compactPositions();
    this.emit("queue.updated");

    if (wasCurrent) {
      this.playbackGeneration++;
      this.armSkipGuard();
      this.currentSongId = null;
      this.fillerActive = false;
      this.currentIsOnline = false;
      void this.mpv.stop();
      this.broadcastPlayerState();
    }

    // The head we just popped (or one in front of it) may have been the
    // reason maybeAutoPlay was a no-op last time. Re-kick the scheduler.
    // Also re-schedule downloads in case the new head is a Baidu row
    // that nobody asked to fetch yet.
    void this.scheduleDownloads().catch(() => {});
    void this.maybeAutoPlay().catch(() => {});
  }

  clearQueue(): void {
    this.db.prepare("DELETE FROM queue").run();
    this.emit("queue.updated");
    void this.stopPlayback();
  }

  /**
   * Move a queue item to "play next". If a song is currently playing
   * (position 1), the target lands at position 2, never displacing the
   * playing track. Otherwise it goes to position 1.
   */
  moveToFront(queueId: number): void {
    const item = this.db
      .prepare("SELECT * FROM queue WHERE id = ?")
      .get(queueId) as QueueItem | undefined;
    if (!item) return;

    const insertPos = this.currentSongId !== null ? 2 : 1;

    // Item already at the right spot — no-op.
    if (item.position === insertPos) {
      this.emit("queue.updated");
      return;
    }

    withTransaction(this.db, () => {
      // Shift other items in [insertPos, item.oldPos) up by 1, then place
      // the target at insertPos. We use a temp position to avoid uniqueness
      // conflicts during the shift even though we don't have a unique index.
      const oldPos = item.position;
      this.db
        .prepare("UPDATE queue SET position = -1 WHERE id = ?")
        .run(queueId);
      if (oldPos > insertPos) {
        this.db
          .prepare(
            "UPDATE queue SET position = position + 1 WHERE position >= ? AND position < ?",
          )
          .run(insertPos, oldPos);
      } else {
        // oldPos < insertPos shouldn't really happen for "promote", but
        // handle for symmetry: shift items down between (oldPos, insertPos].
        this.db
          .prepare(
            "UPDATE queue SET position = position - 1 WHERE position > ? AND position <= ?",
          )
          .run(oldPos, insertPos);
      }
      this.db
        .prepare("UPDATE queue SET position = ? WHERE id = ?")
        .run(insertPos, queueId);
    });
    this.compactPositions();
    this.emit("queue.updated");
    if (this.aiManager && this.aiMode === "auto") {
      this.aiManager.enqueue(item.song_id, { priority: true, front: true });
    }
    void this.scheduleDownloads().catch(() => {});
  }

  reorder(queueId: number, newPosition: number): void {
    const item = this.db
      .prepare("SELECT * FROM queue WHERE id = ?")
      .get(queueId) as QueueItem | undefined;
    if (!item) return;
    const old = item.position;
    if (old === newPosition) return;

    withTransaction(this.db, () => {
      if (newPosition < old) {
        this.db
          .prepare(
            "UPDATE queue SET position = position + 1 WHERE position >= ? AND position < ?",
          )
          .run(newPosition, old);
      } else {
        this.db
          .prepare(
            "UPDATE queue SET position = position - 1 WHERE position > ? AND position <= ?",
          )
          .run(old, newPosition);
      }
      this.db
        .prepare("UPDATE queue SET position = ? WHERE id = ?")
        .run(newPosition, queueId);
    });
    this.compactPositions();
    this.emit("queue.updated");
    if (newPosition <= 2 && this.aiManager && this.aiMode === "auto") {
      this.aiManager.enqueue(item.song_id, { priority: true, front: true });
    }
    void this.scheduleDownloads().catch(() => {});
  }

  shuffleQueue(): QueueViewRow[] {
    const rows = this.db
      .prepare(
        `SELECT q.id, q.position, q.song_id, q.added_by, s.cached
         FROM queue q
         JOIN songs s ON s.id = q.song_id
         ORDER BY q.position ASC`,
      )
      .all() as Array<{
      id: number;
      position: number;
      song_id: number;
      added_by: string | null;
      cached: number;
    }>;
    if (rows.length <= 1) return this.listQueue();

    const hasCurrentAtHead =
      this.currentSongId !== null &&
      rows[0].position === 1 &&
      rows[0].song_id === this.currentSongId;
    const head = hasCurrentAtHead ? [rows[0]] : [];
    const pool = hasCurrentAtHead ? rows.slice(1) : rows.slice();
    if (pool.length <= 1) return this.listQueue();

    type ShuffleRow = (typeof pool)[number];
    const singerKey = (r: ShuffleRow): string => {
      const name = r.added_by?.trim().toLowerCase();
      return name ? `u:${name}` : `anon:${r.id}`;
    };
    const shuffleInPlace = <T>(arr: T[]): T[] => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    };
    const buildFairSchedule = (): ShuffleRow[] => {
      type SingerBucket = {
        key: string;
        cached: ShuffleRow[];
        uncached: ShuffleRow[];
        served: number;
        lastPos: number;
        rand: number;
      };
      const map = new Map<string, SingerBucket>();
      for (const item of pool) {
        const key = singerKey(item);
        let b = map.get(key);
        if (!b) {
          b = {
            key,
            cached: [],
            uncached: [],
            served: 0,
            lastPos: -1,
            rand: Math.random(),
          };
          map.set(key, b);
        }
        if (item.cached === 1) b.cached.push(item);
        else b.uncached.push(item);
      }
      for (const b of map.values()) {
        shuffleInPlace(b.cached);
        shuffleInPlace(b.uncached);
      }

      let prevSinger = head.length > 0 ? singerKey(head[0]) : null;
      let runLen = head.length > 0 ? 1 : 0;
      if (prevSinger && map.has(prevSinger)) {
        const hb = map.get(prevSinger)!;
        hb.served = 1;
        hb.lastPos = 0;
      }

      const out: ShuffleRow[] = [];
      for (let step = 1; out.length < pool.length; step++) {
        const nonEmpty = [...map.values()].filter(
          (b) => b.cached.length + b.uncached.length > 0,
        );
        if (nonEmpty.length === 0) break;

        // Hard fairness cap: a singer can have at most 1 consecutive repeat
        // (runLen < 2) while cached, and never 3+ in a row if anyone else is waiting.
        const others = prevSinger
          ? nonEmpty.filter((b) => b.key !== prevSinger)
          : nonEmpty;
        const eligible =
          runLen >= 2 && others.length > 0 ? others : nonEmpty;

        const othersCached = eligible.filter(
          (b) => b.key !== prevSinger && b.cached.length > 0,
        );
        let candidates: SingerBucket[];
        if (othersCached.length > 0) {
          candidates = othersCached;
        } else {
          const prevBucket =
            prevSinger !== null
              ? eligible.find((b) => b.key === prevSinger && b.cached.length > 0)
              : undefined;
          if (prevBucket && runLen < 2) {
            // Only prevSinger still has cached songs: allow at most 1 extra consecutive cached track
            candidates = [prevBucket];
          } else {
            const nonPrev = prevSinger
              ? eligible.filter((b) => b.key !== prevSinger)
              : eligible;
            candidates = nonPrev.length > 0 ? nonPrev : eligible;
          }
        }

        // Re-roll tie-break jitter each step so repeated shuffles vary naturally
        for (const c of candidates) c.rand = Math.random();
        candidates.sort((a, b) => {
          if (a.served !== b.served) return a.served - b.served;
          if (a.lastPos !== b.lastPos) return a.lastPos - b.lastPos;
          const remA = a.cached.length + a.uncached.length;
          const remB = b.cached.length + b.uncached.length;
          if (remA !== remB) return remB - remA;
          return a.rand - b.rand;
        });

        const pick = candidates[0];
        const nextRow =
          pick.cached.length > 0 ? pick.cached.shift()! : pick.uncached.shift()!;
        out.push(nextRow);
        pick.served++;
        pick.lastPos = step;
        if (pick.key === prevSinger) {
          runLen++;
        } else {
          prevSinger = pick.key;
          runLen = 1;
        }
      }
      return out;
    };

    const originalIds = pool.map((r) => r.id);
    let arranged: ShuffleRow[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      arranged = buildFairSchedule();
      if (!arranged.every((r, idx) => r.id === originalIds[idx])) break;
    }

    // If deterministic constraints yielded the identical order (e.g. only 2 tracks total),
    // try swapping two items of the same singer+cached tier or two adjacent non-violating items.
    if (arranged.every((r, idx) => r.id === originalIds[idx]) && arranged.length >= 2) {
      let swapped = false;
      for (let i = 0; i < arranged.length && !swapped; i++) {
        for (let j = i + 1; j < arranged.length; j++) {
          if (
            singerKey(arranged[i]) === singerKey(arranged[j]) &&
            arranged[i].cached === arranged[j].cached
          ) {
            [arranged[i], arranged[j]] = [arranged[j], arranged[i]];
            swapped = true;
            break;
          }
        }
      }
      if (!swapped && arranged[0].cached === arranged[1].cached) {
        [arranged[0], arranged[1]] = [arranged[1], arranged[0]];
      }
    }

    const ordered = [...head, ...arranged];
    const update = this.db.prepare("UPDATE queue SET position = ? WHERE id = ?");
    withTransaction(this.db, () => {
      ordered.forEach((r, idx) => update.run(idx + 1, r.id));
    });
    this.emit("queue.updated");
    void this.scheduleDownloads().catch(() => {});
    return this.listQueue();
  }

  listQueue(): QueueViewRow[] {
    const rows = this.db
      .prepare(
        `SELECT q.id AS queue_id, q.position, q.song_id, q.added_by
         FROM queue q ORDER BY q.position ASC`,
      )
      .all() as Array<{
      queue_id: number;
      position: number;
      song_id: number;
      added_by: string | null;
    }>;

    const mgrTasks = new Map(
      this.downloads.getTasks().map((t) => [t.id, t]),
    );
    return rows.map((r) => {
      const song = this.db
        .prepare("SELECT * FROM songs WHERE id = ?")
        .get(r.song_id) as Song;
      const t = mgrTasks.get(r.song_id);
      const download: DownloadTask | null = t
        ? {
            id: 0,
            song_id: t.id,
            openlist_task_id: null,
            status:
              t.state === "downloading"
                ? "downloading"
                : t.state === "done" || t.state === "skipped"
                  ? "done"
                  : t.state === "failed"
                    ? "failed"
                    : "pending",
            progress:
              t.state === "done" || t.state === "skipped"
                ? 1
                : t.bytesTotal && t.bytesTotal > 0
                  ? Math.min(1, t.bytesWritten / t.bytesTotal)
                  : 0,
            speed_bps: null,
            eta_seconds: null,
            started_at: t.startedAt,
            finished_at: t.finishedAt,
            error: t.error,
          }
        : null;
      return {
        queue_id: r.queue_id,
        position: r.position,
        song,
        added_by: r.added_by ?? null,
        download,
        is_current:
          this.currentSongId === r.song_id && r.position === 1,
      };
    });
  }

  private compactPositions(): void {
    const rows = this.db
      .prepare("SELECT id FROM queue ORDER BY position ASC")
      .all() as Array<{ id: number }>;
    const update = this.db.prepare("UPDATE queue SET position = ? WHERE id = ?");
    withTransaction(this.db, () => {
      rows.forEach((r, i) => update.run(i + 1, r.id));
    });
  }

  // --- Download scheduler --------------------------------------------------

  private async scheduleDownloads(): Promise<void> {
    const top = this.db
      .prepare(
        `SELECT q.song_id FROM queue q
         ORDER BY q.position ASC LIMIT ?`,
      )
      .all(this.opts.prefetchAhead + 1) as Array<{ song_id: number }>;

    const songsToFetch: Song[] = [];
    for (const { song_id } of top) {
      const song = this.db
        .prepare("SELECT * FROM songs WHERE id = ?")
        .get(song_id) as Song | undefined;
      if (!song) continue;
      if (song.cached) continue;
      // Online rows stream straight from the source; DownloadManager has no
      // business pulling them.
      if (song.cloud_path.startsWith("online://")) continue;
      if (song.cloud_path.startsWith("openlist://")) continue;
      songsToFetch.push(song);
    }
    if (songsToFetch.length === 0) return;
    this.downloads.enqueue(
      songsToFetch.map((s) => ({
        id: s.id,
        title: s.title,
        artist: s.artist,
        cloud_path: s.cloud_path,
        size_bytes: s.size_bytes,
      })),
    );
    this.downloads.start();
  }

  // --- Playback ------------------------------------------------------------

  /**
   * Picked once per loaded file (driven by mpv's audio-detected event).
   *   Filler: always vocal — random idle playback should let the room
   *           hear the original singer, not a karaoke instrumental.
   *   Real song, lastChannel = "auto-accompaniment": KTV default —
   *           opposite side from the song's vocal_channel so the
   *           customer can sing along.
   *   Real song, lastChannel = "L"|"R"|"both": honor the user's last
   *           explicit pick from the previous song.
   */
  private async applyChannelDecision(): Promise<void> {
    if (this.fillerActive) {
      await this.mpv.setChannel(this.currentVocalChannel);
      return;
    }
    if (this.currentIsOnline) {
      if (this.autoAccompaniment) {
        if (this.currentAudioLayout === "dual-L" || this.currentAudioLayout === "dual-R") {
          const accCh: "L" | "R" = this.currentAudioLayout === "dual-R" ? "L" : "R";
          await this.mpv.setVocalReduce?.(false);
          await this.mpv.setChannel(accCh);
        } else {
          await this.mpv.setChannel("both");
          await this.mpv.setVocalReduce?.(true);
        }
        return;
      }
      // Remote streams default to normal stereo mix.
      await this.mpv.setChannel("both");
      return;
    }
    let ch: "L" | "R" | "both";
    if (this.lastChannel === "auto-accompaniment") {
      ch = this.currentVocalChannel === "L" ? "R" : "L";
    } else {
      ch = this.lastChannel;
    }
    await this.mpv.setChannel(ch);
  }

  private async maybeAutoPlay(): Promise<void> {
    if (this.loadingInFlight) { this.playbackRequested = true; return; }
    this.loadingInFlight = true;
    try {
      await this.loadQueueHead();
    } finally {
      this.loadingInFlight = false;
      if (this.playbackRequested) {
        this.playbackRequested = false;
        setImmediate(() => void this.maybeAutoPlay().catch(() => {}));
      }
    }
  }

  private async loadQueueHead(): Promise<void> {
    if (this.userStopped) return;
    // If a real queue song is playing, do nothing. Filler is OK to
    // displace if the queue head is now playable.
    if (this.currentSongId !== null) return;

    const head = this.db
      .prepare(
        `SELECT q.id, q.song_id, q.added_by FROM queue q ORDER BY q.position ASC LIMIT 1`,
      )
      .get() as { id: number; song_id: number; added_by: string | null } | undefined;
    if (!head) return;

    const song = this.db
      .prepare("SELECT * FROM songs WHERE id = ?")
      .get(head.song_id) as Song;
    const isOnline = song.cloud_path.startsWith("online://");
    const isLibrary = song.cloud_path.startsWith("openlist://");
    const generation = this.playbackGeneration;
    const stillHead = () => !this.userStopped && generation === this.playbackGeneration &&
      (this.db.prepare("SELECT id FROM queue ORDER BY position LIMIT 1").get() as { id: number } | undefined)?.id === head.id;

    let playablePath: string | null = null;
    if (song.cached && song.local_path && existsSync(song.local_path)) {
      playablePath = song.local_path;
    } else if (isOnline || isLibrary) {
      const resolver = isOnline ? this.opts.resolveOnlineUrl : this.opts.resolveLibraryUrl;
      if (!resolver) {
        console.warn(
          `[orchestrator] online song queued but no resolver wired: ${song.cloud_path}`,
        );
        return;
      }
      try {
        playablePath = await resolver(song.cloud_path);
      } catch (err) {
        const refreshed = this.db
          .prepare("SELECT cached, local_path FROM songs WHERE id = ?")
          .get(song.id) as { cached: 0 | 1; local_path: string | null } | undefined;
        if (refreshed?.cached && refreshed.local_path && existsSync(refreshed.local_path)) {
          playablePath = refreshed.local_path;
        } else {
          console.error(
            `[orchestrator] failed to resolve online URL for song ${song.id}:`,
            err,
          );
          // Pop it from the queue so the next song can advance — leaving
          // an unresolvable head in place would stall everything.
          if (stillHead()) {
            this.emit("player.error", { song_id: song.id, message: `无法连接《${song.title}》的来源，已跳过。请检查网络或联系主持人。` });
            this.removeQueueItem(head.id);
          }
          // Let the rest of the queue try.
          setImmediate(() => void this.maybeAutoPlay().catch(() => {}));
          return;
        }
      }
      if (!stillHead()) {
        setImmediate(() => void this.maybeAutoPlay().catch(() => {}));
        return;
      }
    } else {
      if (!song.cached || !song.local_path) return;
      if (!existsSync(song.local_path)) {
        console.warn(
          `[orchestrator] local_path missing on disk: ${song.local_path} — marking cache=0`,
        );
        this.db
          .prepare("UPDATE songs SET cached=0, local_path=NULL WHERE id = ?")
          .run(song.id);
        return;
      }
      playablePath = song.local_path;
    }

    this.currentSongId = song.id;
    this.currentVocalChannel = song.vocal_channel;
    this.currentIsOnline = isOnline;
    this.currentAddedBy = head.added_by ?? null;
    this.currentAudioLayout = song.audio_layout ?? "unknown";
    if (isOnline && song.cached && song.local_path && this.currentAudioLayout === "unknown") {
      const songId = song.id;
      const localFile = song.local_path;
      void probeAudioLayout(localFile).then((probed) => {
        if (!probed) return;
        try {
          if (probed.vocalChannel) {
            this.db
              .prepare("UPDATE songs SET audio_layout = ?, vocal_channel = ? WHERE id = ?")
              .run(probed.layout, probed.vocalChannel, songId);
          } else {
            this.db
              .prepare("UPDATE songs SET audio_layout = ? WHERE id = ?")
              .run(probed.layout, songId);
          }
          if (this.currentSongId === songId) {
            this.currentAudioLayout = probed.layout;
            if (probed.vocalChannel) this.currentVocalChannel = probed.vocalChannel;
            if (this.autoAccompaniment && (probed.layout === "dual-L" || probed.layout === "dual-R")) {
              void this.applyChannelDecision().catch(() => {});
            }
            this.broadcastPlayerState();
          }
        } catch {
          /* ignore */
        }
      });
    }
    // Promoting from filler → real song; clear the flag so onTrackEnded
    // treats the next end-of-file as a real-song completion.
    this.fillerActive = false;
    this.db
      .prepare(
        "UPDATE songs SET last_played_at = ?, play_count = play_count + 1 WHERE id = ?",
      )
      .run(Date.now(), song.id);
    try {
      (this.mpv as { setCurrentSongId?: (id: number | null) => void }).setCurrentSongId?.(song.id);
      await this.mpv.loadFile(playablePath, song.vocal_channel);
    } catch (err) {
      console.error("[orchestrator] mpv.loadFile failed", err);
      this.emit("player.error", { song_id: song.id, message: `《${song.title}》播放失败，请检查播放器或重新点歌。` });
      this.currentSongId = null;
      return;
    }
    if (!stillHead()) {
      this.currentSongId = null;
      if (this.userStopped) await this.mpv.stop();
      else this.playbackRequested = true;
      return;
    }
    // Remember the artist so idle filler can continue with this singer.
    this.lastArtist = song.artist || null;
    this.lastLoadedId = song.id;
    if (song.cached && song.local_path && this.aiManager && this.aiMode === "auto") {
      this.aiManager.enqueue(song.id, { priority: true, front: true });
    }
    this.broadcastPlayerState();
  }

  /**
   * "Stop everything" — what the user means by 停止. Closes the file in
   * mpv (--idle=yes + no --force-window means the window goes away on
   * Windows, the desktop is visible again) and flips userStopped so the
   * automatic filler doesn't immediately start another song. The user's
   * next enqueue clears the flag.
   */
  async stopPlayback(): Promise<void> {
    this.playbackGeneration++;
    this.userStopped = true;
    this.armSkipGuard();
    try {
      await this.mpv.stop();
    } catch {
      /* ignore */
    }
    this.currentSongId = null;
    this.fillerActive = false;
    this.currentIsOnline = false;
    this.broadcastPlayerState();
  }

  /**
   * Inverse of stopPlayback — user hit 继续 while there's still
   * something in the queue (or filler is wanted). enqueue() handles the
   * typical case (queue something → it plays); this is for the rare
   * "queue isn't empty but we explicitly want to come back" path.
   */
  async resumePlayback(): Promise<void> {
    this.userStopped = false;
    await this.maybeAutoPlay();
    await this.maybeStartIdleFallback();
  }

  /**
   * Arm the suppression flag so any "stopped" event triggered by an
   * imminent stop()/load() arrives while we're still ignoring them.
   * 600 ms is conservative; mpv usually delivers within ~50 ms.
   */
  private armSkipGuard(): void {
    if (this.skippingTimer) clearTimeout(this.skippingTimer);
    this.skipping = true;
    this.skippingTimer = setTimeout(() => {
      this.skipping = false;
      this.skippingTimer = null;
    }, 600);
  }

  async skipCurrent(): Promise<void> {
    this.playbackGeneration++;
    this.armSkipGuard();
    // Only pop the queue head if a REAL queue song was playing. Filler
    // is ephemeral and isn't represented in the queue.
    const skippedSongId = this.currentSongId;
    if (this.currentSongId !== null || this.loadingInFlight) {
      const head = this.db
        .prepare("SELECT id FROM queue ORDER BY position ASC LIMIT 1")
        .get() as { id: number } | undefined;
      if (head) {
        this.db.prepare("DELETE FROM queue WHERE id = ?").run(head.id);
        this.compactPositions();
        this.emit("queue.updated");
      }
    }
    if (skippedSongId !== null && this.aiManager) {
      this.aiManager.cancelIfNotQueued(skippedSongId);
    }
    this.currentSongId = null;
    this.fillerActive = false;
    this.currentIsOnline = false;
    const hasNext = Boolean(
      this.db.prepare("SELECT id FROM queue LIMIT 1").get(),
    );
    if (!hasNext && !this.opts.idleFiller) {
      try {
        await this.mpv.stop();
      } catch {
        /* ignore */
      }
      this.broadcastPlayerState();
      return;
    }
    try {
      await this.mpv.pause();
    } catch {
      /* ignore */
    }
    this.broadcastPlayerState();
    await this.maybeAutoPlay();
    void this.maybeStartIdleFallback().catch(() => {});
  }

  async replay(): Promise<void> {
    await this.mpv.replay();
  }

  async toggleVocal(): Promise<void> {
    if (!this.currentSongId) return;
    const song = this.getCurrentSong();
    const layout = song?.audio_layout ?? this.currentAudioLayout;
    if (layout === "dual-L" || layout === "dual-R") {
      this.currentAudioLayout = layout;
    }
    if (this.currentIsOnline && (layout === "dual-L" || layout === "dual-R")) {
      const accCh: "L" | "R" = layout === "dual-R" ? "L" : "R";
      if (this.currentVocalReduceState && this.mpv.setVocalReduce) {
        await this.mpv.setVocalReduce(false);
      }
      const nextCh: "L" | "R" | "both" =
        this.currentChannelState === accCh ? "both" : accCh;
      await this.mpv.setChannel(nextCh);
      return;
    }
    if (this.currentIsOnline && this.mpv.setVocalReduce) {
      await this.mpv.setVocalReduce(!this.currentVocalReduceState);
      return;
    }
    await this.mpv.toggleVocal();
  }

  async setPitch(semitones: number): Promise<number> {
    if (!this.mpv.setPitch) return 0;
    return this.mpv.setPitch(semitones);
  }

  async setVocalReduce(on: boolean): Promise<boolean> {
    if (!this.mpv.setVocalReduce) return false;
    return this.mpv.setVocalReduce(on);
  }

  getPitchState(): number {
    return this.currentPitchState;
  }

  getVocalReduceState(): boolean {
    return this.currentVocalReduceState;
  }

  isCurrentOnline(): boolean {
    return this.currentIsOnline;
  }

  getAudioLayoutState(): AudioLayout {
    return this.currentAudioLayout;
  }

  async setLyricsControl(opts: {
    show_lyrics?: boolean;
    lyrics_offset?: number;
    offset_delta?: number;
    query?: string;
    candidate_index?: number;
    custom_text?: string;
    clear_custom?: boolean;
    plain_step?: number;
  }): Promise<{ show_lyrics: boolean; lyrics_offset: number }> {
    const ctrl = this.mpv as unknown as {
      setLyricsControl?: (o: typeof opts) => Promise<{ show_lyrics: boolean; lyrics_offset: number }>;
    };
    if (typeof ctrl.setLyricsControl === "function") {
      return ctrl.setLyricsControl(opts);
    }
    if (typeof opts.show_lyrics === "boolean") this.currentShowLyricsState = opts.show_lyrics;
    if (typeof opts.lyrics_offset === "number") this.currentLyricsOffsetState = opts.lyrics_offset;
    this.broadcastPlayerState();
    return {
      show_lyrics: this.currentShowLyricsState,
      lyrics_offset: this.currentLyricsOffsetState,
    };
  }

  getLyricsControlState(): { show_lyrics: boolean; lyrics_offset: number } {
    return {
      show_lyrics: this.currentShowLyricsState,
      lyrics_offset: this.currentLyricsOffsetState,
    };
  }

  async setVideoLead(opts: {
    video_lead?: number;
    delta?: number;
  }): Promise<number> {
    const ctrl = this.mpv as unknown as {
      setVideoLead?: (o: typeof opts) => Promise<number>;
    };
    if (typeof ctrl.setVideoLead === "function") {
      return ctrl.setVideoLead(opts);
    }
    if (typeof opts.video_lead === "number" && Number.isFinite(opts.video_lead)) {
      this.currentVideoLeadState = Math.max(0, Math.min(4, Math.round(opts.video_lead * 10) / 10));
    } else if (typeof opts.delta === "number" && Number.isFinite(opts.delta)) {
      this.currentVideoLeadState = Math.max(
        0,
        Math.min(4, Math.round((this.currentVideoLeadState + opts.delta) * 10) / 10),
      );
    }
    this.broadcastPlayerState();
    return this.currentVideoLeadState;
  }

  getVideoLeadState(): number {
    return this.currentVideoLeadState;
  }

  getCurrentAddedBy(): string | null {
    return this.currentAddedBy;
  }

  getAutoAccompanimentState(): boolean {
    return this.autoAccompaniment;
  }

  getAiModeState(): "auto" | "realtime" {
    return this.aiMode;
  }

  setAiMode(mode: "auto" | "realtime"): "auto" | "realtime" {
    this.aiMode = mode === "realtime" ? "realtime" : "auto";
    this.broadcastPlayerState();
    return this.aiMode;
  }

  getVocalReduceLevelState(): "gentle" | "deep" {
    return this.vocalReduceLevel;
  }

  setVocalReduceLevel(level: "gentle" | "deep"): "gentle" | "deep" {
    this.vocalReduceLevel = level === "deep" ? "deep" : "gentle";
    this.broadcastPlayerState();
    return this.vocalReduceLevel;
  }

  async setAutoAccompaniment(on: boolean): Promise<boolean> {
    this.autoAccompaniment = on;
    if (this.currentSongId !== null) {
      await this.applyChannelDecision().catch(() => {});
    }
    this.broadcastPlayerState();
    return this.autoAccompaniment;
  }

  getIdleFillerState(): boolean {
    return Boolean(this.opts.idleFiller);
  }

  async setIdleFiller(on: boolean): Promise<boolean> {
    this.opts.idleFiller = on;
    if (on) {
      this.userStopped = false;
      void this.maybeStartIdleFallback().catch(() => {});
    } else if (this.fillerActive) {
      this.fillerActive = false;
      await this.mpv.stop().catch(() => {});
    }
    this.broadcastPlayerState();
    return Boolean(this.opts.idleFiller);
  }

  getSessionHistory(): HistoryEntry[] {
    return this.sessionHistory;
  }

  /**
   * Reload the currently-playing song from the start. Useful when mpv's
   * window was closed manually (X) or AirPlay/mirror dropped — calling this
   * makes mpv re-open the file and the host re-pushes it to the TV.
   */
  async reopenCurrent(): Promise<boolean> {
    if (!this.currentSongId) return false;
    const song = this.db
      .prepare("SELECT * FROM songs WHERE id = ?")
      .get(this.currentSongId) as Song | undefined;
    if (!song) return false;
    try {
      const resolver = song.cloud_path.startsWith("openlist://") ? this.opts.resolveLibraryUrl
        : song.cloud_path.startsWith("online://") ? this.opts.resolveOnlineUrl : undefined;
      const path = resolver ? await resolver(song.cloud_path) : song.local_path;
      if (!path || (!resolver && !existsSync(path))) return false;
      if (this.currentSongId !== song.id || this.userStopped) return false;
      (this.mpv as { setCurrentSongId?: (id: number | null) => void }).setCurrentSongId?.(song.id);
      await this.mpv.loadFile(path, song.vocal_channel);
      return true;
    } catch (err) {
      console.error("[orchestrator] reopen failed", err);
      return false;
    }
  }

  async swapVocalChannel(): Promise<void> {
    if (!this.currentSongId) return;
    const song = this.db
      .prepare("SELECT * FROM songs WHERE id = ?")
      .get(this.currentSongId) as Song;
    const swapped: "L" | "R" = song.vocal_channel === "L" ? "R" : "L";
    this.db
      .prepare("UPDATE songs SET vocal_channel = ? WHERE id = ?")
      .run(swapped, song.id);
    // also re-apply filter for the current playback
    await this.mpv.setChannel(song.vocal_channel === "L" ? "L" : "R");
  }

  getCurrentSong(): Song | null {
    if (!this.currentSongId) return null;
    return (
      (this.db
        .prepare("SELECT * FROM songs WHERE id = ?")
        .get(this.currentSongId) as Song | undefined) ?? null
    );
  }

  getChannelState(): "L" | "R" | "both" {
    return this.currentChannelState;
  }

  private broadcastPlayerState(): void {
    const curSong = this.getCurrentSong();
    this.emit("player.state", {
      current_song: curSong,
      playing: this.currentSongId !== null,
      paused: this.mpv.isPaused(),
      vocal_channel: this.currentChannelState,
      pitch: this.currentPitchState,
      vocal_reduce: this.currentVocalReduceState,
      is_online: this.currentIsOnline,
      audio_layout: this.currentAudioLayout,
      show_lyrics: this.currentShowLyricsState,
      lyrics_offset: this.currentLyricsOffsetState,
      video_lead: this.currentVideoLeadState,
      added_by: this.currentAddedBy,
      auto_accompaniment: this.autoAccompaniment,
      idle_filler: Boolean(this.opts.idleFiller),
      ai_mode: this.aiMode,
      vocal_reduce_level: this.vocalReduceLevel,
      has_ai_inst: Boolean(curSong?.ai_inst_path),
      ai_status: this.aiManager?.getStatus() ?? null,
    });
  }

  private async onTrackEnded(): Promise<void> {
    // Either a real queue song or a filler ended. If neither was playing,
    // ignore (stale event).
    if (this.currentSongId === null && !this.fillerActive) return;
    this.armSkipGuard();

    if (this.currentSongId !== null) {
      const finishedSong = this.getCurrentSong();
      const finishedSinger = this.currentAddedBy;
      // Real-song completion: pop the head from the queue.
      const head = this.db
        .prepare("SELECT id FROM queue ORDER BY position ASC LIMIT 1")
        .get() as { id: number } | undefined;
      if (head) this.removeQueueItem(head.id);
      if (finishedSong) {
        const score = 92 + Math.floor(Math.random() * 8); // 92..99 celebratory party score
        const rank: "SSS" | "SS" | "S" = score >= 97 ? "SSS" : score >= 94 ? "SS" : "S";
        const comments =
          rank === "SSS"
            ? ["天籁之音，全场沸腾！", "直接封神，麦霸本霸！", "高音稳如唱片！"]
            : rank === "SS"
              ? ["情感饱满，超强唱功！", "发挥极稳，全场鼓掌！", "好听到想点第二遍！"]
              : ["节奏稳健，气氛满分！", "深情演绎，再来一首！"];
        const comment = comments[Math.floor(Math.random() * comments.length)];
        this.sessionHistory = [
          {
            song: finishedSong,
            added_by: finishedSinger,
            played_at: Date.now(),
            score,
            rank,
          },
          ...this.sessionHistory.filter((h) => h.song.id !== finishedSong.id),
        ].slice(0, 50);
        this.emit("player.score", {
          song_id: finishedSong.id,
          title: finishedSong.title,
          singer: finishedSinger,
          score,
          rank,
          comment,
          ts: Date.now(),
        });
      }
    }
    this.currentAddedBy = null;
    // For filler: don't touch the queue, just clear the state.
    this.currentSongId = null;
    this.fillerActive = false;
    this.broadcastPlayerState();

    // Always re-schedule downloads after head may have changed — the new
    // top might be a Baidu placeholder that nobody asked to download yet,
    // and without this kick the queue silently stalls.
    void this.scheduleDownloads().catch(() => {});
    void this.maybeAutoPlay().catch(() => {});
    const hasNext = Boolean(
      this.db.prepare("SELECT id FROM queue LIMIT 1").get(),
    );
    if (!hasNext && !this.opts.idleFiller) {
      void this.mpv.stop();
    }
    // Filler-cover: if the new head isn't immediately playable (or queue
    // is empty), start a random cached song so the TV doesn't go black.
    void this.maybeStartIdleFallback().catch(() => {});
  }

  /**
   * When the queue's head can't play yet (uncached, still downloading) or
   * the queue is empty, pick a random already-cached song and play it as
   * filler. The TV doesn't go to the desktop and the room doesn't go
   * silent. The filler is NOT a queue item — when it ends, onTrackEnded
   * sees fillerActive and skips queue mutation; if a real song became
   * playable in the meantime, maybeAutoPlay promotes it.
   */
  private async maybeStartIdleFallback(): Promise<void> {
    if (!this.opts.idleFiller) return;
    if (this.loadingInFlight) return;
    if (this.userStopped) return;
    if (this.currentSongId !== null || this.fillerActive) return;
    // If the queue head IS playable now, the regular advance path will
    // handle it via task_done / maybeAutoPlay — don't override.
    const head = this.db
      .prepare(
        `SELECT s.id, s.cached, s.local_path FROM queue q
         JOIN songs s ON s.id = q.song_id
         ORDER BY q.position ASC LIMIT 1`,
      )
      .get() as
      | { id: number; cached: number; local_path: string | null }
      | undefined;
    if (head && head.cached === 1 && head.local_path) return;

    type Cand = { id: number; artist: string; local_path: string; vocal_channel: "L" | "R" };
    const excludeId = this.lastLoadedId ?? -1;
    // Pick a playable filler: prefer OTHER songs by the last artist (same-singer
    // radio), then fall back to any random cached song. Pull a handful per
    // query so a missing file on disk doesn't abort filler entirely.
    const pick = (sql: string, ...args: Array<string | number>): Cand | null => {
      const rows = this.db.prepare(sql).all(...args) as unknown as Cand[];
      for (const r of rows) if (r.local_path && existsSync(r.local_path)) return r;
      return null;
    };
    let filler: Cand | null = null;
    if (this.lastArtist) {
      filler = pick(
        `SELECT id, artist, local_path, vocal_channel FROM songs
         WHERE cached = 1 AND local_path IS NOT NULL AND artist = ? AND id != ?
         ORDER BY RANDOM() LIMIT 8`,
        this.lastArtist,
        excludeId,
      );
    }
    if (!filler) {
      // artist has no other cached songs (or none playable) → random any
      filler = pick(
        `SELECT id, artist, local_path, vocal_channel FROM songs
         WHERE cached = 1 AND local_path IS NOT NULL AND id != ?
         ORDER BY RANDOM() LIMIT 8`,
        excludeId,
      );
    }
    if (!filler) return;
    try {
      this.fillerActive = true;
      this.currentVocalChannel = filler.vocal_channel;
      // Follow whatever actually played so the same-singer chain continues
      // (and drifts to a new artist if we fell back to random).
      this.lastArtist = filler.artist || null;
      this.lastLoadedId = filler.id;
      (this.mpv as { setCurrentSongId?: (id: number | null) => void }).setCurrentSongId?.(filler.id);
      await this.mpv.loadFile(filler.local_path, filler.vocal_channel);
      this.broadcastPlayerState();
    } catch (err) {
      this.fillerActive = false;
      console.warn("[orchestrator] idle filler load failed:", err);
    }
  }
}

