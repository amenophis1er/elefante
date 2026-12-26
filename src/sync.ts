import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseFrontmatter } from "./frontmatter.js";
import { keepAccess } from "./local-state.js";
import { inLine, withPushLock, withVaultLock } from "./lock.js";
import type { SyncResult } from "./types.js";
import {
  commit,
  deleteVaultFile,
  findGitProblem,
  getConfig,
  getGitStatus,
  git,
  gitPaths,
  gitSucceeds,
  isRebasing,
  readVaultBytes,
  readVaultFile,
  usesGit,
  vaultFileExists,
  writeVaultFile,
  type GitStatus,
} from "./vault.js";

// Every function here works on a vault without Git too, where there is nothing to do.

/** A sync must not run in the middle of a save, in this process or another. */
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  return inLine(() => withVaultLock(fn));
}

// --- Leftovers of v0.1, which kept its index and access counters in the vault ---

const GENERATED_FILES = ["index/manifest.json", "index/search.json", "index/.gitkeep"];

async function removeGeneratedIndex(): Promise<void> {
  const tracked = await gitPaths(["ls-files", "-z", "--", ...GENERATED_FILES]);
  if (tracked.length === 0) return;
  await git(["rm", "-q", "-f", "--", ...tracked]);
  await git(["commit", "-m", "Remove the generated index from the vault", "--", ...tracked]);
}

interface FileContent {
  /** Everything but the access counters, to compare two versions of a memory. */
  essence: string;
  access_count: number;
  last_accessed_at: string | null;
}

function readContent(text: string): FileContent | null {
  try {
    const { data, body } = parseFrontmatter(text);
    const { access_count, last_accessed_at, ...rest } = data;
    const fields = Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      essence: JSON.stringify([fields, body.trim()]),
      access_count: Number(access_count) || 0,
      last_accessed_at: last_accessed_at ? String(last_accessed_at) : null,
    };
  } catch {
    return null;
  }
}

function memoryId(path: string): string | null {
  return /^memories\/[^/]+\/(mem_[^/]+)\.md$/.exec(path)?.[1] ?? null;
}

/** v0.1 changed the counters inside memory files on every search, and often never committed them. */
async function undoCounterChanges(status: GitStatus): Promise<void> {
  for (const path of status.changed) {
    const id = memoryId(path);
    if (!id || !vaultFileExists(path)) continue;
    const changed = readContent(readVaultFile(path));
    const saved = readContent(await git(["show", `:${path}`]).catch(() => ""));
    if (!changed || !saved || changed.essence !== saved.essence) continue;
    if (changed.access_count <= saved.access_count) continue; // v0.1 only counted up
    keepAccess(id, changed);
    await git(["checkout", "-q", "--", path]);
  }
}

// --- Pull ---

/** Commits files edited by hand: they are part of the vault, and Git won't rebase around them. */
async function commitManualEdits(status: GitStatus): Promise<void> {
  const added = status.untracked.filter(
    (path) => /^(memories|profiles|\.elefante)\/(.*\.md|.*\.ya?ml|(.*\/)?\.gitkeep)$/.test(path) && vaultFileExists(path)
  );
  if (status.changed.length + added.length === 0) return;
  await git(["add", "-u"]);
  // In parts, because the system limits how long a command can be
  for (let i = 0; i < added.length; i += 1000) await git(["add", "--", ...added.slice(i, i + 1000)]);
  if (await gitSucceeds(["diff", "--cached", "--quiet"])) return;
  await git(["commit", "-q", "-m", "edit: changes made outside Elefante"]);
}

/** The versions in a conflict: 1 = common ancestor, 2 = the remote's, 3 = this device's. */
async function readStages(path: string): Promise<(string | null)[]> {
  const entries = await gitPaths(["ls-files", "--unmerged", "-z", "--", path]);
  return Promise.all(
    [1, 2, 3].map((stage) => {
      const entry = entries.map((e) => e.split(/[ \t]/)).find((fields) => fields[2] === String(stage));
      // Only a missing stage means "deleted". A failure to read one must stop everything.
      return entry ? git(["cat-file", "blob", entry[1]]) : null;
    })
  );
}

