import { createReadStream, existsSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db, Song } from "../db.ts";
import { parseCloudPath, watchUrlFor, resolveDirectUrl, type OnlineConfig } from "../online-source.ts";

function serveLocalRangeFile(
  req: FastifyRequest,
  rep: FastifyReply,
  filePath: string,
  contentType: string,
) {
  const st = statSync(filePath);
  const total = st.size;
  const range = req.headers.range;

  rep.header("Accept-Ranges", "bytes");
  rep.header("Content-Type", contentType);
  rep.header("Cache-Control", "no-store");

  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (start >= total || start > end) {
        rep.code(416);
        rep.header("Content-Range", `bytes */${total}`);
        return rep.send();
      }
      rep.code(206);
      rep.header("Content-Range", `bytes ${start}-${end}/${total}`);
      rep.header("Content-Length", String(end - start + 1));
      return rep.send(createReadStream(filePath, { start, end }));
    }
  }

  rep.code(200);
  rep.header("Content-Length", String(total));
  return rep.send(createReadStream(filePath));
}

/**
 * Same-origin media streaming endpoint for the embedded web KTV player.
 * Serves locally cached MP4 files with HTTP 206 Range seeking, AI-separated
 * pure instrumental AAC files at `/api/stream/:id/inst`, or proxies
 * resolved YouTube CDN streams so <video> + Web Audio API run without CORS issues.
 */
export async function registerStreamRoutes(
  fastify: FastifyInstance,
  db: Db,
  onlineCfg: OnlineConfig,
  resolveLibraryUrl?: (cloudPath: string) => Promise<string>,
): Promise<void> {
  fastify.get<{ Params: { id: string } }>(
    "/api/stream/:id/inst",
    async (req, rep) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return rep.code(400).send({ error: "invalid song id" });
      }
      const song = db
        .prepare("SELECT ai_inst_path FROM songs WHERE id = ?")
        .get(id) as Pick<Song, "ai_inst_path"> | undefined;
      if (!song?.ai_inst_path || !existsSync(song.ai_inst_path)) {
        return rep.code(404).send({ error: "no ai instrumental for song" });
      }
      return serveLocalRangeFile(req, rep, song.ai_inst_path, "audio/mp4");
    },
  );

  fastify.get<{ Params: { id: string } }>(
    "/api/stream/:id",
    async (req, rep) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return rep.code(400).send({ error: "invalid song id" });
      }
      const song = db
        .prepare("SELECT * FROM songs WHERE id = ?")
        .get(id) as Song | undefined;
      if (!song) {
        return rep.code(404).send({ error: "song not found" });
      }

      // 1. Local cached MP4 / video file (zero-latency range seek)
      if (song.cached && song.local_path && existsSync(song.local_path)) {
        const ext = song.local_path.toLowerCase().endsWith(".webm")
          ? "video/webm"
          : song.local_path.toLowerCase().endsWith(".mkv")
            ? "video/x-matroska"
            : "video/mp4";
        return serveLocalRangeFile(req, rep, song.local_path, ext);
      }

      // 2. Remote URL (YouTube / OpenList) proxied same-origin
      let upstreamUrl: string | null = null;
      const parsedOnline = parseCloudPath(song.cloud_path);
      if (parsedOnline) {
        upstreamUrl = await resolveDirectUrl(
          onlineCfg,
          watchUrlFor(parsedOnline.source, parsedOnline.videoId),
        );
      } else if (song.cloud_path.startsWith("openlist://") && resolveLibraryUrl) {
        upstreamUrl = await resolveLibraryUrl(song.cloud_path);
      }

      if (!upstreamUrl) {
        return rep.code(404).send({ error: "no playable source for song" });
      }

      const headers: Record<string, string> = {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      };
      if (parsedOnline?.source === "bili") {
        headers.Referer = "https://www.bilibili.com/";
      }
      if (req.headers.range) headers.Range = req.headers.range;

      const ac = new AbortController();
      req.raw.on("close", () => ac.abort());

      const upstream = await fetch(upstreamUrl, {
        method: req.method === "HEAD" ? "HEAD" : "GET",
        headers,
        signal: ac.signal,
      });
      if (!upstream.ok && upstream.status !== 206) {
        return rep.code(502).send({ error: `upstream status ${upstream.status}` });
      }

      rep.code(upstream.status);
      for (const h of [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
      ]) {
        const val = upstream.headers.get(h);
        if (val) rep.header(h, val);
      }
      if (!upstream.headers.get("accept-ranges")) {
        rep.header("Accept-Ranges", "bytes");
      }
      rep.header("Cache-Control", "no-store");

      if (!upstream.body) return rep.send();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return rep.send(Readable.fromWeb(upstream.body as any));
    },
  );
}
