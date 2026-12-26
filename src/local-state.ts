import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { VAULT_DIR } from "./auth.js";
import type { Memory } from "./types.js";

/**
 * What this computer keeps for itself, outside the vault, so it is never synced:
 * - index.db: the search index. Rebuilt from the Markdown files whenever it is missing.
 * - state.db: access counters and the change log. These can't be rebuilt.
 * - lock.db: always empty. See lock.ts.
 */

const INDEX_VERSION = 2;
const INDEX_SCHEMA = `
  CREATE TABLE memories (
    doc INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    stamp TEXT NOT NULL,
    meta TEXT NOT NULL
  );
  CREATE TABLE postings (
    term TEXT NOT NULL,
    field TEXT NOT NULL,
    doc INTEGER NOT NULL,
    PRIMARY KEY (term, field, doc)
  ) WITHOUT ROWID;
  CREATE INDEX postings_doc ON postings (doc);
  CREATE TABLE unreadable (
    path TEXT PRIMARY KEY,
    stamp TEXT NOT NULL,
    reason TEXT NOT NULL
  );
`;

const STATE_VERSION = 1;
const STATE_SCHEMA = `
  CREATE TABLE access (
    id TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    last_accessed_at TEXT
  );
  CREATE TABLE changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    action TEXT NOT NULL,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT,
    content TEXT NOT NULL
  );
  CREATE INDEX changes_id ON changes (id);
`;

type SqliteModule = typeof import("node:sqlite");
let sqlite: SqliteModule | null = null;

export function loadSqlite(): SqliteModule {
  if (sqlite) return sqlite;
  // Node 22 and 24 print an "experimental" warning, which would show up in every command
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String(warning).includes("SQLite")) {
      (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
    }
  }) as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite") as SqliteModule;
    return sqlite;
  } catch {
    throw new Error(`Elefante needs Node.js 22.13 or later (this is ${process.version})`);
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Also for a path that doesn't exist yet, so that it has the same name before and after. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** The folder for the current vault. Each vault folder on this computer has its own. */
export function stateDir(): string {
  const base = process.env.ELEFANTE_STATE_DIR ?? join(homedir(), ".elefante", "state");
  const vault = realPath(resolve(VAULT_DIR));
  const hash = createHash("sha256").update(vault).digest("hex").slice(0, 12);
  return join(base, `${basename(vault)}-${hash}`);
}

const connections = new Map<string, DatabaseSync>();

function open(file: string, version: number, schema: string, disposable: boolean): DatabaseSync {
  const path = join(stateDir(), file);
  const existing = connections.get(path);
  if (existing) return existing;

  mkdirSync(stateDir(), { recursive: true, mode: 0o700 }); // it holds the text of memories
  const db = new (loadSqlite().DatabaseSync)(path);
  try {
    db.exec("PRAGMA busy_timeout = 30000"); // another process may be building the index
    useWal(db);
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA cache_size = -65536"); // 64 MB at most
    transaction(db, () => {
      const { user_version: found } = db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (found === version) return;
      if (found !== 0) {
        if (!disposable) throw new Error(`${path} was written by another version of Elefante`);
        db.exec("DROP TABLE IF EXISTS postings; DROP TABLE IF EXISTS memories; DROP TABLE IF EXISTS unreadable;");
      }
      db.exec(schema);
      db.exec(`PRAGMA user_version = ${version}`);
    });
  } catch (err) {
    db.close();
    throw err;
  }
  connections.set(path, db);
  return db;
}

/** SQLite doesn't wait for this one when several processes open a new database at once. */
function useWal(db: DatabaseSync): void {
  for (let attempt = 1; ; attempt++) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (err) {
      const busy = ((err as { errcode?: number }).errcode ?? 0) % 256 === 5; // SQLITE_BUSY
      if (!busy || attempt === 200) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.random() * 40);
    }
  }
}

/** For reads made of several queries, so another process can't change the data in between. */
export function snapshot<T>(db: DatabaseSync, fn: () => T): T {
  return transaction(db, fn, "DEFERRED");
}

export function transaction<T>(db: DatabaseSync, fn: () => T, mode = "IMMEDIATE"): T {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite had already ended it
    }
    throw err;
  }
}

export function closeLocalState(): void {
  for (const db of connections.values()) db.close();
  connections.clear();
}

// --- Index ---

