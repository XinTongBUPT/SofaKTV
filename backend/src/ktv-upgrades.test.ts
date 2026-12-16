import { describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openInMemoryDb } from "./db.ts";
import { Orchestrator } from "./queue-orchestrator.ts";
import { registerControlRoutes } from "./api/control.ts";
import { registerQueueRoutes } from "./api/queue.ts";
import { registerOnlineRoutes } from "./api/online.ts";
import { registerSongsRoutes } from "./api/songs.ts";
import { registerStreamRoutes } from "./api/stream.ts";
import { AiSeparationManager } from "./ai-manager.ts";
import { MixedRadixFft, MdxStft, aiInstPathForVideo } from "./ai-separator.ts";
import { WebPlayerController } from "./web-player-controller.ts";
import { cleanSongForLyrics, isTitleMatch, parseLrc } from "./lyrics.ts";
import { classifyAudioLayout, parseAstatsVocalChannels } from "./audio-probe.ts";
import {
  applyKtvQueryHint,
  buildYtDlpArgs,
  extractBilibiliResults,
  extractVideoRenderers,
  makeCloudPath,
  parseCloudPath,
  parseDurationText,
  watchUrlFor,
  type OnlineConfig,
} from "./online-source.ts";
import type { DownloadManager } from "./download-manager.ts";
import type { MpvController } from "./mpv-controller.ts";

