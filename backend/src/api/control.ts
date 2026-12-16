import type { FastifyInstance } from "fastify";
import type { MpvController } from "../mpv-controller.ts";
import type { Orchestrator } from "../queue-orchestrator.ts";
import type { WebPlayerController } from "../web-player-controller.ts";
import type { Db, Song } from "../db.ts";
import { fetchSyncedLyrics, parseLrc, type LyricCandidate } from "../lyrics.ts";
import type { AiSeparationManager } from "../ai-manager.ts";

export interface SharedLyricsCandidateSummary {
  title: string;
  artist: string;
  source: string;
  duration: number | null;
  synced_count: number;
  has_plain: boolean;
}

export interface SharedLyricsState {
  song_id: number | null;
  candidate_index: number;
  matched_title: string | null;
  matched_artist: string | null;
  matched_source: string | null;
  custom_active: boolean;
  custom_line_count: number;
  custom_text: string | null;
  candidates: SharedLyricsCandidateSummary[];
}

export async function registerControlRoutes(
  fastify: FastifyInstance,
  orchestrator: Orchestrator,
  mpv: MpvController | WebPlayerController,
  db?: Db,
  playbackMode: "web" | "mpv" = "mpv",
  aiManager?: AiSeparationManager,
): Promise<void> {
  let sharedLyrics: SharedLyricsState = {
    song_id: null,
    candidate_index: 0,
    matched_title: null,
    matched_artist: null,
    matched_source: null,
    custom_active: false,
    custom_line_count: 0,
    custom_text: null,
    candidates: [],
  };

  const toSummary = (c: LyricCandidate): SharedLyricsCandidateSummary => ({
    title: c.title,
    artist: c.artist,
    source: c.source,
    duration: c.duration,
    synced_count: c.synced.length,
    has_plain: Boolean(c.plain && c.plain.trim()),
  });

  const emitLyricsState = () => {
    orchestrator.emit("lyrics.state", sharedLyrics);
  };
  fastify.post("/api/control/skip", async () => {
    await orchestrator.skipCurrent();
    return { ok: true };
  });

  fastify.post("/api/control/replay", async () => {
    await orchestrator.replay();
    return { ok: true };
  });

  fastify.post("/api/control/reopen", async () => {
    const ok = await orchestrator.reopenCurrent();
    return { ok };
  });

  fastify.post("/api/control/toggle-vocal", async () => {
    await orchestrator.toggleVocal();
    return {
      ok: true,
      channel: orchestrator.getChannelState(),
      vocal_reduce: orchestrator.getVocalReduceState?.() ?? false,
      audio_layout: orchestrator.getAudioLayoutState?.() ?? "unknown",
    };
  });

  fastify.post<{ Body: { pitch?: number; delta?: number } }>(
    "/api/control/pitch",
    async (req, rep) => {
      const cur = orchestrator.getPitchState?.() ?? 0;
      const body = req.body ?? {};
      const target =
        typeof body.pitch === "number"
          ? body.pitch
          : typeof body.delta === "number"
            ? cur + body.delta
            : Number.NaN;
      if (!Number.isFinite(target)) {
        return rep.code(400).send({ error: "pitch or delta number required" });
      }
      const next = await orchestrator.setPitch(target);
      return { ok: true, pitch: next };
    },
  );

  fastify.post<{ Body: { on?: boolean } }>(
    "/api/control/vocal-reduce",
    async (req) => {
      const cur = orchestrator.getVocalReduceState?.() ?? false;
      const next = typeof req.body?.on === "boolean" ? req.body.on : !cur;
      const actual = await orchestrator.setVocalReduce(next);
      return { ok: true, vocal_reduce: actual };
    },
  );

  fastify.post("/api/control/swap-vocal-channel", async () => {
    await orchestrator.swapVocalChannel();
    return { ok: true };
  });

  fastify.post<{ Body: { channel: "L" | "R" | "both" } }>(
    "/api/control/channel",
    async (req, rep) => {
      const { channel } = req.body ?? { channel: "both" };
      if (!["L", "R", "both"].includes(channel)) {
        return rep.code(400).send({ error: "channel must be L|R|both" });
      }
      await mpv.setChannel(channel);
      return { ok: true };
    },
  );

  fastify.post<{ Body: { paused: boolean } }>(
    "/api/control/pause",
    async (req) => {
      if (req.body?.paused) {
        await mpv.pause();
      } else {
        await mpv.resume();
      }
      return { ok: true };
    },
  );

  fastify.post<{ Body: { volume: number } }>(
    "/api/control/volume",
    async (req, rep) => {
      const vol = Number(req.body?.volume);
      if (!Number.isFinite(vol)) {
        return rep.code(400).send({ error: "volume number required" });
      }
      await mpv.setVolume(vol);
      return { ok: true, volume: vol };
    },
  );

  fastify.post<{
    Body:
      | { off: true }
      | { low: number; mid: number; high: number; off?: false };
  }>("/api/control/eq", async (req) => {
    const body = req.body;
    if (body && "off" in body && body.off) {
      await mpv.setEq(null);
      return { ok: true, off: true };
    }
    const low = Number(body && "low" in body ? body.low : 0);
    const mid = Number(body && "mid" in body ? body.mid : 0);
    const high = Number(body && "high" in body ? body.high : 0);
    await mpv.setEq({ low, mid, high });
    return { ok: true, low, mid, high };
  });

  fastify.post("/api/control/stop", async () => {
    await orchestrator.stopPlayback();
    return { ok: true };
  });

  fastify.post("/api/control/resume", async () => {
    await orchestrator.resumePlayback();
    return { ok: true };
  });

  fastify.post<{ Body: { on?: boolean } }>(
    "/api/control/fullscreen",
    async (req) => {
      const cur = await mpv.isFullscreen();
      const next = typeof req.body?.on === "boolean" ? req.body.on : !cur;
      await mpv.setFullscreen(next);
      return { ok: true, fullscreen: next };
    },
  );

  fastify.get("/api/player", async (req) => {
    const state = await mpv.getState();
    const curSong = orchestrator.getCurrentSong();
    return {
      ...state,
      ...(req.roomRole === "guest" ? { current_file: undefined } : {}),
      current_song: curSong,
      added_by: orchestrator.getCurrentAddedBy?.() ?? null,
      is_online: orchestrator.isCurrentOnline?.() ?? false,
      audio_layout: orchestrator.getAudioLayoutState?.() ?? "unknown",
      auto_accompaniment: orchestrator.getAutoAccompanimentState?.() ?? false,
      idle_filler: orchestrator.getIdleFillerState?.() ?? false,
      ai_mode: orchestrator.getAiModeState?.() ?? "auto",
      vocal_reduce_level: orchestrator.getVocalReduceLevelState?.() ?? "gentle",
      has_ai_inst: Boolean(curSong?.ai_inst_path),
      ai_status: aiManager?.getStatus() ?? orchestrator.getAiStatus?.() ?? null,
      playback_mode: playbackMode,
    };
  });

  fastify.post<{
    Body: {
      song_id?: number | null;
      position?: number;
      duration?: number;
      paused?: boolean;
    };
  }>("/api/web-player/progress", async (req) => {
    const wp = mpv as unknown as Partial<WebPlayerController>;
    if (typeof wp.reportProgress === "function") {
      wp.reportProgress({
        song_id: req.body?.song_id ?? null,
        position: Number(req.body?.position ?? 0),
        duration: Number(req.body?.duration ?? 0),
        paused: Boolean(req.body?.paused),
      });
    }
    return { ok: true };
  });

  fastify.post<{ Body: { song_id?: number | null } }>(
    "/api/web-player/ended",
    async (req) => {
      const wp = mpv as unknown as Partial<WebPlayerController>;
      if (typeof wp.reportEnded === "function") {
        wp.reportEnded(req.body?.song_id ?? null);
      }
      return { ok: true };
    },
  );

  fastify.post<{ Body: { position: number } }>(
    "/api/control/seek",
    async (req, rep) => {
      const pos = Number(req.body?.position);
      if (!Number.isFinite(pos) || pos < 0) {
        return rep.code(400).send({ error: "position >= 0 required" });
      }
      await mpv.seekTo?.(pos);
      return { ok: true, position: pos };
    },
  );

  fastify.post<{
    Body: {
      video_lead?: number;
      delta?: number;
    };
  }>("/api/control/video-lead", async (req) => {
    const video_lead = await orchestrator.setVideoLead(req.body ?? {});
    return { ok: true, video_lead };
  });

  fastify.post<{
    Body: {
      show_lyrics?: boolean;
      lyrics_offset?: number;
      offset_delta?: number;
      query?: string;
      candidate_index?: number;
      custom_text?: string;
      clear_custom?: boolean;
      plain_step?: number;
    };
  }>("/api/control/lyrics", async (req) => {
    const body = req.body ?? {};
    const trimmedCustom =
      typeof body.custom_text === "string"
        ? body.custom_text.replace(/\r\n/g, "\n").slice(0, 20000).trim()
        : undefined;
    const payload = {
      ...body,
      ...(trimmedCustom !== undefined ? { custom_text: trimmedCustom } : {}),
    };
    const res = await orchestrator.setLyricsControl(payload);

    const curSongId = orchestrator.getCurrentSong?.()?.id ?? null;
    if (sharedLyrics.song_id !== curSongId) {
      sharedLyrics = {
        song_id: curSongId,
        candidate_index: 0,
        matched_title: null,
        matched_artist: null,
        matched_source: null,
        custom_active: false,
        custom_line_count: 0,
        custom_text: null,
        candidates: [],
      };
    }

    if (trimmedCustom !== undefined && trimmedCustom.length > 0) {
      const lrcCount = parseLrc(trimmedCustom).length;
      const lineCount =
        lrcCount > 0
          ? lrcCount
          : trimmedCustom.split("\n").map((l) => l.trim()).filter(Boolean).length;
      sharedLyrics = {
        ...sharedLyrics,
        song_id: curSongId,
        custom_active: true,
        custom_line_count: lineCount,
        custom_text: trimmedCustom,
        matched_title: "手机自定义投屏歌词",
        matched_artist: null,
        matched_source: "custom",
      };
      emitLyricsState();
    } else if (body.clear_custom) {
      const activeCand = sharedLyrics.candidates[sharedLyrics.candidate_index];
      sharedLyrics = {
        ...sharedLyrics,
        custom_active: false,
        custom_line_count: 0,
        custom_text: null,
        matched_title: activeCand?.title ?? null,
        matched_artist: activeCand?.artist ?? null,
        matched_source: activeCand?.source ?? null,
      };
      emitLyricsState();
    } else if (
      typeof body.candidate_index === "number" &&
      sharedLyrics.candidates.length > 0
    ) {
      const len = sharedLyrics.candidates.length;
      const idx = ((body.candidate_index % len) + len) % len;
      const cand = sharedLyrics.candidates[idx];
      sharedLyrics = {
        ...sharedLyrics,
        candidate_index: idx,
        custom_active: false,
        custom_line_count: 0,
        custom_text: null,
        matched_title: cand.title,
        matched_artist: cand.artist,
        matched_source: cand.source,
      };
      emitLyricsState();
    }

    return { ok: true, ...res };
  });

  const REACTIONS: Record<string, { emoji: string; label: string }> = {
    clap: { emoji: "👏", label: "热烈鼓掌" },
    flower: { emoji: "🌸", label: "全场撒花" },
    cheer: { emoji: "🎉", label: "全场喝彩" },
    fire: { emoji: "🔥", label: "唱得太燃了" },
    heart: { emoji: "❤️", label: "疯狂比心" },
    cheers: { emoji: "🥂", label: "举杯干杯" },
    laugh: { emoji: "😂", label: "哈哈哈哈" },
  };

  fastify.post<{ Body: { kind?: string; sender?: string | null } }>(
    "/api/control/reaction",
    async (req, rep) => {
      const kind = (req.body?.kind ?? "").trim().toLowerCase();
      const meta = REACTIONS[kind];
      if (!meta) {
        return rep.code(400).send({ error: "unsupported reaction kind" });
      }
      const payload = {
        kind,
        emoji: meta.emoji,
        label: meta.label,
        sender: req.body?.sender ? String(req.body.sender).slice(0, 24) : null,
        ts: Date.now(),
      };
      orchestrator.emit("player.reaction", payload);
      return { ok: true, reaction: payload };
    },
  );

  fastify.post<{ Body: { text?: string; sender?: string | null; color?: string } }>(
    "/api/control/danmaku",
    async (req, rep) => {
      const text = (req.body?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
      if (!text) {
        return rep.code(400).send({ error: "danmaku text required" });
      }
      const allowedColors = ["#ffffff", "#67e8f9", "#f9a8d4", "#fde047", "#86efac"];
      const color = allowedColors.includes(req.body?.color ?? "")
        ? req.body!.color!
        : allowedColors[Math.floor(Math.random() * allowedColors.length)];
      const payload = {
        text,
        sender: req.body?.sender ? String(req.body.sender).trim().slice(0, 24) : null,
        color,
        ts: Date.now(),
      };
      orchestrator.emit("player.danmaku", payload);
      return { ok: true, danmaku: payload };
    },
  );

  fastify.post<{
    Body: {
      auto_accompaniment?: boolean;
      idle_filler?: boolean;
      ai_mode?: "auto" | "realtime";
      vocal_reduce_level?: "gentle" | "deep";
    };
  }>(
    "/api/control/preferences",
    async (req) => {
      const out: {
        auto_accompaniment?: boolean;
        idle_filler?: boolean;
        ai_mode?: "auto" | "realtime";
        vocal_reduce_level?: "gentle" | "deep";
      } = {};
      if (typeof req.body?.auto_accompaniment === "boolean") {
        out.auto_accompaniment = await orchestrator.setAutoAccompaniment(
          req.body.auto_accompaniment,
        );
      }
      if (typeof req.body?.idle_filler === "boolean") {
        out.idle_filler = await orchestrator.setIdleFiller(req.body.idle_filler);
      }
      if (req.body?.ai_mode === "auto" || req.body?.ai_mode === "realtime") {
        out.ai_mode = orchestrator.setAiMode(req.body.ai_mode);
      }
      if (
        req.body?.vocal_reduce_level === "gentle" ||
        req.body?.vocal_reduce_level === "deep"
      ) {
        out.vocal_reduce_level = orchestrator.setVocalReduceLevel(
          req.body.vocal_reduce_level,
        );
      }
      return { ok: true, ...out };
    },
  );

  fastify.get("/api/ai/status", async () => {
    return (
      aiManager?.getStatus() ??
      orchestrator.getAiStatus?.() ?? {
        available: false,
        active_song_id: null,
        active_progress: 0,
        queued_song_ids: [],
        ready_count: 0,
      }
    );
  });

  fastify.post<{
    Params: { id: string };
    Body: { force?: boolean; priority?: boolean; front?: boolean; preempt?: boolean };
  }>(
    "/api/songs/:id/separate",
    async (req, rep) => {
      if (!aiManager) {
        return rep.code(400).send({ error: "ai separation unavailable" });
      }
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return rep.code(400).send({ error: "invalid song id" });
      }
      const res = aiManager.enqueue(id, {
        priority: req.body?.priority ?? true,
        front: req.body?.front ?? (req.body?.priority ?? true),
        preempt: Boolean(req.body?.preempt),
        force: Boolean(req.body?.force),
      });
      return { ok: res.accepted, ...res, status: aiManager.getStatus() };
    },
  );

  fastify.post("/api/ai/separate-cached", async (_req, rep) => {
    if (!aiManager) {
      return rep.code(400).send({ error: "ai separation unavailable" });
    }
    const queued = aiManager.enqueueAllCached();
    return { ok: true, queued, status: aiManager.getStatus() };
  });

  fastify.get("/api/history", async () => {
    const session = orchestrator.getSessionHistory?.() ?? [];
    if (session.length > 0 || !db) {
      return { items: session };
    }
    const recent = db
      .prepare(
        "SELECT * FROM songs WHERE last_played_at IS NOT NULL ORDER BY last_played_at DESC LIMIT 30",
      )
      .all() as Song[];
    return {
      items: recent.map((song) => ({
        song,
        added_by: null,
        played_at: song.last_played_at ?? 0,
        score: null,
        rank: null,
      })),
    };
  });

  fastify.get("/api/lyrics/state", async () => {
    const curSongId = orchestrator.getCurrentSong?.()?.id ?? null;
    if (sharedLyrics.song_id !== curSongId) {
      return {
        song_id: curSongId,
        candidate_index: 0,
        matched_title: null,
        matched_artist: null,
        matched_source: null,
        custom_active: false,
        custom_line_count: 0,
        custom_text: null,
        candidates: [],
      } satisfies SharedLyricsState;
    }
    return sharedLyrics;
  });

  fastify.get<{
    Querystring: { song_id?: string; title?: string; artist?: string; q?: string };
  }>("/api/lyrics", async (req) => {
    let title = req.query.title ?? "";
    let artist = req.query.artist ?? "";
    let durationSec: number | null = null;
    const reqSongId = req.query.song_id ? Number(req.query.song_id) : null;
    if (reqSongId && db) {
      const row = db
        .prepare("SELECT title, artist, size_bytes FROM songs WHERE id = ?")
        .get(reqSongId) as
        | (Pick<Song, "title" | "artist"> & { size_bytes?: number | null })
        | undefined;
      if (row) {
        title = row.title;
        artist = row.artist;
        if (typeof row.size_bytes === "number" && row.size_bytes < 0) {
          durationSec = -row.size_bytes;
        }
      }
    }
    const manualQuery = req.query.q?.trim() || undefined;
    if (!title.trim() && !manualQuery) {
      return {
        synced: [],
        plain: null,
        matched_title: null,
        matched_artist: null,
        matched_source: null,
        candidates: [],
      };
    }
    const result = await fetchSyncedLyrics(title || manualQuery || "", artist, {
      durationSec,
      manualQuery,
    });
    const curSongId = orchestrator.getCurrentSong?.()?.id ?? null;
    if (reqSongId && curSongId && reqSongId === curSongId) {
      sharedLyrics = {
        song_id: curSongId,
        candidate_index: 0,
        matched_title: result.matched_title,
        matched_artist: result.matched_artist,
        matched_source: result.matched_source ?? null,
        custom_active: false,
        custom_line_count: 0,
        custom_text: null,
        candidates: (result.candidates ?? []).map(toSummary),
      };
      emitLyricsState();
    }
    return result;
  });

  const memFeedback: Array<{
    id: number;
    category: string;
    message: string;
    sender: string | null;
    song_id: number | null;
    song_title: string | null;
    page: string | null;
    created_at: number;
  }> = [];
  const ALLOWED_CATEGORIES = new Set(["vocal", "lyrics", "audio", "search", "feature", "other"]);

  fastify.post<{
    Body: {
      category?: string;
      message?: string;
      sender?: string | null;
      song_id?: number | null;
      song_title?: string | null;
      page?: string | null;
    };
  }>("/api/feedback", async (req, rep) => {
    const rawMsg = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!rawMsg) {
      return rep.code(400).send({ error: "feedback message required" });
    }
    const category =
      typeof req.body?.category === "string" && ALLOWED_CATEGORIES.has(req.body.category)
        ? req.body.category
        : "other";
    const message = rawMsg.slice(0, 2000);
    const sender = req.body?.sender ? String(req.body.sender).trim().slice(0, 32) || null : null;
    const page = req.body?.page ? String(req.body.page).trim().slice(0, 64) || null : null;
    const cur = orchestrator.getCurrentSong?.() ?? null;
    const songId =
      typeof req.body?.song_id === "number" && Number.isInteger(req.body.song_id)
        ? req.body.song_id
        : cur?.id ?? null;
    const songTitle =
      typeof req.body?.song_title === "string" && req.body.song_title.trim()
        ? req.body.song_title.trim().slice(0, 160)
        : cur?.title ?? null;
    const createdAt = Date.now();

    let id = 0;
    if (db) {
      const info = db
        .prepare(
          "INSERT INTO feedback (category, message, sender, song_id, song_title, page, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(category, message, sender, songId, songTitle, page, createdAt);
      id = Number(info.lastInsertRowid);
    } else {
      id = memFeedback.length + 1;
      memFeedback.unshift({
        id,
        category,
        message,
        sender,
        song_id: songId,
        song_title: songTitle,
        page,
        created_at: createdAt,
      });
    }
    console.log(`[feedback #${id}] [${category}]${sender ? ` (${sender})` : ""}${songTitle ? ` <${songTitle}>` : ""}: ${message}`);
    return { ok: true, id, created_at: createdAt };
  });

  fastify.get("/api/feedback", async () => {
    if (db) {
      const items = db
        .prepare(
          "SELECT id, category, message, sender, song_id, song_title, page, created_at FROM feedback ORDER BY created_at DESC, id DESC LIMIT 100",
        )
        .all();
      return { items };
    }
    return { items: memFeedback.slice(0, 100) };
  });

  fastify.delete<{ Params: { id: string } }>(
    "/api/feedback/:id",
    async (req, rep) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return rep.code(400).send({ error: "invalid feedback id" });
      }
      if (db) {
        db.prepare("DELETE FROM feedback WHERE id = ?").run(id);
      } else {
        const idx = memFeedback.findIndex((f) => f.id === id);
        if (idx >= 0) memFeedback.splice(idx, 1);
      }
      return { ok: true };
    },
  );
}
