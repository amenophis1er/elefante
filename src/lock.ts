import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadSqlite, stateDir } from "./local-state.js";

const DEFAULT_WAIT_MS = 30_000;

let lastInLine: Promise<unknown> = Promise.resolve();

/** One operation at a time in this process. */
export function inLine<T>(fn: () => Promise<T>): Promise<T> {
  const result = lastInLine.then(fn);
  lastInLine = result.catch(() => {});
  return result;
}

/**
 * One operation at a time on this vault, whichever process it runs in: each agent session has
 * its own MCP server. SQLite holds the lock, on an empty database, because the operating
 * system then releases it when a process ends in any way. A lock file would stay behind.
 */
export async function withVaultLock<T>(fn: () => Promise<T>): Promise<T> {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  // Opened each time, in case the folder was deleted and another process made a new one
  const db = new (loadSqlite().DatabaseSync)(join(stateDir(), "lock.db"));
  try {
    const waitMs = Number(process.env.ELEFANTE_LOCK_WAIT_MS) || DEFAULT_WAIT_MS;
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        break;
      } catch (err) {
        if (((err as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw err; // SQLITE_BUSY
        if (Date.now() >= deadline) {
          throw new Error(
            `The vault is busy: another Elefante process has been using it for ${Math.round(waitMs / 1000)} seconds. ` +
              "Nothing was changed. Try again in a moment."
          );
        }
      }
      await sleep(10 + Math.random() * 40);
    }
    return await fn();
  } finally {
    db.close(); // also releases the lock
  }
}
