import type { FastifyInstance, FastifyRequest } from "fastify";
import type { EventEmitter } from "node:events";
import type { Orchestrator } from "./queue-orchestrator.ts";
import type { DownloadManager, DownloadTask as MgrTask } from "./download-manager.ts";

type WsMessage =
  | { type: "player.error"; payload: { song_id: number; message: string } }
  | { type: "queue.updated" }
  | { type: "download.progress"; payload: unknown }
  | { type: "player.state"; payload: unknown }
  | { type: "player.reaction"; payload: unknown }
  | { type: "player.danmaku"; payload: unknown }
  | { type: "player.score"; payload: unknown }
  | { type: "ai.progress"; payload: unknown }
  | { type: "ai.ready"; payload: unknown }
  | { type: "ai.status"; payload: unknown }
  | { type: "lyrics.state"; payload: unknown }
  | { type: "web.command"; payload: unknown }
  | { type: "portrait.progress"; payload: unknown }
  | { type: "scan.progress"; payload: unknown }
  | { type: "import.progress"; payload: unknown }
  | { type: "baidu-scan.progress"; payload: unknown }
  | { type: "organize.progress"; payload: unknown }
  | { type: "downloads.task"; payload: MgrTask }
  | {
      type: "downloads.snapshot";
      payload: { tasks: MgrTask[]; counts: Record<string, number> };
    };

// @fastify/websocket v10+ passes the WebSocket itself as the first argument
// (older versions wrapped it in `{ socket }`). The minimal shape we need:
type WsLike = {
  readyState: number;
  send: (data: string) => void;
  on: (event: string, cb: (...a: unknown[]) => void) => void;
  close: (code?: number) => void;
};

export async function registerWs(
  fastify: FastifyInstance,
  orchestrator: Orchestrator,
  adminEvents?: EventEmitter,
  downloads?: DownloadManager,
  playerEvents?: EventEmitter,
): Promise<void> {
  const clients = new Set<WsLike>();
  const admins = new Set<WsLike>();

  const broadcast = (msg: WsMessage) => {
    const payload = JSON.stringify(msg);
    for (const sock of clients) {
      if (!admins.has(sock) && !["queue.updated", "download.progress", "player.state", "player.error", "player.reaction", "player.danmaku", "player.score", "ai.progress", "ai.ready", "ai.status", "lyrics.state", "web.command"].includes(msg.type)) continue;
      try {
        if (sock.readyState === 1) sock.send(payload);
      } catch {
        /* ignore broken sockets */
      }
    }
  };

  orchestrator.on("queue.updated", () => broadcast({ type: "queue.updated" }));
  orchestrator.on("player.error", (payload) => broadcast({ type: "player.error", payload }));
  orchestrator.on("download.progress", (task) =>
    broadcast({ type: "download.progress", payload: task }),
  );
  orchestrator.on("player.state", (state) =>
    broadcast({ type: "player.state", payload: state }),
  );
  orchestrator.on("player.reaction", (reaction) =>
    broadcast({ type: "player.reaction", payload: reaction }),
  );
  orchestrator.on("player.danmaku", (danmaku) =>
    broadcast({ type: "player.danmaku", payload: danmaku }),
  );
  orchestrator.on("player.score", (score) =>
    broadcast({ type: "player.score", payload: score }),
  );
  orchestrator.on("ai.progress", (p) =>
    broadcast({ type: "ai.progress", payload: p }),
  );
  orchestrator.on("ai.ready", (r) =>
    broadcast({ type: "ai.ready", payload: r }),
  );
  orchestrator.on("ai.status", (s) =>
    broadcast({ type: "ai.status", payload: s }),
  );
  orchestrator.on("lyrics.state", (l) =>
    broadcast({ type: "lyrics.state", payload: l }),
  );
  playerEvents?.on("web.command", (cmd) =>
    broadcast({ type: "web.command", payload: cmd }),
  );
  adminEvents?.on("portrait.progress", (p) =>
    broadcast({ type: "portrait.progress", payload: p }),
  );
  adminEvents?.on("scan.progress", (p) =>
    broadcast({ type: "scan.progress", payload: p }),
  );
  adminEvents?.on("import.progress", (p) =>
    broadcast({ type: "import.progress", payload: p }),
  );
  adminEvents?.on("baidu-scan.progress", (p) =>
    broadcast({ type: "baidu-scan.progress", payload: p }),
  );
  adminEvents?.on("organize.progress", (p) =>
    broadcast({ type: "organize.progress", payload: p }),
  );

  if (downloads) {
    const relayTask = (t: MgrTask) =>
      broadcast({ type: "downloads.task", payload: t });
    for (const ev of [
      "task_added",
      "task_started",
      "task_progress",
      "task_done",
      "task_failed",
      "task_skipped",
    ]) {
      downloads.on(ev, relayTask);
    }
  }

  const wsHandler = (sock: WsLike, req: FastifyRequest) => {
    clients.add(sock);
    if (req.roomRole !== "guest") admins.add(sock);
    const expiry = req.roomExpiresAt ? setTimeout(() => sock.close(1008), Math.max(1, req.roomExpiresAt - Date.now())) : null;
    const cleanup = () => { clients.delete(sock); admins.delete(sock); if (expiry) clearTimeout(expiry); };
    sock.on("close", cleanup);
    sock.on("error", cleanup);
    // Initial sync: tell the client to refresh queue + ship the current
    // download manager snapshot so the UI doesn't have to round-trip.
    try {
      sock.send(JSON.stringify({ type: "queue.updated" }));
      if (downloads && admins.has(sock)) {
        sock.send(
          JSON.stringify({
            type: "downloads.snapshot",
            payload: {
              tasks: downloads.getTasks(),
              counts: downloads.getCounts(),
            },
          } satisfies WsMessage),
        );
      }
    } catch {
      /* ignore */
    }
  };

  // @fastify/websocket options aren't part of the base Fastify route types.
  (fastify.get as unknown as (
    path: string,
    opts: { websocket: boolean },
    handler: typeof wsHandler,
  ) => void)("/ws", { websocket: true }, wsHandler);
}
