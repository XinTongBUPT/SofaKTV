import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { mkdirSync } from "node:fs";

// Vite 5 mishandles `import ... from "node:sqlite"` (strips the scheme and
// then can't find bare "sqlite"). Fall back to CommonJS require — node:sqlite
// is a built-in since Node 22 (stable in 24+).
const nodeRequire = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { DatabaseSync } = nodeRequire("node:sqlite") as {
  DatabaseSync: new (path: string) => DatabaseSyncInstance;
};

type DatabaseSyncInstance = {
  exec: (sql: string) => void;
  prepare: (sql: string) => StatementSyncInstance;
  close: () => void;
};
type StatementSyncInstance = {
  run: (
    ...params: Array<string | number | bigint | Buffer | null>
  ) => { changes: number; lastInsertRowid: number | bigint };
  get: (
    ...params: Array<string | number | bigint | Buffer | null>
  ) => Record<string, unknown> | undefined;
  all: (
    ...params: Array<string | number | bigint | Buffer | null>
  ) => Array<Record<string, unknown>>;
};

/**
 * We use Node 22+ built-in node:sqlite (stable in Node 24).
 * No native compilation, no build tools required.
 */

export type Song = {
  id: number;
  title: string;
  artist: string;
  lang: string | null;
  genre: string | null;
  pinyin: string;
  cloud_path: string;
  size_bytes: number | null;
  cached: 0 | 1;
  local_path: string | null;
  vocal_channel: "L" | "R";
  audio_layout?: "unknown" | "stereo" | "dual-L" | "dual-R";
  ai_inst_path?: string | null;
  last_played_at: number | null;
  play_count: number;
};

export type QueueItem = {
  id: number;
  song_id: number;
  position: number;
  added_by: string | null;
  added_at: number;
};

export type DownloadTask = {
  id: number;
  song_id: number;
  openlist_task_id: string | null;
  status: "pending" | "downloading" | "done" | "failed";
  progress: number;
  speed_bps: number | null;
  eta_seconds: number | null;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
};

// Two-stage schema: first create the tables, then run idempotent migrations
// (ALTER TABLE) so a fresh DB and a pre-existing DB both end up with the same
// columns, THEN create the indexes — the indexes can reference columns that
// were only added by a migration.
const TABLES = `
CREATE TABLE IF NOT EXISTS songs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  lang TEXT,
  genre TEXT,
  pinyin TEXT NOT NULL,
  cloud_path TEXT NOT NULL UNIQUE,
  size_bytes INTEGER,
  cached INTEGER NOT NULL DEFAULT 0,
  local_path TEXT,
  vocal_channel TEXT NOT NULL DEFAULT 'L',
  last_played_at INTEGER,
  play_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  added_by TEXT,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS download_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  openlist_task_id TEXT,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  speed_bps INTEGER,
  eta_seconds INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS artist_portraits (
  artist TEXT PRIMARY KEY,
  status TEXT NOT NULL,           -- 'ok' | 'missed'
  rel_path TEXT,                  -- e.g. portraits/<sha1>.jpg, relative to project root
  source TEXT,                    -- 'wikidata' | 'wikipedia-zh' | 'wikipedia-en' | ...
  license TEXT,
  attribution TEXT,
  source_url TEXT,
  fetched_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  sender TEXT,
  song_id INTEGER,
  song_title TEXT,
  page TEXT,
  created_at INTEGER NOT NULL
);
`;