function isDamaged(err: unknown): boolean {
  const code = (err as { errcode?: number }).errcode;
  return code !== undefined && [11, 26].includes(code & 0xff); // SQLITE_CORRUPT, SQLITE_NOTADB
}

/** Runs `fn` on the index. A damaged index is thrown away and `fn` runs again on an empty one. */
export function withIndex<T>(fn: (db: DatabaseSync) => T): T {
  const run = () => fn(open("index.db", INDEX_VERSION, INDEX_SCHEMA, true));
  try {
    return run();
  } catch (err) {
    if (!isDamaged(err)) throw err;
    const path = join(stateDir(), "index.db");
    connections.get(path)?.close();
    connections.delete(path);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
    return run();
  }
}

// --- Counters and change log ---

/**
 * Counters and the log are a side record: a problem with them is reported on stderr, but
 * must not make a search fail, or a save that did reach the vault.
 */
function withState<T>(fallback: T, fn: (db: DatabaseSync) => T): T {
  try {
    return fn(open("state.db", STATE_VERSION, STATE_SCHEMA, false));
  } catch (err) {
    console.error(
      `Elefante could not use its local history: ${err instanceof Error ? err.message : err}. ` +
        `Memories are safe. If this keeps happening, move ${join(stateDir(), "state.db")} away.`
    );
    return fallback;
  }
}

export interface Access {
  access_count: number;
  last_accessed_at: string | null;
}

export function readAccess(): Map<string, Access> {
  return withState(new Map(), (db) => {
    const rows = db.prepare("SELECT id, count, last_accessed_at FROM access").all() as unknown as {
      id: string;
      count: number;
      last_accessed_at: string | null;
    }[];
    return new Map(rows.map((r) => [r.id, { access_count: r.count, last_accessed_at: r.last_accessed_at }]));
  });
}

export function readAccessOf(id: string): Access | null {
  return withState(null, (db) => {
    const row = db
      .prepare("SELECT count AS access_count, last_accessed_at FROM access WHERE id = ?")
      .get(id) as unknown as Access | undefined;
    return row ? { ...row } : null;
  });
}

/** Counts one access. `memory` carries the count so far, which may come from an older file. */
export function recordAccess(memory: Pick<Memory, "id" | "access_count">): void {
  withState(undefined, (db) => {
    db.prepare(
      `INSERT INTO access (id, count, last_accessed_at) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET count = count + 1, last_accessed_at = excluded.last_accessed_at`
    ).run(memory.id, memory.access_count + 1, new Date().toISOString());
  });
}

/** Files up to v0.1 carry counters. Keeps them here, because saving the file drops them. */
export function keepAccess(id: string, access: Access): void {
  if (access.access_count === 0 && access.last_accessed_at === null) return;
  withState(undefined, (db) => {
    db.prepare("INSERT OR IGNORE INTO access (id, count, last_accessed_at) VALUES (?, ?, ?)").run(
      id,
      access.access_count,
      access.last_accessed_at
    );
  });
}

export function forgetAccess(id: string): void {
  withState(undefined, (db) => {
    db.prepare("DELETE FROM access WHERE id = ?").run(id);
  });
}

export interface Change {
  seq: number;
  at: string;
  action: "create" | "update" | "delete";
  id: string;
  type: string;
  name: string | null;
  /** The whole file after a create or update, or as it was before a delete. */
  content: string;
}

export function recordChange(
  action: Change["action"],
  memory: Pick<Memory, "id" | "type"> & { name: string | null },
  content: string
): void {
  withState(undefined, (db) => {
    db.prepare("INSERT INTO changes (at, action, id, type, name, content) VALUES (?, ?, ?, ?, ?, ?)").run(
      new Date().toISOString(),
      action,
      memory.id,
      memory.type,
      memory.name,
      content
    );
  });
}

/** The changes saved through Elefante on this computer, oldest first. Throws if unreadable. */
export function listChanges(options: { id?: string; limit?: number } = {}): Change[] {
  const db = open("state.db", STATE_VERSION, STATE_SCHEMA, false);
  const rows = db
    .prepare("SELECT * FROM changes WHERE ? IS NULL OR id = ? ORDER BY seq DESC LIMIT ?")
    .all(options.id ?? null, options.id ?? null, options.limit ?? -1) as unknown as Change[];
  return rows.map((r) => ({ ...r })).reverse();
}
