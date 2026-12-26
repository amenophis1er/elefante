import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadSqlite, stateDir } from "./local-state.js";

const DEFAULT_WAIT_MS = 30_000;

let lastInLine: Promise<unknown> = Promise.resolve();

export class VaultBusyError extends Error {}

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
export function withVaultLock<T>(fn: () => Promise<T>): Promise<T> {
  const waitMs = Number(process.env.ELEFANTE_LOCK_WAIT_MS) || DEFAULT_WAIT_MS;
  return withLockOn("lock.db", waitMs, fn, (seconds) =>
    new VaultBusyError(
      `The vault is busy: another Elefante process has been using it for ${seconds} seconds. ` +
        "Nothing was changed. Try again in a moment."
    )
  );
}

/** One process at a time sends to the remote. The others can go on saving meanwhile. */
export function withPushLock<T>(waitMs: number, fn: () => Promise<T>): Promise<T> {
  return withLockOn("push.db", waitMs, fn, () => new Error("Another Elefante process is still sending changes to the Git remote"));
}

/**
 * One setup at a time. It takes the vault's lock several times, and another setup in between
 * would take it for an interrupted one, and undo it.
 */
export function withSetupLock<T>(fn: () => Promise<T>): Promise<T> {
  return withLockOn("setup.db", 120_000, fn, () =>
    new VaultBusyError("Another setup is still setting up this vault. Try again when it is done.")
  );
}

/** One installation at a time in `folder`, which all vaults of a user share. */
export function withInstallLock<T>(folder: string, fn: () => Promise<T>): Promise<T> {
  return withLockOn("install.db", 120_000, fn, () => new Error("Another setup is still installing Elefante for your agents. Try again when it is done."), folder);
}

async function withLockOn<T>(
  file: string,
  waitMs: number,
  fn: () => Promise<T>,
  busy: (seconds: number) => Error,
  folder = stateDir()
): Promise<T> {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Opened each time, in case the folder was deleted and another process made a new one
  const db = new (loadSqlite().DatabaseSync)(join(folder, file));
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        break;
      } catch (err) {
        if (((err as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw err; // SQLITE_BUSY
        if (Date.now() >= deadline) throw busy(Math.round(waitMs / 1000));
      }
      await sleep(10 + Math.random() * 40);
    }
    return await fn();
  } finally {
    db.close(); // also releases the lock
  }
}