/** What Git writes to a conflicted file, apart from the labels on the markers. */
async function mergedText(stages: (string | null)[]): Promise<string> {
  const [base, remote, local] = stages;
  // Deleted on one side: there is nothing to mix, so Git leaves the other version as it was
  if (remote === null || local === null) return (remote ?? local)!;

  const dir = mkdtempSync(join(tmpdir(), "elefante-merge-"));
  try {
    const paths = [remote, base ?? "", local].map((text, i) => {
      const path = join(dir, String(i));
      writeFileSync(path, text);
      return path;
    });
    return await git(["merge-file", "-p", ...paths]).catch((err: { code?: unknown; stdout?: string }) => {
      // The exit code is the number of conflicts, or 255 for a failure
      if (typeof err.code === "number" && err.code < 128) return err.stdout ?? "";
      throw err;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether someone has started to resolve the conflict by hand. */
async function isEdited(path: string, stages: (string | null)[]): Promise<boolean> {
  if (!vaultFileExists(path)) return true;
  const normalize = (text: string) => text.replace(/\r\n/g, "\n").replace(/^(<{7}|\|{7}|>{7}) .*$/gm, "$1");
  return normalize(readVaultFile(path)) !== normalize(await mergedText(stages));
}

/**
 * Settles a conflict that isn't about what a memory says: the generated index, or versions
 * that differ only in access counters. Returns false when a person has to decide, or when
 * `mayBeEdited` and a person has already begun to.
 */
async function resolveConflict(path: string, mayBeEdited: boolean): Promise<boolean> {
  if (GENERATED_FILES.includes(path)) {
    await git(["rm", "-q", "-f", "--", path]);
    return true;
  }
  if (!memoryId(path)) return false;

  const stages = await readStages(path);
  if (mayBeEdited && (await isEdited(path, stages))) return false;
  const [base, remote, local] = stages;
  const essence = (text: string | null) => (text === null ? "deleted" : (readContent(text)?.essence ?? text));

  let keep: "--ours" | "--theirs";
  if (essence(local) === essence(remote) || essence(local) === essence(base)) keep = "--ours";
  else if (essence(remote) === essence(base)) keep = "--theirs";
  else return false;

  if ((keep === "--ours" ? remote : local) === null) {
    await git(["rm", "-q", "-f", "--", path]);
  } else {
    await git(["checkout", "-q", keep, "--", path]);
    await git(["add", "--", path]);
  }
  return true;
}

/**
 * Carries a stopped rebase through to the end. Returns the files that need a person, if any.
 * A rebase that was `leftOpen` may hold someone's work, but only where it stopped.
 */
async function finishRebase(leftOpen: boolean): Promise<string[]> {
  for (let mayBeEdited = leftOpen; isRebasing(); mayBeEdited = false) {
    const conflicts: string[] = [];
    for (const path of (await getGitStatus()).conflicts) {
      if (!(await resolveConflict(path, mayBeEdited))) conflicts.push(path);
    }
    if (conflicts.length > 0) return conflicts;

    const before = await git(["rev-parse", "HEAD"]);
    const step = await git(["rebase", "--continue"]).then(() => null, (err: unknown) => err);
    if (step === null) continue;
    // It also fails when the next commit conflicts, which the next round looks at
    if ((await getGitStatus()).conflicts.length === 0 && before === (await git(["rev-parse", "HEAD"]))) throw step;
  }
  return [];
}

function messageOf(err: unknown): string {
  const stderr = (err as { stderr?: string }).stderr?.trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}

const HOW_TO_RESOLVE =
  "To fix it, open the vault folder in a terminal, run `git pull --rebase`, edit the files, " +
  "then run `git add` on them and `git rebase --continue`.";

async function findRemote(branch: string): Promise<string | null> {
  const remotes = (await git(["remote"])).split("\n").filter(Boolean);
  if (remotes.length <= 1) return remotes[0] ?? null;
  const configured = await git(["config", `branch.${branch}.remote`]).then((out) => out.trim(), () => "");
  if (remotes.includes(configured)) return configured;
  return remotes.includes("origin") ? "origin" : remotes[0];
}

// A remote that doesn't answer can't take forever. Someone waits for a save, while a sync
// may have a lot to bring in or send.
const SAVE_LIMIT_MS = 15_000;
const SYNC_LIMIT_MS = 60_000;

const fetchFrom = (remote: string, limitMs: number) => git(["fetch", "-q", remote], limitMs).then(() => {});

const collided = (err: unknown) => messageOf(err).includes("cannot lock ref");

/** Another process can be sending or fetching at the same time. That doesn't mean we are offline. */
async function fetchAgain(remote: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchFrom(remote, SAVE_LIMIT_MS);
    } catch (err) {
      if (!collided(err) || attempt === 10) throw err;
      await sleep(50 + Math.random() * 100);
    }
  }
}

/**
 * Fetches without holding the lock, since that only adds to what Git knows about the remote.
 * Returns how it went, or null when it is better done under the lock.
 */
async function fetchAhead(limitMs: number): Promise<(() => Promise<void>) | null> {
  try {
    if (!usesGit() || isRebasing()) return null;
    const { branch } = await getGitStatus();
    const remote = branch && (await findRemote(branch));
    if (!remote) return null;
    try {
      await fetchFrom(remote, limitMs);
      return async () => {};
    } catch (err) {
      if (collided(err)) return null; // another process is fetching too
      return () => Promise.reject(err);
    }
  } catch {
    return null;
  }
}

/**
 * Brings in the remote's changes. "offline" leaves the vault usable; "conflict" and "error"
 * mean that saving would only add to the problem.
 */
async function pullNow(fetched: (() => Promise<void>) | null = null): Promise<SyncResult> {
  if (!usesGit()) return { status: "ok", message: "This vault is only on this computer" };
  try {
    let status = await getGitStatus();
    if (isRebasing()) {
      // v0.1 could leave the vault like this, and then kept committing on top of it
      await undoCounterChanges(status);
      const conflicts = await finishRebase(true);
      if (conflicts.length > 0) {
        return {
          status: "conflict",
          message:
            `A Git rebase was left unfinished in the vault, with conflicts in ${conflicts.join(", ")}. ` +
            "Edit these files, then run `git add` on them and `git rebase --continue` in the vault folder.",
        };
      }
      status = await getGitStatus();
    }
    const problem = findGitProblem(status);
    if (problem || status.branch === null) return { status: "error", message: `The vault can't sync: ${problem}` };

    if (status.changed.length > 0) {
      await undoCounterChanges(status);
      status = await getGitStatus();
    }
    if (status.hasCommits) await removeGeneratedIndex();
    await commitManualEdits(status);

    const remote = await findRemote(status.branch!);
    if (!remote) return { status: "ok", message: "No Git remote is set up, so there is nothing to sync with" };
    try {
      await (fetched ? fetched() : fetchAgain(remote));
    } catch (err) {
      return { status: "offline", message: messageOf(err) };
    }
    status = await getGitStatus();
    if (status.behind === null) {
      // The remote was added by hand, so Git wasn't told that this branch belongs to one there
      const upstream = `${remote}/${status.branch}`;
      if (await gitSucceeds(["rev-parse", "--verify", "-q", `refs/remotes/${upstream}`])) {
        await git(["branch", "-q", `--set-upstream-to=${upstream}`]);
        status = await getGitStatus();
      }
    }
    if (!status.behind) {
      return { status: "ok", message: "Already up to date" };
    }

    try {
      await git(["rebase", "-q", "@{u}"]);
    } catch (err) {
      if (!isRebasing()) return { status: "error", message: messageOf(err) };
      let conflicts: string[];
      try {
        conflicts = await finishRebase(false);
      } catch (finishErr) {
        await git(["rebase", "--abort"]);
        return { status: "error", message: messageOf(finishErr) };
      }
      if (conflicts.length > 0) {
        await git(["rebase", "--abort"]);
        return {
          status: "conflict",
          message: `Changed both here and on another device: ${conflicts.join(", ")}. ${HOW_TO_RESOLVE}`,
        };
      }
    }
    await removeGeneratedIndex(); // a device still on v0.1 may have added it again
    return { status: "ok", message: "Pulled latest changes" };
  } catch (err) {
    return { status: "error", message: messageOf(err) };
  }
}

// --- Push ---

/** Call this without the vault's lock: a slow remote must not stop other processes from saving. */
async function push(limitMs: number): Promise<void> {
  const hasWork = async () => {
    if (!usesGit()) return null;
    const { branch, ahead } = await getGitStatus();
    // "Nothing to send" would be wrong: the branch is only away while another process pulls
    if (branch === null || isRebasing()) throw new Error("Another process is updating the vault");
    const remote = ahead !== 0 && (await findRemote(branch));
    return remote ? { remote, isNew: ahead === null } : null;
  };
  if (!(await hasWork())) return;
  await withPushLock(limitMs, async () => {
    const work = await hasWork(); // the process that had the lock may have sent this too
    if (work) await git(work.isNew ? ["push", "-q", "-u", work.remote, "HEAD"] : ["push", "-q"], limitMs);
  });
}

// --- Batched commits ---

const pendingFiles = new Set<string>();
let pendingMessages: string[] = [];
let batchTimer: ReturnType<typeof setTimeout> | null = null;
let batchFailed = false;

function scheduleBatch(): void {
  if (batchTimer) return;
  const windowMs = Math.max(getConfig().sync.batch_window_ms ?? 5000, 1000);
  batchTimer = setTimeout(() => {
    batchTimer = null;
    flushBatch().catch(() => {});
  }, windowMs);
  batchTimer.unref();
}

/** Throws when a commit would be lost, for example because no branch is checked out. */
async function requireHealthyGit(): Promise<void> {
  const problem = usesGit() ? findGitProblem(await getGitStatus()) : null;
  if (problem) throw new Error(`The vault can't sync: ${problem}`);
}

async function commitPending(): Promise<void> {
  if (batchTimer) clearTimeout(batchTimer);
  batchTimer = null;
  if (pendingFiles.size === 0) return;
  const message = pendingMessages.length === 1 ? pendingMessages[0] : `batch: ${pendingMessages.join("; ")}`;
  try {
    if (usesGit() && isRebasing()) {
      const repaired = await pullNow();
      if (repaired.status === "conflict") throw new Error(repaired.message);
    }
    await requireHealthyGit();
    await commit(message, [...pendingFiles]);
  } catch (err) {
    batchFailed = true; // kept, so the next save or sync tries again
    throw err;
  }
  batchFailed = false;
  pendingFiles.clear();
  pendingMessages = [];
}

// --- Public operations ---

export async function flushBatch(): Promise<void> {
  let committed = false;
  await inLine(async () => {
    if (pendingFiles.size === 0) return;
    await withVaultLock(commitPending);
    committed = true;
  });
  if (committed) await push(SAVE_LIMIT_MS).catch(() => {}); // the background sync retries
}

/** Never throws: a vault that is busy or can't sync can still be read. */
export async function pull(limitMs = SAVE_LIMIT_MS): Promise<SyncResult> {
  const fetched = await fetchAhead(limitMs);
  return withLock(async () => {
    await commitPending();
    return pullNow(fetched);
  }).catch((err) => ({ status: "error", message: messageOf(err) }));
}

/** Pull, then push. */
export async function sync(): Promise<SyncResult> {
  let result = await pull(SYNC_LIMIT_MS);
  if (result.status !== "ok") return result;
  try {
    await push(SYNC_LIMIT_MS);
  } catch {
    // Another device may have pushed in between
    result = await pull(SYNC_LIMIT_MS);
    if (result.status !== "ok") return result;
    try {
      await push(SYNC_LIMIT_MS);
    } catch (err) {
      return { status: "offline", message: messageOf(err) };
    }
  }
  return result;
}

export interface Save<T> {
  result: T;
  message: string;
  /** The new content of each file, or null to delete it. */
  files: Record<string, string | null>;
  /** Called once the save can no longer fail. */
  onSaved?: () => void;
}

/**
 * Changes the files. Returns a function that puts back what was there, and returns a warning
 * when it can't.
 */
function writeFiles(files: Save<unknown>["files"]): () => string {
  const before: [string, Buffer | null][] = [];
  const set = (path: string, content: string | Buffer | null) =>
    content === null ? deleteVaultFile(path) : writeVaultFile(path, content);
  // Deletions come last, so a memory that moves is never without a file
  const deletionsLast = <C>(entries: [string, C | null][]) =>
    [...entries].sort(([, a], [, b]) => Number(a === null) - Number(b === null));
  const undo = () => {
    const lost: string[] = [];
    for (const [path, content] of deletionsLast(before)) {
      if (content === null && lost.length > 0) continue; // it may be the only copy left
      try {
        set(path, content);
      } catch {
        // A file that can't be written may never have changed
        const now = readVaultBytes(path);
        if (content === null ? now !== null : !now?.equals(content)) lost.push(path);
      }
    }
    return lost.length > 0 ? ` These files could not be put back: ${lost.join(", ")}. Any new version was kept.` : "";
  };
  try {
    for (const [path, content] of deletionsLast(Object.entries(files))) {
      const old = readVaultBytes(path);
      before.push([path, old]);
      set(path, content);
    }
  } catch (err) {
    const warning = undo();
    throw warning ? new Error(`${messageOf(err)}.${warning}`) : err;
  }
  return undo;
}

/**
 * Runs a save: brings the vault up to date, asks `prepare` what to change, then writes and
 * commits it. When this throws, the vault is as it was before, so trying again is safe.
 * `prepare` returns null when there turned out to be nothing to save.
 */
export async function saveToVault<T>(
  prepare: () => Save<T> | null
): Promise<T | null> {
  const batching = () => pendingFiles.size > 0 && !batchFailed && !isRebasing();
  const { result, send } = await inLine(async () => {
    const fetched = batching() ? null : await fetchAhead(SAVE_LIMIT_MS);
    return withVaultLock(() => saveNow(prepare, batching(), fetched));
  });
  if (send) await push(SAVE_LIMIT_MS).catch(() => {}); // the next sync retries
  return result;
}

async function saveNow<T>(
  prepare: () => Save<T> | null,
  batching: boolean,
  fetched: (() => Promise<void>) | null
): Promise<{ result: T | null; send: boolean }> {
  let online = true;
  if (batching) {
    await requireHealthyGit();
  } else {
    await commitPending();
    const pulled = await pullNow(fetched);
    if (pulled.status === "conflict" || pulled.status === "error") {
      throw new Error(`Nothing was saved, because the vault can't sync. ${pulled.message}`);
    }
    online = pulled.status !== "offline";
  }

  const save = prepare();
  if (!save) return { result: null, send: false };
  const paths = Object.keys(save.files);
  const batched = usesGit() && getConfig().sync.commit_strategy === "batched";

  const undo = writeFiles(save.files);
  if (usesGit() && !batched) {
    try {
      await commit(save.message, paths);
    } catch (err) {
      const warning = undo();
      await git(["reset", "-q", "--", ...paths]).catch(() => {}); // it may have been staged already
      throw new Error(`${warning ? "The save failed" : "Nothing was saved"}, because Git could not commit it. ${messageOf(err)}${warning}`);
    }
  }
  save.onSaved?.();

  if (batched) {
    for (const path of paths) pendingFiles.add(path);
    pendingMessages.push(save.message);
    scheduleBatch();
  }
  return { result: save.result, send: online && !batched };
}
