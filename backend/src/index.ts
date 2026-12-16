import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { resolve } from "node:path";
import QRCode from "qrcode";
import { formatHttpUrl, getLanIps, getLocalMdnsHost, startMdnsAlias } from "./lan-info.ts";

import { loadConfig, projectRoot } from "./config.ts";
import { openDb, backfillYears } from "./db.ts";
import { OpenListClient } from "./openlist-client.ts";
import { spawnOpenList, waitForOpenList } from "./openlist-spawner.ts";
import type { OpenListProcess } from "./openlist-spawner.ts";
import { MpvController } from "./mpv-controller.ts";
import { WebPlayerController } from "./web-player-controller.ts";
import { Orchestrator } from "./queue-orchestrator.ts";
import { Scanner } from "./scanner.ts";
import { DownloadManager } from "./download-manager.ts";
import { registerSongsRoutes } from "./api/songs.ts";
import { registerQueueRoutes } from "./api/queue.ts";
import { registerOnlineRoutes } from "./api/online.ts";
import { registerStreamRoutes } from "./api/stream.ts";
import { OnlineCacheManager } from "./online-cache.ts";
import {
  resolveDirectUrl as resolveOnlineDirectUrl,
  parseCloudPath as parseOnlineCloudPath,
  watchUrlFor as onlineWatchUrl,
} from "./online-source.ts";
import { registerControlRoutes } from "./api/control.ts";
import { registerAdminRoutes } from "./api/admin.ts";
import { startQrFloater, type FloaterHandle } from "./qr-floater.ts";
import { registerWs } from "./ws.ts";
import { registerRoomAccess } from "./room-access.ts";