describe("US Home KTV upgrades", () => {
  it("appends KTV hint only when ktvMode is true and query lacks one", () => {
    expect(applyKtvQueryHint("周杰伦 晴天", true)).toBe("周杰伦 晴天 KTV");
    expect(applyKtvQueryHint("周杰伦 晴天 伴奏", true)).toBe("周杰伦 晴天 伴奏");
    expect(applyKtvQueryHint("Die With A Smile karaoke", true)).toBe("Die With A Smile karaoke");
    expect(applyKtvQueryHint("https://www.youtube.com/watch?v=abc", true)).toBe("https://www.youtube.com/watch?v=abc");
    expect(applyKtvQueryHint("周杰伦 晴天", false)).toBe("周杰伦 晴天");
  });

  it("includes cookies-from-browser only when requested", () => {
    const cfg: OnlineConfig = {
      enabled: true,
      youtube_enabled: true,
      douyin_enabled: false,
      proxy: "",
      yt_dlp_path: "/usr/bin/yt-dlp",
      cookies_from_browser: "chrome",
      search_timeout_ms: 15000,
      resolve_timeout_ms: 15000,
    };
    expect(buildYtDlpArgs(cfg, { withCookies: false })).not.toContain("--cookies-from-browser");
    const withCookies = buildYtDlpArgs(cfg, { withCookies: true });
    expect(withCookies).toContain("--cookies-from-browser");
    expect(withCookies).toContain("chrome");
  });

  it("parses InnerTube videoRenderer durations and skips live streams", () => {
    expect(parseDurationText("5:17")).toBe(317);
    expect(parseDurationText("1:02:03")).toBe(3723);
    expect(parseDurationText(undefined)).toBeNull();
    const parsed = extractVideoRenderers({
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [
                {
                  itemSectionRenderer: {
                    contents: [
                      {
                        videoRenderer: {
                          videoId: "abc12345678",
                          title: { runs: [{ text: "晴天 KTV" }] },
                          ownerText: { runs: [{ text: "Jwee" }] },
                          lengthText: { simpleText: "4:30" },
                          thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/1.jpg" }] },
                        },
                      },
                      {
                        videoRenderer: {
                          videoId: "live0000001",
                          title: { runs: [{ text: "24/7 Radio" }] },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      video_id: "abc12345678",
      title: "晴天 KTV",
      channel: "Jwee",
      duration_seconds: 270,
    });
  });

  it("supports pitch shift and vocal-reduce endpoints + cached online flagging", async () => {
    const db = openInMemoryDb();
    db.prepare(
      "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path) VALUES (?, ?, ?, ?, 1, ?)",
    ).run("晴天", "周杰伦", "qt", "online://yt/abc123", "/tmp/abc123.mp4");

    const e = new EventEmitter();
    let pitchState = 0;
    let vocalReduceState = false;
    const mpv = Object.assign(e, {
      loadFile: vi.fn().mockResolvedValue(undefined),
      setChannel: vi.fn().mockResolvedValue(undefined),
      toggleVocal: vi.fn().mockResolvedValue("L"),
      setPitch: vi.fn(async (s: number) => {
        pitchState = Math.max(-6, Math.min(6, Math.round(s)));
        e.emit("pitch-changed", { pitch: pitchState });
        return pitchState;
      }),
      getPitch: () => pitchState,
      setVocalReduce: vi.fn(async (on: boolean) => {
        vocalReduceState = on;
        e.emit("vocal-reduce-changed", { vocal_reduce: on });
        return on;
      }),
      getVocalReduce: () => vocalReduceState,
      pause: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      replay: vi.fn().mockResolvedValue(undefined),
      setVolume: vi.fn().mockResolvedValue(undefined),
      isPaused: () => false,
      getState: async () => ({
        vocal_channel: "both" as const,
        pitch: pitchState,
        vocal_reduce: vocalReduceState,
      }),
    });
    const downloads = Object.assign(new EventEmitter(), {
      enqueue: vi.fn(),
      start: vi.fn(),
      getTasks: () => [],
    });
    const orch = new Orchestrator(
      db,
      downloads as unknown as DownloadManager,
      mpv as unknown as MpvController,
      "/tmp",
      { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu" },
    );

    const app = Fastify();
    await registerControlRoutes(app, orch, mpv as unknown as MpvController);
    await registerOnlineRoutes(app, db, orch, {
      enabled: true,
      youtube_enabled: true,
      douyin_enabled: false,
      proxy: "",
      yt_dlp_path: "",
      search_timeout_ms: 15000,
      resolve_timeout_ms: 15000,
    });

    const p1 = await app.inject({
      method: "POST",
      url: "/api/control/pitch",
      payload: { delta: 2 },
    });
    expect(p1.statusCode).toBe(200);
    expect(p1.json()).toEqual({ ok: true, pitch: 2 });

    const p2 = await app.inject({
      method: "POST",
      url: "/api/control/pitch",
      payload: { pitch: -10 },
    });
    expect(p2.json()).toEqual({ ok: true, pitch: -6 });

    const vr = await app.inject({
      method: "POST",
      url: "/api/control/vocal-reduce",
      payload: { on: true },
    });
    expect(vr.statusCode).toBe(200);
    expect(vr.json()).toEqual({ ok: true, vocal_reduce: true });

    const state = await app.inject({ method: "GET", url: "/api/player" });
    expect(state.json().pitch).toBe(-6);
    expect(state.json().vocal_reduce).toBe(true);

    orch.stop();
    db.close();
  });

  it("cleans YouTube KTV titles and parses LRC timestamps", () => {
    expect(cleanSongForLyrics("Jay Chou - Sunny Day KTV (周杰倫 - 晴天[KTV])")).toEqual({
      title: "晴天",
      artist: "周杰倫",
    });
    const cleaned2 = cleanSongForLyrics("後來 - 劉若英 KTV伴奏版(Karaoke Version)");
    expect([cleaned2.title, cleaned2.artist].sort()).toEqual(["劉若英", "後來"]);
    const cleaned3 = cleanSongForLyrics(
      "許飛 - 後會友期『當年一起把夢做發光的人啊 你在哪 還好嗎』【動態歌詞/Vietsub/Pinyin Lyrics】",
      "Aurora Music Channel",
    );
    expect(cleaned3).toEqual({ title: "後會友期", artist: "許飛" });
    expect(isTitleMatch("後會友期", "明年依然好時節")).toBe(false);
    expect(isTitleMatch("晴天", "晴天")).toBe(true);
    expect(isTitleMatch("S.H.E 热带雨林", "熱帶雨林")).toBe(true);
    expect(isTitleMatch("紅豆 Red Bean", "红豆")).toBe(true);
    expect(cleanSongForLyrics("《珠玉》方大同 Khalil Fong")).toEqual({
      title: "珠玉",
      artist: "方大同",
    });
    const lanting = cleanSongForLyrics(
      "周杰倫 Jay Chou【蘭亭序 Lan-Ting-Xu】-Official Music Video",
    );
    expect(lanting.title).toContain("蘭亭序");
    const parsed = parseLrc("[00:12.50]故事的小黄花\n[00:16.00]从出生那年就飘着");
    expect(parsed).toEqual([
      { time: 12.5, text: "故事的小黄花" },
      { time: 16, text: "从出生那年就飘着" },
    ]);

    // Chinese rap / Bilibili noisy titles with English/numeric song names
    expect(cleanSongForLyrics("GALI - 70% 伴奏｜中國新說唱2020", "虎哥 The Tiger")).toEqual({
      title: "70%",
      artist: "GALI",
    });
    expect(
      cleanSongForLyrics(
        "【𝐇𝐢-𝐑𝐞𝐬·无损】弹壳《Colt.45》歌词纯享版 - “骑上我的坐骑漫无目的的  随它去往哪里”",
        "听清工作室",
      ),
    ).toEqual({
      title: "Colt.45",
      artist: "弹壳",
    });
    const coltLive = cleanSongForLyrics(
      "演出背景｜弹壳colt.45 (烈驹45号) (Live)和声伴奏（动态歌词",
      "嘻哈疯子SKRHIPHOP",
    );
    expect(coltLive.title).toContain("colt.45");
    expect(coltLive.title).not.toContain("演出背景");
    expect(coltLive.title).not.toContain("动态歌词");
    expect(isTitleMatch("70%", "70%")).toBe(true);
    expect(isTitleMatch("Colt.45", "colt.45 (Live)")).toBe(true);
  });

  it("stops cleanly when current song is deleted and idleFiller is disabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ktv-stream-test-"));
    try {
      const sampleFile = join(dir, "sample.mp4");
      writeFileSync(sampleFile, "0123456789abcdef");

      const db = openInMemoryDb();
      db.prepare(
        "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path) VALUES (?, ?, ?, ?, 1, ?)",
      ).run("歌1", "歌手1", "g1", "online://yt/vid1", sampleFile);
      db.prepare(
        "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path) VALUES (?, ?, ?, ?, 1, ?)",
      ).run("歌2", "歌手2", "g2", "online://yt/vid2", sampleFile);

      const wp = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp.start();
      const downloads = Object.assign(new EventEmitter(), {
        enqueue: vi.fn(),
        start: vi.fn(),
        getTasks: () => [],
      });
      const orch = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );

      const q1 = orch.enqueue(1, null);
      await new Promise((r) => setImmediate(r));
      expect(orch.getCurrentSong()?.id).toBe(1);

      // Removing currently playing queue item must stop playback instead of ping-ponging
      orch.removeQueueItem(q1.id);
      await new Promise((r) => setImmediate(r));
      expect(orch.getCurrentSong()).toBeNull();
      expect(orch.listQueue()).toHaveLength(0);

      // Stream endpoint serves Range bytes cleanly
      const app = Fastify();
      await registerStreamRoutes(app, db, {
        enabled: true,
        youtube_enabled: true,
        douyin_enabled: false,
        proxy: "",
        yt_dlp_path: "",
        search_timeout_ms: 15000,
        resolve_timeout_ms: 15000,
      });
      await registerControlRoutes(app, orch, wp as unknown as MpvController, db, "web");
      const res = await app.inject({
        method: "GET",
        url: "/api/stream/1",
        headers: { range: "bytes=0-3" },
      });
      expect(res.statusCode).toBe(206);
      expect(res.body).toBe("0123");

      // Lyrics toggle & offset control round-trips cleanly via WebPlayerController
      const lc1 = await app.inject({
        method: "POST",
        url: "/api/control/lyrics",
        payload: { show_lyrics: false, lyrics_offset: 1.5 },
      });
      expect(lc1.statusCode).toBe(200);
      expect(lc1.json()).toEqual({ ok: true, show_lyrics: false, lyrics_offset: 1.5 });
      const lc2 = await app.inject({
        method: "POST",
        url: "/api/control/lyrics",
        payload: { offset_delta: -0.5 },
      });
      expect(lc2.json()).toEqual({ ok: true, show_lyrics: false, lyrics_offset: 1 });
      const playerRes = await app.inject({ method: "GET", url: "/api/player" });
      expect(playerRes.json().show_lyrics).toBe(false);
      expect(playerRes.json().lyrics_offset).toBe(1);

      // Mobile custom lyrics projection & lyrics/state roundtrip
      const customRes = await app.inject({
        method: "POST",
        url: "/api/control/lyrics",
        payload: { custom_text: "第一句歌词\n第二句歌词\n第三句歌词", show_lyrics: true },
      });
      expect(customRes.statusCode).toBe(200);
      expect(customRes.json()).toEqual({ ok: true, show_lyrics: true, lyrics_offset: 1 });
      const lState1 = await app.inject({ method: "GET", url: "/api/lyrics/state" });
      expect(lState1.statusCode).toBe(200);
      expect(lState1.json()).toMatchObject({
        custom_active: true,
        custom_line_count: 3,
        matched_source: "custom",
      });
      await app.inject({
        method: "POST",
        url: "/api/control/lyrics",
        payload: { clear_custom: true },
      });
      const lState2 = await app.inject({ method: "GET", url: "/api/lyrics/state" });
      expect(lState2.json().custom_active).toBe(false);

      // Live crowd reaction broadcasts over orchestrator events
      const seenReactions: Array<{ kind: string; emoji: string }> = [];
      orch.on("player.reaction", (r) => seenReactions.push(r));
      const rxOk = await app.inject({
        method: "POST",
        url: "/api/control/reaction",
        payload: { kind: "flower" },
      });
      expect(rxOk.statusCode).toBe(200);
      expect(seenReactions[0]).toMatchObject({ kind: "flower", emoji: "🌸" });
      const rxBad = await app.inject({
        method: "POST",
        url: "/api/control/reaction",
        payload: { kind: "unknown_kind" },
      });
      expect(rxBad.statusCode).toBe(400);

      orch.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects dual-channel KTV layouts and switches pure accompaniment channel instead of phase cancel", async () => {
    const stderrDualR = [
      "[Parsed_astats_1 @ 0x1] Channel: 1",
      "[Parsed_astats_1 @ 0x1] RMS level dB: -32.10",
      "[Parsed_astats_1 @ 0x1] Channel: 2",
      "[Parsed_astats_1 @ 0x1] RMS level dB: -26.12",
      "[Parsed_astats_1 @ 0x1] RMS level dB: -28.15",
    ].join("\n");
    const parsed = parseAstatsVocalChannels(stderrDualR);
    expect(parsed).toEqual({ rmsL: -32.1, rmsR: -26.12 });
    expect(classifyAudioLayout(parsed!.rmsL, parsed!.rmsR)).toMatchObject({
      layout: "dual-R",
      vocalChannel: "R",
    });
    expect(classifyAudioLayout(-24.22, -23.8)).toMatchObject({
      layout: "stereo",
      vocalChannel: null,
    });

    const db = openInMemoryDb();
    db.prepare(
      "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel, audio_layout) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
    ).run("热带雨林", "S.H.E", "rdyl", "online://yt/0QDnHqurJbo", "/tmp/fake.mp4", "R", "dual-R");

    const wp = new WebPlayerController({ vocalChannelDefault: "L" });
    await wp.start();
    const downloads = Object.assign(new EventEmitter(), {
      enqueue: vi.fn(),
      start: vi.fn(),
      getTasks: () => [],
    });
    const orch = new Orchestrator(
      db,
      downloads as unknown as DownloadManager,
      wp as unknown as MpvController,
      ".",
      {
        prefetchAhead: 1,
        pollIntervalMs: 500,
        baiduRoot: "/baidu",
        idleFiller: false,
        resolveOnlineUrl: async () => "http://stream.local/yt/0QDnHqurJbo",
      },
    );

    orch.enqueue(1, null);
    await new Promise((r) => setImmediate(r));
    expect(orch.getAudioLayoutState()).toBe("dual-R");

    // Toggle vocal on a dual-R track should select Left channel (pure accompaniment), NOT vocal_reduce
    await orch.toggleVocal();
    expect(orch.getChannelState()).toBe("L");
    expect(wp.getVocalReduce()).toBe(false);

    // Turning vocal reduce on clears L/R split to both, and setting R clears vocal reduce
    await wp.setVocalReduce(true);
    expect((await wp.getState()).vocal_channel).toBe("both");
    expect(wp.getVocalReduce()).toBe(true);
    await wp.setChannel("R");
    expect((await wp.getState()).vocal_channel).toBe("R");
    expect(wp.getVocalReduce()).toBe(false);

      // Volume range supports 0..300% gain boost
      await wp.setVolume(240);
      expect((await wp.getState()).volume).toBe(240);
      await wp.setVolume(450);
      expect((await wp.getState()).volume).toBe(300);

      orch.stop();
      db.close();
    });

  it("supports danmaku, auto_accompaniment preference, score & history, and safe yt-cache deletion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ktv-party-test-"));
    try {
      const ytCacheDir = join(dir, "yt-cache");
      mkdirSync(ytCacheDir, { recursive: true });
      const cachedVideo = join(ytCacheDir, "vid1.mp4");
      writeFileSync(cachedVideo, "video-bytes");
      const outsideFile = join(dir, "outside.mp4");
      writeFileSync(outsideFile, "keep-me");

      const db = openInMemoryDb();
      db.prepare(
        "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel, audio_layout) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
      ).run("晴天", "周杰伦", "qt", "online://yt/vid1", cachedVideo, "L", "stereo");
      db.prepare(
        "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel, audio_layout) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
      ).run("热带雨林", "S.H.E", "rdyl", "online://yt/vid2", outsideFile, "R", "dual-R");

      const wp = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp.start();
      const downloads = Object.assign(new EventEmitter(), {
        enqueue: vi.fn(),
        start: vi.fn(),
        getTasks: () => [],
      });
      const orch = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );

      const app = Fastify();
      await registerControlRoutes(app, orch, wp as unknown as MpvController, db, "web");
      await registerSongsRoutes(app, db, dir);

      // Danmaku validates input and emits player.danmaku
      const seenDanmaku: Array<{ text: string; sender?: string | null }> = [];
      orch.on("player.danmaku", (d) => seenDanmaku.push(d));
      const dmBad = await app.inject({
        method: "POST",
        url: "/api/control/danmaku",
        payload: { text: "   " },
      });
      expect(dmBad.statusCode).toBe(400);
      const dmOk = await app.inject({
        method: "POST",
        url: "/api/control/danmaku",
        payload: { text: "太好听了！", sender: "小明" },
      });
      expect(dmOk.statusCode).toBe(200);
      expect(seenDanmaku[0]).toMatchObject({ text: "太好听了！", sender: "小明" });

      // Preferences: turn on auto_accompaniment and verify stereo -> vocalReduce, dual-R -> channel L
      const prefRes = await app.inject({
        method: "POST",
        url: "/api/control/preferences",
        payload: { auto_accompaniment: true, idle_filler: true },
      });
      expect(prefRes.statusCode).toBe(200);
      expect(prefRes.json()).toEqual({ ok: true, auto_accompaniment: true, idle_filler: true });

      const seenScores: Array<{
        song_id: number;
        title: string;
        singer: string | null;
        score: number;
        rank: "SSS" | "SS" | "S";
      }> = [];
      orch.on("player.score", (s) => seenScores.push(s));

      orch.enqueue(1, "小红");
      await new Promise((r) => setImmediate(r));
      expect(orch.getCurrentSong()?.id).toBe(1);
      expect(wp.getVocalReduce()).toBe(true);

      // Enqueue dual-R song next, wait past 600ms skip guard, then naturally end song 1 -> emits score, records history, switches song 2 to pure L
      orch.enqueue(2, "小蓝");
      await new Promise((r) => setTimeout(r, 650));
      wp.reportEnded(1);
      await new Promise((r) => setTimeout(r, 50));
      expect(seenScores).toHaveLength(1);
      expect(seenScores[0]).toMatchObject({ song_id: 1, title: "晴天", singer: "小红" });
      expect(seenScores[0].score).toBeGreaterThanOrEqual(92);
      expect(seenScores[0].score).toBeLessThanOrEqual(99);
      expect(["SSS", "SS", "S"]).toContain(seenScores[0].rank);

      expect(orch.getCurrentSong()?.id).toBe(2);
      expect(orch.getChannelState()).toBe("L");
      expect(wp.getVocalReduce()).toBe(false);

      const histRes = await app.inject({ method: "GET", url: "/api/history" });
      expect(histRes.statusCode).toBe(200);
      const histItems = histRes.json().items;
      expect(histItems).toHaveLength(1);
      expect(histItems[0]).toMatchObject({ added_by: "小红", score: seenScores[0].score });
      expect(histItems[0].song.id).toBe(1);

      // Cache delete: deletes file inside yt-cache and clears DB flags, preserves files outside yt-cache
      const delCached = await app.inject({ method: "DELETE", url: "/api/songs/1/cache" });
      expect(delCached.statusCode).toBe(200);
      expect(existsSync(cachedVideo)).toBe(false);
      const row1 = db.prepare("SELECT cached, local_path FROM songs WHERE id = 1").get() as {
        cached: number;
        local_path: string | null;
      };
      expect(row1).toEqual({ cached: 0, local_path: null });

      const delOutside = await app.inject({ method: "DELETE", url: "/api/songs/2/cache" });
      expect(delOutside.statusCode).toBe(200);
      expect(existsSync(outsideFile)).toBe(true);

      orch.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates MDX STFT math, AI separation queue behavior, /api/stream/:id/inst range serving, and cache cleanup", async () => {
    // 1. Mixed-radix 5120 FFT + STFT/ISTFT exact roundtrip check
    const fft = new MixedRadixFft(5120);
    const re = new Float64Array(5120);
    const im = new Float64Array(5120);
    for (let i = 0; i < 5120; i++) {
      re[i] = Math.sin(0.1 * i);
      im[i] = Math.cos(0.2 * i);
    }
    const origRe = re.slice();
    fft.transform(re, im, false);
    fft.transform(re, im, true);
    let maxErr = 0;
    for (let i = 0; i < 5120; i++) maxErr = Math.max(maxErr, Math.abs(re[i] - origRe[i]));
    expect(maxErr).toBeLessThan(1e-12);

    const stft = new MdxStft(5120, 1024, 2560);
    const len = 1024 * 31;
    const L = new Float32Array(len);
    const R = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      L[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 44100);
      R[i] = 0.4 * Math.cos((2 * Math.PI * 880 * i) / 44100);
    }
    const spec = stft.forward(L, R, 32);
    const inv = stft.inverse(spec, 32, len);
    let stftErr = 0;
    for (let i = 5120; i < len - 5120; i++) {
      stftErr = Math.max(stftErr, Math.abs(inv.left[i] - L[i]), Math.abs(inv.right[i] - R[i]));
    }
    expect(stftErr).toBeLessThan(1e-5);

    // 2. AI manager skips dual-channel KTV tracks, reuses existing .inst.m4a, and serves /api/stream/:id/inst
    const dir = mkdtempSync(join(tmpdir(), "ktv-ai-test-"));
    try {
      const ytCacheDir = join(dir, "yt-cache");
      mkdirSync(ytCacheDir, { recursive: true });
      const fakeModel = join(dir, "model.onnx");
      writeFileSync(fakeModel, "onnx");
      const vid1 = join(ytCacheDir, "abc123.mp4");
      const inst1 = aiInstPathForVideo(vid1);
      writeFileSync(vid1, "video");
      writeFileSync(inst1, "0123456789abcdef");
      const vid2 = join(ytCacheDir, "dual123.mp4");
      writeFileSync(vid2, "dual-video");

      const db = openInMemoryDb();
      db.prepare(
        "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel, audio_layout) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
      ).run("晴天", "周杰伦", "qt", "online://yt/abc123", vid1, "L", "stereo");
      db.prepare(
        "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel, audio_layout) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
      ).run("热带雨林", "S.H.E", "rdyl", "online://yt/dual123", vid2, "R", "dual-R");

      const aiMgr = new AiSeparationManager(db, fakeModel);
      expect(aiMgr.isAvailable()).toBe(true);
      expect(aiMgr.enqueue(1)).toEqual({ accepted: true, reason: "already_ready" });
      expect(aiMgr.enqueue(2)).toEqual({ accepted: false, reason: "dual_channel_ktv" });
      expect(aiMgr.getStatus().ready_count).toBe(1);

      const wp = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp.start();
      const downloads = Object.assign(new EventEmitter(), {
        enqueue: vi.fn(),
        start: vi.fn(),
        getTasks: () => [],
      });
      const orch = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );
      orch.setAiManager(aiMgr);

      const app = Fastify();
      await registerStreamRoutes(app, db, {
        enabled: true,
        youtube_enabled: true,
        douyin_enabled: false,
        proxy: "",
        yt_dlp_path: "",
        search_timeout_ms: 15000,
        resolve_timeout_ms: 15000,
      });
      await registerControlRoutes(app, orch, wp as unknown as MpvController, db, "web", aiMgr);
      await registerSongsRoutes(app, db, dir);

      const stRes = await app.inject({ method: "GET", url: "/api/ai/status" });
      expect(stRes.statusCode).toBe(200);
      expect(stRes.json().ready_count).toBe(1);

      const modeRes = await app.inject({
        method: "POST",
        url: "/api/control/preferences",
        payload: { ai_mode: "realtime", vocal_reduce_level: "deep" },
      });
      expect(modeRes.statusCode).toBe(200);
      expect(modeRes.json()).toEqual({ ok: true, ai_mode: "realtime", vocal_reduce_level: "deep" });
      const playerRes = await app.inject({ method: "GET", url: "/api/player" });
      expect(playerRes.json().ai_mode).toBe("realtime");
      expect(playerRes.json().vocal_reduce_level).toBe("deep");

      const instRange = await app.inject({
        method: "GET",
        url: "/api/stream/1/inst",
        headers: { range: "bytes=2-5" },
      });
      expect(instRange.statusCode).toBe(206);
      expect(instRange.body).toBe("2345");

      const instMissing = await app.inject({ method: "GET", url: "/api/stream/2/inst" });
      expect(instMissing.statusCode).toBe(404);

      const delRes = await app.inject({ method: "DELETE", url: "/api/songs/1/cache" });
      expect(delRes.statusCode).toBe(200);
      expect(existsSync(vid1)).toBe(false);
      expect(existsSync(inst1)).toBe(false);

      aiMgr.stop();
      orch.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses Bilibili search results, cloud_path roundtrip, and exposes bilibili_enabled in online status", async () => {
    const results = extractBilibiliResults({
      data: {
        result: [
          {
            bvid: "BV1sg4y1q7WD",
            title: '<em class="keyword">周杰伦</em>-晴天 &amp; KTV 伴奏',
            author: "up主测试",
            duration: "5:15",
            pic: "//i2.hdslb.com/bfs/archive/test.jpg",
          },
        ],
      },
    });
    expect(results).toEqual([
      {
        source: "bili",
        video_id: "BV1sg4y1q7WD",
        url: "https://www.bilibili.com/video/BV1sg4y1q7WD",
        title: "周杰伦-晴天 & KTV 伴奏",
        channel: "up主测试",
        duration_seconds: 315,
        thumbnail: "https://i2.hdslb.com/bfs/archive/test.jpg",
      },
    ]);

    const cp = makeCloudPath("bili", "BV1sg4y1q7WD");
    expect(cp).toBe("online://bili/BV1sg4y1q7WD");
    expect(parseCloudPath(cp)).toEqual({ source: "bili", videoId: "BV1sg4y1q7WD" });
    expect(watchUrlFor("bili", "BV1sg4y1q7WD")).toBe(
      "https://www.bilibili.com/video/BV1sg4y1q7WD",
    );

    const db = openInMemoryDb();
    const wp = new WebPlayerController({ vocalChannelDefault: "L" });
    const downloads = Object.assign(new EventEmitter(), {
      enqueue: vi.fn(),
      start: vi.fn(),
      getTasks: () => [],
    });
    const orch = new Orchestrator(
      db,
      downloads as unknown as DownloadManager,
      wp as unknown as MpvController,
      ".",
      { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
    );
    const app = Fastify();
    await registerOnlineRoutes(app, db, orch, {
      enabled: true,
      youtube_enabled: true,
      bilibili_enabled: true,
      douyin_enabled: false,
      proxy: "",
      yt_dlp_path: "",
      search_timeout_ms: 15000,
      resolve_timeout_ms: 15000,
    });
    const st = await app.inject({ method: "GET", url: "/api/online/status" });
    expect(st.statusCode).toBe(200);
    expect(st.json().bilibili_enabled).toBe(true);
    orch.stop();
    db.close();
  });

  it("shuffles queued songs while keeping current playing head, and persists user feedback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ktv-shuffle-fb-"));
    try {
      const db = openInMemoryDb();
      for (const i of [1, 2, 3, 4]) {
        const f = join(dir, `song${i}.mp4`);
        writeFileSync(f, "mp4");
        db.prepare(
          "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel) VALUES (?, ?, ?, ?, 1, ?, ?)",
        ).run(`歌曲${i}`, `歌手${i}`, `gq${i}`, `online://yt/v${i}`, f, "L");
      }

      const wp = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp.start();
      const downloads = Object.assign(new EventEmitter(), {
        enqueue: vi.fn(),
        start: vi.fn(),
        getTasks: () => [],
      });
      const orch = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );

      for (const id of [1, 2, 3, 4]) orch.enqueue(id, "小明");
      await new Promise((r) => setImmediate(r));

      const app = Fastify();
      await registerQueueRoutes(app, orch);
      await registerControlRoutes(app, orch, wp as unknown as MpvController, db, "web");

      const shufRes = await app.inject({ method: "POST", url: "/api/queue/shuffle" });
      expect(shufRes.statusCode).toBe(200);
      const items = shufRes.json().items as Array<{
        position: number;
        is_current: boolean;
        song: { id: number };
      }>;
      expect(items).toHaveLength(4);
      // Currently playing head remains pinned at position 1
      expect(items[0].song.id).toBe(1);
      expect(items[0].is_current).toBe(true);
      expect(items.slice(1).map((x) => x.song.id).sort()).toEqual([2, 3, 4]);
      expect(items.slice(1).map((x) => x.song.id)).not.toEqual([2, 3, 4]);

      // Feedback create, auto-attach current song, list, and delete
      const badFb = await app.inject({
        method: "POST",
        url: "/api/feedback",
        payload: { category: "vocal", message: "   " },
      });
      expect(badFb.statusCode).toBe(400);

      const okFb = await app.inject({
        method: "POST",
        url: "/api/feedback",
        payload: {
          category: "lyrics",
          message: "说唱这首歌需要再快半拍",
          sender: "小明",
          page: "/now",
        },
      });
      expect(okFb.statusCode).toBe(200);
      const fbId = okFb.json().id;
      expect(fbId).toBeGreaterThan(0);

      const listFb = await app.inject({ method: "GET", url: "/api/feedback" });
      expect(listFb.statusCode).toBe(200);
      expect(listFb.json().items).toHaveLength(1);
      expect(listFb.json().items[0]).toMatchObject({
        id: fbId,
        category: "lyrics",
        message: "说唱这首歌需要再快半拍",
        sender: "小明",
        song_id: 1,
        song_title: "歌曲1",
        page: "/now",
      });

      const delFb = await app.inject({ method: "DELETE", url: `/api/feedback/${fbId}` });
      expect(delFb.statusCode).toBe(200);
      const afterDel = await app.inject({ method: "GET", url: "/api/feedback" });
      expect(afterDel.json().items).toHaveLength(0);

      orch.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prioritizes cached songs and fairly interleaves singers without consecutive repeats on shuffle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ktv-fair-shuffle-"));
    try {
      const db = openInMemoryDb();
      // Songs 1..6 are cached, 7..8 are uncached
      for (let i = 1; i <= 8; i++) {
        const cached = i <= 6 ? 1 : 0;
        const f = join(dir, `s${i}.mp4`);
        if (cached) writeFileSync(f, "mp4");
        db.prepare(
          "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(`歌${i}`, `人${i}`, `g${i}`, `online://yt/id${i}`, cached, cached ? f : null, "L");
      }

      const wp = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp.start();
      const downloads = Object.assign(new EventEmitter(), {
        enqueue: vi.fn(),
        start: vi.fn(),
        getTasks: () => [],
      });
      const orch = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );

      // Enqueue: head=Alice(1 cached), then Alice(2,3 cached), Bob(4,5 cached), Carol(6 cached), Bob(7 uncached), Carol(8 uncached)
      orch.enqueue(1, "Alice");
      orch.enqueue(2, "Alice");
      orch.enqueue(3, "Alice");
      orch.enqueue(4, "Bob");
      orch.enqueue(5, "Bob");
      orch.enqueue(6, "Carol");
      orch.enqueue(7, "Bob");
      orch.enqueue(8, "Carol");
      await new Promise((r) => setImmediate(r));

      for (let round = 0; round < 4; round++) {
        const shuffled = orch.shuffleQueue();
        expect(shuffled).toHaveLength(8);
        // 1. Head remains pinned
        expect(shuffled[0].song.id).toBe(1);
        expect(shuffled[0].is_current).toBe(true);
        // 2. All cached tracks precede all uncached tracks
        const cachedFlags = shuffled.slice(1).map((x) => x.song.cached);
        expect(cachedFlags).toEqual([1, 1, 1, 1, 1, 0, 0]);
        // 3. No back-to-back singer repeats anywhere (including head -> pos 2, and cached -> uncached boundary)
        for (let i = 1; i < shuffled.length; i++) {
          expect(shuffled[i].added_by).not.toBe(shuffled[i - 1].added_by);
        }
        // 4. Every singer with cached songs gets a turn within the first round (positions 2..4)
        const firstRoundSingers = new Set(shuffled.slice(1, 4).map((x) => x.added_by));
        expect(firstRoundSingers.has("Bob")).toBe(true);
        expect(firstRoundSingers.has("Carol")).toBe(true);
      }

      // Case B: Alice has 5 cached songs, Bob has 2 uncached songs —
      // Alice may repeat at most 1 extra cached song (max run length 2), never 3+ in a row.
      orch.clearQueue();
      orch.enqueue(1, "Alice");
      orch.enqueue(2, "Alice");
      orch.enqueue(3, "Alice");
      orch.enqueue(4, "Alice");
      orch.enqueue(5, "Alice");
      orch.enqueue(7, "Bob");
      orch.enqueue(8, "Bob");
      await new Promise((r) => setImmediate(r));

      const capped = orch.shuffleQueue();
      expect(capped).toHaveLength(7);
      let maxRun = 1;
      let curRun = 1;
      for (let i = 1; i < capped.length; i++) {
        if (capped[i].added_by === capped[i - 1].added_by) {
          curRun++;
          maxRun = Math.max(maxRun, curRun);
        } else {
          curRun = 1;
        }
      }
      expect(maxRun).toBeLessThanOrEqual(2);
      // Bob must appear by position 3 (i.e. index <= 2) instead of waiting behind all 5 cached songs
      expect(capped.slice(0, 3).some((x) => x.added_by === "Bob")).toBe(true);

      // Re-creating orchestrator on the same DB with existing queue auto-plays on start()
      orch.stop();
      const wp2 = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp2.start();
      const orch2 = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp2 as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );
      expect(orch2.getCurrentSong()).toBeNull();
      orch2.start();
      await new Promise((r) => setImmediate(r));
      expect(orch2.getCurrentSong()?.id).toBe(capped[0].song.id);
      orch2.stop();

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clamps video_lead in [0, 4], updates player state, and resets on loadFile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ktv-video-lead-"));
    try {
      const db = openInMemoryDb();
      for (const i of [1, 2]) {
        const f = join(dir, `song${i}.mp4`);
        writeFileSync(f, "mp4");
        db.prepare(
          "INSERT INTO songs (title, artist, pinyin, cloud_path, cached, local_path, vocal_channel) VALUES (?, ?, ?, ?, 1, ?, ?)",
        ).run(`MV${i}`, `歌手${i}`, `mv${i}`, `online://yt/mv${i}`, f, "L");
      }
      const wp = new WebPlayerController({ vocalChannelDefault: "L" });
      await wp.start();
      const downloads = Object.assign(new EventEmitter(), {
        enqueue: vi.fn(),
        start: vi.fn(),
        getTasks: () => [],
      });
      const orch = new Orchestrator(
        db,
        downloads as unknown as DownloadManager,
        wp as unknown as MpvController,
        dir,
        { prefetchAhead: 1, pollIntervalMs: 500, baiduRoot: "/baidu", idleFiller: false },
      );

      orch.enqueue(1, "Alice");
      orch.enqueue(2, "Bob");
      await new Promise((r) => setImmediate(r));

      const app = Fastify();
      await registerControlRoutes(app, orch, wp as unknown as MpvController, db, "web");

      const setRes = await app.inject({
        method: "POST",
        url: "/api/control/video-lead",
        payload: { video_lead: 1.5 },
      });
      expect(setRes.statusCode).toBe(200);
      expect(setRes.json()).toEqual({ ok: true, video_lead: 1.5 });

      const deltaRes = await app.inject({
        method: "POST",
        url: "/api/control/video-lead",
        payload: { delta: 3 },
      });
      expect(deltaRes.statusCode).toBe(200);
      expect(deltaRes.json()).toEqual({ ok: true, video_lead: 4 });

      const playerRes = await app.inject({ method: "GET", url: "/api/player" });
      expect(playerRes.statusCode).toBe(200);
      expect(playerRes.json().video_lead).toBe(4);

      // Skipping to the next song triggers loadFile() which resets video_lead to 0
      const skipRes = await app.inject({ method: "POST", url: "/api/control/skip" });
      expect(skipRes.statusCode).toBe(200);
      await new Promise((r) => setImmediate(r));
      const playerAfterSkip = await app.inject({ method: "GET", url: "/api/player" });
      expect(playerAfterSkip.statusCode).toBe(200);
      expect(playerAfterSkip.json().video_lead).toBe(0);

      orch.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