const MIGRATIONS: Array<{ name: string; sql: string }> = [
  {
    name: "add artist_pinyin",
    sql: "ALTER TABLE songs ADD COLUMN artist_pinyin TEXT NOT NULL DEFAULT ''",
  },
  {
    name: "add year_int",
    // Extracted year (1900..2099) from the title, cached for cheap
    // server-side sort. Sentinel:
    //   -1 = not yet parsed (backfill on next boot)
    //    0 = parsed; no year present in title
    //   >0 = real year
    sql: "ALTER TABLE songs ADD COLUMN year_int INTEGER NOT NULL DEFAULT -1",
  },
  {
    name: "add last_seen_at",
    // Set by the Baidu scanner on every UPSERT. After a scan finishes,
    // baidu-scope rows whose last_seen_at is older than the scan's
    // start are pruned (= the file no longer exists on Baidu). Local
    // rows ignore this column entirely. Default NULL = "never seen by
    // this mechanism" so existing rows aren't accidentally pruned.
    sql: "ALTER TABLE songs ADD COLUMN last_seen_at INTEGER",
  },
  {
    name: "add audio_layout",
    // 'unknown' | 'stereo' | 'dual-L' | 'dual-R' — auto-detected by FFmpeg probe.
    sql: "ALTER TABLE songs ADD COLUMN audio_layout TEXT NOT NULL DEFAULT 'unknown'",
  },
  {
    name: "add ai_inst_path",
    // Path to AI-separated pure instrumental AAC (.inst.m4a) when generated.
    sql: "ALTER TABLE songs ADD COLUMN ai_inst_path TEXT",
  },
];

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_songs_pinyin ON songs(pinyin);
CREATE INDEX IF NOT EXISTS idx_songs_artist_pinyin ON songs(artist_pinyin);
CREATE INDEX IF NOT EXISTS idx_songs_artist ON songs(artist);
CREATE INDEX IF NOT EXISTS idx_songs_cached ON songs(cached);
CREATE INDEX IF NOT EXISTS idx_songs_year ON songs(year_int);
CREATE INDEX IF NOT EXISTS idx_queue_position ON queue(position);
CREATE INDEX IF NOT EXISTS idx_dl_status ON download_tasks(status);
CREATE INDEX IF NOT EXISTS idx_dl_song ON download_tasks(song_id);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at);
`;

export type Db = DatabaseSyncInstance;

function applyMigrations(db: Db) {
  for (const m of MIGRATIONS) {
    try {
      db.exec(m.sql);
    } catch (err) {
      // SQLite throws on ADD COLUMN when the column already exists; that's
      // expected for an already-migrated DB. Anything else we surface.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) {
        console.warn(`[db] migration "${m.name}" skipped: ${msg}`);
      }
    }
  }
}

/**
 * Pull the first 4-digit substring in 1900..2099 from a title. Used by
 * the importers / scanner to populate songs.year_int at INSERT time.
 * Returns 0 if none found.
 */
export function extractYear(title: string | null): number {
  if (!title) return 0;
  const m = title.match(/(19|20)\d{2}/);
  return m ? parseInt(m[0], 10) : 0;
}

/**
 * Walk titles whose year_int sentinel is still -1, extract any
 * 1900..2099 substring and write it back. After this runs, year_int is
 * either a real year (>0) or 0 ("parsed; none found"). Newly inserted
 * songs from the importers fill this in directly, so this is mostly a
 * one-shot for libraries that pre-date the column.
 */
export function backfillYears(db: Db): { scanned: number } {
  const rows = db
    .prepare("SELECT id, title FROM songs WHERE year_int = -1")
    .all() as Array<{ id: number; title: string }>;
  if (rows.length === 0) return { scanned: 0 };
  const update = db.prepare("UPDATE songs SET year_int = ? WHERE id = ?");
  withTransaction(db, () => {
    for (const r of rows) update.run(extractYear(r.title), r.id);
  });
  return { scanned: rows.length };
}

export function openDb(filePath: string): Db {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  const db = new DatabaseSync(resolve(filePath));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(TABLES);
  applyMigrations(db);
  db.exec(INDEXES);
  return db;
}

/** Open an in-memory DB; used by tests. */
export function openInMemoryDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(TABLES);
  applyMigrations(db);
  db.exec(INDEXES);
  return db;
}

/**
 * Run a set of statements in a single transaction. node:sqlite does not expose
 * a convenience `.transaction()` like better-sqlite3, so we implement it here.
 * Throws if the function throws — caller sees original exception.
 */
export function withTransaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
