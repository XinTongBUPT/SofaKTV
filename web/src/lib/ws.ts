import { ref } from "vue";

export type ManagerTask = {
  id: number;
  cloud_path: string;
  artist: string;
  title: string;
  size_bytes: number | null;
  state: "queued" | "downloading" | "done" | "failed" | "skipped";
  bytesWritten: number;
  bytesTotal: number | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
};

export type BaiduScanProgress = {
  phase: "listing" | "indexing" | "done" | "failed";
  current_dir: string | null;
  dirs: number;
  inserted: number;
  updated: number;
  skipped: number;
  pruned?: number;
  error?: string | null;
};

export type WsMessage =
  | { type: "player.error"; payload: { song_id: number; message: string } }
  | { type: "queue.updated" }
  | { type: "download.progress"; payload: unknown }
  | { type: "player.state"; payload: unknown }
  | {
      type: "player.reaction";
      payload: {
        kind: string;
        emoji: string;
        label: string;
        sender?: string | null;
        ts: number;
      };
    }
  | {
      type: "player.danmaku";
      payload: {
        text: string;
        sender?: string | null;
        color: string;
        ts: number;
      };
    }
  | {
      type: "player.score";
      payload: {
        song_id: number;
        title: string;
        singer: string | null;
        score: number;
        rank: "SSS" | "SS" | "S";
        comment: string;
        ts: number;
      };
    }
  | { type: "ai.progress"; payload: { song_id: number; progress: number } }
  | { type: "ai.ready"; payload: { song_id: number; ai_inst_path: string } }
  | {
      type: "ai.status";
      payload: {
        available: boolean;
        active_song_id: number | null;
        active_progress: number;
        queued_song_ids: number[];
        ready_count: number;
      };
    }
  | {
      type: "lyrics.state";
      payload: {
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
      };
    }
  | { type: "web.command"; payload: unknown }
  | { type: "portrait.progress"; payload: unknown }
  | { type: "scan.progress"; payload: unknown }
  | { type: "import.progress"; payload: unknown }
  | { type: "organize.progress"; payload: unknown }
  | { type: "baidu-scan.progress"; payload: BaiduScanProgress }
  | { type: "downloads.task"; payload: ManagerTask }
  | {
      type: "downloads.snapshot";
      payload: { tasks: ManagerTask[]; counts: Record<string, number> };
    };

export const wsStatus = ref<"connecting" | "open" | "closed">("connecting");

type Listener = (msg: WsMessage) => void;
const listeners = new Set<Listener>();

export function onWs(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let sock: WebSocket | null = null;
let retry = 0;

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/ws`;
  sock = new WebSocket(url);
  wsStatus.value = "connecting";
  sock.onopen = () => {
    wsStatus.value = "open";
    retry = 0;
  };
  sock.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as WsMessage;
      for (const fn of listeners) fn(msg);
    } catch (e) {
      console.error("[ws] parse failed", e);
    }
  };
  sock.onclose = async () => {
    wsStatus.value = "closed";
    try {
      const session = await fetch("/api/session").then((r) => r.json());
      if (session.enabled && !session.role) { location.reload(); return; }
    } catch { /* Offline: reconnect with backoff below. */ }
    const delay = Math.min(10_000, 500 * 2 ** retry);
    retry++;
    setTimeout(connect, delay);
  };
  sock.onerror = () => {
    sock?.close();
  };
}

export function startWs() {
  if (!sock) connect();
}