async function main() {
  const root = projectRoot();
  const config = loadConfig(root);

  mkdirSync(config.library_path, { recursive: true });

  const dbPath = resolve(root, "data", "ktv.db");
  const db = openDb(dbPath);

  // Backfill artist_pinyin for rows that pre-date the column. The migration
  // sets the column to '' by default — fill from the JS pinyin lib so old
  // libraries work with the new artist-pinyin search without needing a rescan.
  const stale = db
    .prepare(
      "SELECT id, artist FROM songs WHERE artist_pinyin = '' AND artist != ''",
    )
    .all() as Array<{ id: number; artist: string }>;
  if (stale.length > 0) {
    const { toPinyinInitials } = await import("./pinyin.ts");
    const upd = db.prepare("UPDATE songs SET artist_pinyin = ? WHERE id = ?");
    for (const row of stale) {
      upd.run(toPinyinInitials(row.artist), row.id);
    }
    console.log(`[main] backfilled artist_pinyin for ${stale.length} songs`);
  }

  // Year extraction for songs that pre-date the year_int column. Sentinel
  // rows (-1) get parsed once; subsequent boots see only newly-inserted
  // rows so this stays cheap.
  const ybf = backfillYears(db);
  if (ybf.scanned > 0) {
    console.log(`[main] backfilled year_int for ${ybf.scanned} songs`);
  }

  // --- OpenList subprocess --------------------------------------------------

  const openlistUrl = config.openlist.base_url?.replace(/\/$/, "") ?? `http://localhost:${config.openlist.port}`;
  let openlistProc: OpenListProcess | null = null;
  if (config.openlist.auto_spawn) {
    if (existsSync(config.openlist.binary_path)) {
      openlistProc = spawnOpenList({
        binaryPath: config.openlist.binary_path,
        dataDir: config.openlist.data_dir,
        port: config.openlist.port,
      });
      try {
        await waitForOpenList(openlistUrl, 30_000);
        console.log("[main] openlist is up");
      } catch (err) {
        console.warn("[main] openlist readiness timeout; continuing anyway:", err);
      }
    } else {
      console.warn(
        `[main] openlist binary not at ${config.openlist.binary_path} — run \`npm run fetch:openlist\`. skipping auto-spawn.`,
      );
    }
  }

  const openlist = new OpenListClient({
    baseUrl: openlistUrl,
    token: config.openlist.api_token,
    username: config.openlist.username,
    password: config.openlist.password,
  });

  // --- QR for the on-TV overlay ---------------------------------------------

  /** Escape WiFi-QR special chars per the standard: \ ; , : " all need a
   * leading backslash so SSIDs and passwords with these survive parsing. */
  function escapeWifi(s: string): string {
    return s.replace(/([\\;,:"])/g, "\\$1");
  }
  function wifiQrPayload(opts: {
    ssid: string;
    password: string;
    security: "WPA" | "WEP" | "nopass";
    hidden: boolean;
  }): string {
    return (
      "WIFI:" +
      `S:${escapeWifi(opts.ssid)};` +
      `T:${opts.security};` +
      (opts.security === "nopass"
        ? ""
        : `P:${escapeWifi(opts.password)};`) +
      `H:${opts.hidden ? "true" : "false"};;`
    );
  }

  let qrPath: string | null = null;
  let qrWifiPath: string | null = null;
  if (config.mpv.qr_overlay) {
    try {
      const dataDir = resolve(root, "data");
      mkdirSync(dataDir, { recursive: true });
      qrPath = resolve(dataDir, "qr.png");
      const lan = primaryLanIp();
      const url = config.room.public_url || formatHttpUrl(lan ?? "localhost", config.http_port);
      const png = await QRCode.toBuffer(url, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 160,
        color: { dark: "#000000", light: "#ffffff" },
      });
      writeFileSync(qrPath, png);
      console.log(`[main] QR for ${url} written to ${qrPath}`);

      // Optional WiFi QR — only if SSID configured.
      if (config.wifi.ssid && !config.room.public_url) {
        qrWifiPath = resolve(dataDir, "qr-wifi.png");
        const wifiPng = await QRCode.toBuffer(wifiQrPayload(config.wifi), {
          errorCorrectionLevel: "M",
          margin: 2,
          width: 240,
          color: { dark: "#000000", light: "#ffffff" },
        });
        writeFileSync(qrWifiPath, wifiPng);
        console.log(
          `[main] WiFi QR for SSID="${config.wifi.ssid}" written to ${qrWifiPath}`,
        );
      }
    } catch (err) {
      console.warn("[main] QR generation failed; overlay disabled:", err);
      qrPath = null;
      qrWifiPath = null;
    }
  }

  // --- mpv ------------------------------------------------------------------

  // In-video QR overlays drawn directly onto the MV (top-right = point-song
  // URL, top-left = WiFi). Visible over fullscreen and on AirPlay/HDMI mirror.
  const qrOverlays: Array<{
    path: string;
    corner: "top-left" | "top-right" | "bottom-left" | "bottom-right";
  }> = [];
  if (qrPath) qrOverlays.push({ path: qrPath, corner: "top-right" });
  if (qrWifiPath) qrOverlays.push({ path: qrWifiPath, corner: "top-left" });

  const mpv: MpvController | WebPlayerController =
    config.playback_mode === "web"
      ? new WebPlayerController({
          vocalChannelDefault: config.vocal_channel_default,
        })
      : new MpvController({
          vocalChannelDefault: config.vocal_channel_default,
          binaryPath: config.mpv.binary_path || undefined,
          fullscreen: config.mpv.fullscreen,
          qrOverlays,
        });

  try {
    await mpv.start();
    if (config.playback_mode === "web") {
      console.log("[player] web-embedded mode active (no external mpv window)");
    }
  } catch (err) {
    console.warn(
      `[main] player failed to start (will retry on first playback attempt):`,
      err,
    );
  }

  // --- Always-on-top "sticker" QR windows (Windows only) -------------------
  //
  // Two independent floaters: the KTV URL QR sits in the configured corner
  // (default top-right). When a WiFi QR exists too, a second floater spawns
  // in the OPPOSITE horizontal corner so the two never overlap regardless
  // of screen size.

  const oppositeHorizontal = (
    c: "top-right" | "top-left" | "bottom-right" | "bottom-left",
  ) =>
    ({
      "top-right": "top-left",
      "top-left": "top-right",
      "bottom-right": "bottom-left",
      "bottom-left": "bottom-right",
    }[c] as typeof c);

  const qrFloaters: FloaterHandle[] = [];
  if (config.playback_mode === "mpv" && config.qr_floater.enabled && qrPath) {
    const scriptName =
      process.platform === "darwin" ? "qr-floater.swift" : "qr-floater.ps1";
    const scriptPath = resolve(root, "scripts", scriptName);
    const urlFloater = startQrFloater({
      imagePath: qrPath,
      corner: config.qr_floater.corner,
      size: config.qr_floater.size,
      margin: config.qr_floater.margin,
      scriptPath,
      label: "扫码点歌",
      labelColor: "#be185d",
    });
    if (urlFloater) qrFloaters.push(urlFloater);
    if (qrWifiPath) {
      const wifiFloater = startQrFloater({
        imagePath: qrWifiPath,
        corner: oppositeHorizontal(config.qr_floater.corner),
        size: config.qr_floater.size,
        margin: config.qr_floater.margin,
        scriptPath,
        label: "连 WiFi",
        labelColor: "#0e7490",
      });
      if (wifiFloater) qrFloaters.push(wifiFloater);
    }
  }

  // --- Download manager (BDUSS-direct) -------------------------------------

  if (!config.baidu.bduss) {
    console.warn(
      "[main] config.baidu.bduss is empty — auto-download via BDUSS will not work. " +
        "Set it in config.json or BDUSS env var.",
    );
  }
  const downloads = new DownloadManager({
    db,
    bduss: process.env.BDUSS || config.baidu.bduss,
    stoken: process.env.STOKEN || config.baidu.stoken,
    libraryPath: config.library_path,
    concurrency: config.baidu.concurrency,
    requestDelayMs: config.baidu.request_delay_ms,
    resolveLibraryUrl: (cloudPath) => openlist.playbackUrl(cloudPath.slice("openlist://".length)),
  });

  // --- Orchestrator ---------------------------------------------------------

  const orchestrator = new Orchestrator(
    db,
    downloads,
    mpv as MpvController,
    config.library_path,
    {
      prefetchAhead: config.scheduler.prefetch_ahead,
      pollIntervalMs: config.scheduler.poll_interval_ms,
      baiduRoot: config.baidu_root,
      idleFiller: config.idle_filler,
      resolveLibraryUrl: (cloudPath) => openlist.playbackUrl(cloudPath.slice("openlist://".length)),
      resolveOnlineUrl: async (cloudPath: string) => {
        const parsed = parseOnlineCloudPath(cloudPath);
        if (!parsed) throw new Error(`not an online cloud_path: ${cloudPath}`);
        return resolveOnlineDirectUrl(
          config.online,
          onlineWatchUrl(parsed.source, parsed.videoId),
        );
      },
    },
  );

  const scanner = new Scanner(db, openlist, config.openlist.root ?? config.baidu_root);

  // --- HTTP server ----------------------------------------------------------

  const fastify = Fastify({
    logger: {
      level: "info",
      // Drop hostname/pid from every log line. On Chinese Windows the OS
      // hostname is multi-byte UTF-8 ("我的机") and cmd's default GBK code
      // page renders it as garbage. We don't need either field.
      base: undefined,
    },
  });
  registerRoomAccess(fastify, config.room, config.http_port);

  // Be lenient about empty JSON bodies on POST: many of our control endpoints
  // (skip, replay, toggle-vocal, queue/:id/top, import-local) take no payload,
  // and our web client sends application/json without a body for those.
  fastify.removeContentTypeParser("application/json");
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      if (typeof body !== "string" || body.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  await fastify.register(fastifyWebsocket);

  // Serve built web UI if present
  const webDist = resolve(root, "web", "dist");
  if (existsSync(webDist)) {
    await fastify.register(fastifyStatic, {
      root: webDist,
      prefix: "/",
      wildcard: true,
      setHeaders: (res, pathName) => {
        if (pathName.endsWith("index.html")) {
          res.header("Cache-Control", "no-store");
        }
      },
    });
    // SPA fallback (never return index.html for missing JS/CSS/API assets)
    fastify.setNotFoundHandler(async (req, rep) => {
      if (
        req.url.startsWith("/api") ||
        req.url === "/ws" ||
        req.url.startsWith("/assets/")
      ) {
        return rep.code(404).send({ error: "not found" });
      }
      rep.header("Cache-Control", "no-store");
      return rep.sendFile("index.html");
    });
  } else {
    fastify.get("/", async () => ({
      ok: true,
      message: "KTV backend running. Web UI not yet built.",
      build_command: "npm run build:web",
    }));
  }

  const onlineCache = new OnlineCacheManager(db, config.library_path, config.online);
  onlineCache.on("cached", () => {
    orchestrator.emit("queue.updated");
  });
  await registerSongsRoutes(fastify, db, config.library_path);
  await registerQueueRoutes(fastify, orchestrator);
  await registerOnlineRoutes(fastify, db, orchestrator, config.online, onlineCache);
  await registerControlRoutes(fastify, orchestrator, mpv, db, config.playback_mode);
  await registerStreamRoutes(
    fastify,
    db,
    config.online,
    (cloudPath) => openlist.playbackUrl(cloudPath.slice("openlist://".length)),
  );
  // Static serve cached portraits (data/portraits/<sha>.{jpg,png,...}).
  // Wikidata/Wikipedia images are CC-BY/CC-BY-SA — attribution lives on the
  // /api/artists rows, not in the file response, but the file itself is fine
  // to serve directly.
  const portraitsDir = resolve(root, "data", "portraits");
  mkdirSync(portraitsDir, { recursive: true });
  await fastify.register(fastifyStatic, {
    root: portraitsDir,
    prefix: "/portraits/",
    decorateReply: false,
    wildcard: false,
  });

  // Admin events: portrait fetcher progress is broadcast via WS.
  const adminEvents = new (await import("node:events")).EventEmitter();

  await registerAdminRoutes(
    fastify,
    scanner,
    openlist,
    config.http_port,
    () => openlistProc?.getInitialPassword() ?? null,
    db,
    config.library_path,
    root,
    adminEvents as Parameters<typeof registerAdminRoutes>[8],
    downloads,
    {
      bduss: process.env.BDUSS || config.baidu.bduss,
      stoken: process.env.STOKEN || config.baidu.stoken,
    },
    {
      ssid: config.wifi.ssid,
      password: config.wifi.password,
      security: config.wifi.security,
      hidden: config.wifi.hidden,
    },
    config.room.public_url,
  );
  await registerWs(fastify, orchestrator, adminEvents, downloads, mpv);

  fastify.get("/api/meta", async () => ({
    room_name: config.room_name,
  }));

  fastify.get("/api/health", async () => {
    const songCount = (
      db.prepare("SELECT COUNT(*) AS c FROM songs").get() as { c: number }
    ).c;
    const cachedCount = (
      db
        .prepare("SELECT COUNT(*) AS c FROM songs WHERE cached = 1")
        .get() as { c: number }
    ).c;
    return {
      ok: true,
      playback_mode: config.playback_mode,
      openlist_up: await openlist.ping(),
      openlist_admin_url: openlistUrl,
      mpv_ready: mpv.isReady(),
      library_path: config.library_path,
      db_songs: songCount,
      db_cached: cachedCount,
    };
  });

  let stopMdnsAlias: (() => void) | null = null;
  try {
    await fastify.listen({ port: config.http_port, host: config.http_host ?? (config.room.public_url ? "127.0.0.1" : "0.0.0.0") });
    orchestrator.start();
    const lan = getLanIps();
    const lanAccessEnabled = config.http_host === "0.0.0.0" || (!config.http_host && !config.room.public_url);
    if (lanAccessEnabled && lan.length) {
      stopMdnsAlias = startMdnsAlias("ktv.local", config.http_port, lan[0]);
    }
    const mdnsHost = getLocalMdnsHost();
    console.log("");
    console.log("================================================");
    console.log("  KTV is up.");
    console.log(`    local:       ${formatHttpUrl("localhost", config.http_port)}`);
    if (config.room.public_url) console.log(`    room:        ${config.room.public_url} (HTTPS tunnel required)`);
    if (lanAccessEnabled) {
      if (lan.length) {
        console.log(`    LAN (IP):    ${formatHttpUrl(lan[0], config.http_port)}`);
      }
      if (mdnsHost) {
        console.log(`    LAN (.local): ${formatHttpUrl(mdnsHost, config.http_port)}`);
        console.log(`    LAN TV大屏:   ${formatHttpUrl(mdnsHost, config.http_port)}/tv`);
      }
    }
    console.log(`    admin:       ${formatHttpUrl("localhost", config.http_port)}/admin`);
    console.log(`    OpenList:    ${openlistUrl}`);
    const pw = openlistProc?.getInitialPassword();
    if (pw) {
      console.log(`    OpenList initial admin password: ${pw}`);
    }
    console.log(`    library:     ${config.library_path}`);
    console.log("================================================");
    console.log("");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE" && config.http_port === 80 && platform() === "darwin") {
      console.error(
        "\n[main] 80 端口当前被占用（通常是 macOS 自带 Apache httpd 正在运行）。\n" +
          "请先在终端执行一次：\n" +
          "  sudo apachectl stop && sudo launchctl unload -w /System/Library/LaunchDaemons/org.apache.httpd.plist\n" +
          "然后再重新运行 npm start。\n",
      );
    }
    stopMdnsAlias?.();
    console.error(err);
    process.exit(1);
  }

  // Optional: walk library_path on every boot. Off by default — for big
  // NAS-mounted libraries, stat'ing 25k+ files on each restart is slow.
  // The DB sticks across restarts; new files show up after the user
  // clicks the "扫本地目录" button on /library.
  if (config.auto_scan_on_startup) {
    setTimeout(() => {
      void (async () => {
        try {
          const { importLocalLibrary } = await import("./local-importer.ts");
          const before = (
            db.prepare("SELECT COUNT(*) AS c FROM songs").get() as {
              c: number;
            }
          ).c;
          const r = await importLocalLibrary(db, config.library_path, (p) =>
            adminEvents.emit("import.progress", p),
          );
          const after = (
            db.prepare("SELECT COUNT(*) AS c FROM songs").get() as {
              c: number;
            }
          ).c;
          const added = after - before;
          if (added > 0 || r.scanned > 0) {
            console.log(
              `[startup-import] scanned ${r.scanned} files, +${added} new (now ${after} in db)`,
            );
          }
        } catch (err) {
          console.warn("[startup-import] failed:", err);
        }
      })();
    }, 5000);
  }

  // Graceful shutdown
  const shutdown = async () => {
    console.log("\n[main] shutting down ...");
    stopMdnsAlias?.();
    orchestrator.stop();
    downloads.abortAll();
    for (const f of qrFloaters) {
      try {
        f.stop();
      } catch {
        /* ignore */
      }
    }
    try {
      await mpv.shutdown();
    } catch {
      /* ignore */
    }
    try {
      await fastify.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function primaryLanIp(): string | null {
  return getLanIps()[0] ?? null;
}

// Last-ditch crash visibility. Without these handlers, an unhandled
// rejection from any fire-and-forget background task would silently kill
// the process with no stack trace in the user's terminal.
process.on("uncaughtException", (err, origin) => {
  console.error(`\n[uncaughtException] origin=${origin}\n`, err);
});
process.on("unhandledRejection", (reason, p) => {
  console.error("\n[unhandledRejection]\n", reason, "\nat:", p);
});

main().catch((err) => {
  console.error("[main] fatal:", err);
  process.exit(1);
});
