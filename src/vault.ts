import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import type { SyncResult, VaultConfig } from "./types.js";
import { DEFAULT_VAULT_CONFIG } from "./types.js";
import { VAULT_DIR } from "./auth.js";

const exec = promisify(execFile);

function git(args: string[], cwd?: string) {
  return exec("git", args, { cwd: cwd ?? VAULT_DIR });
}

export function isInitialized(): boolean {
  return existsSync(join(VAULT_DIR, ".git"));
}

export async function init(repoUrl: string): Promise<void> {
  if (isInitialized()) {
    throw new Error(`Vault already initialized at ${VAULT_DIR}`);
  }

  mkdirSync(dirname(VAULT_DIR), { recursive: true });
  await exec("git", ["clone", "--", repoUrl, VAULT_DIR]);

  // Ensure vault structure exists
  const dirs = [
    "memories/user",
    "memories/feedback",
    "memories/project",
    "memories/reference",
    "profiles",
    "index",
    ".elefante",
  ];
  for (const dir of dirs) {
    mkdirSync(join(VAULT_DIR, dir), { recursive: true });
  }

  // Write default config if not present
  const configPath = join(VAULT_DIR, ".elefante", "config.yaml");
  if (!existsSync(configPath)) {
    writeFileSync(configPath, YAML.stringify(DEFAULT_VAULT_CONFIG));
  }

  // Write .gitkeep files so empty dirs are tracked
  for (const dir of dirs) {
    const keepFile = join(VAULT_DIR, dir, ".gitkeep");
    if (!existsSync(keepFile)) {
      writeFileSync(keepFile, "");
    }
  }

  await git(["add", "."]);
  await git(["diff", "--cached", "--quiet"]).catch(async () => {
    await git(["commit", "-m", "Initialize elefante vault"]);
    await git(["push"]).catch(() => {
      // Push may fail if remote is empty, that's ok
    });
  });
}

export function getConfig(): VaultConfig {
  const configPath = join(VAULT_DIR, ".elefante", "config.yaml");
  if (!existsSync(configPath)) {
    return DEFAULT_VAULT_CONFIG;
  }
  const raw = readFileSync(configPath, "utf-8");
  const parsed = YAML.parse(raw) ?? {};
  return {
    ...DEFAULT_VAULT_CONFIG,
    ...parsed,
    index: { ...DEFAULT_VAULT_CONFIG.index, ...parsed.index },
    memory: { ...DEFAULT_VAULT_CONFIG.memory, ...parsed.memory },
    sync: { ...DEFAULT_VAULT_CONFIG.sync, ...parsed.sync },
  };
}

function safePath(relativePath: string): string {
  const full = resolve(VAULT_DIR, relativePath);
  const fromVault = relative(resolve(VAULT_DIR), full);
  if (fromVault === ".." || fromVault.startsWith(`..${sep}`) || isAbsolute(fromVault)) {
    throw new Error(`Path traversal denied: ${relativePath}`);
  }
  return full;
}

export function readVaultFile(relativePath: string): string {
  return readFileSync(safePath(relativePath), "utf-8");
}

export function writeVaultFile(relativePath: string, content: string): void {
  const fullPath = safePath(relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

export function deleteVaultFile(relativePath: string): void {
  const fullPath = safePath(relativePath);
  if (existsSync(fullPath)) {
    rmSync(fullPath);
  }
}

export function vaultFileExists(relativePath: string): boolean {
  return existsSync(safePath(relativePath));
}

export async function commit(message: string, files: string[]): Promise<void> {
  await git(["add", "--", ...files]);
  await git(["commit", "-m", message]);
}

export async function push(): Promise<void> {
  await git(["push"]);
}


export async function pull(): Promise<SyncResult> {
  try {
    await git(["pull", "--rebase"]);
    return { status: "ok", message: "Pulled latest changes" };
  } catch (err: unknown) {
    const stderr = (err as { stderr?: string }).stderr ?? "";
    const message = stderr || (err instanceof Error ? err.message : String(err));
    if (message.includes("CONFLICT")) {
      return { status: "conflict", message };
    }
    return { status: "error", message };
  }
}

export async function fetch(): Promise<void> {
  await git(["fetch", "origin"]);
}

export async function isBehind(): Promise<boolean> {
  try {
    const { stdout } = await git(["rev-list", "--count", "HEAD..@{u}"]);
    return parseInt(stdout.trim(), 10) > 0;
  } catch {
    return false;
  }
}

export async function isAhead(): Promise<boolean> {
  try {
    const { stdout } = await git(["rev-list", "--count", "@{u}..HEAD"]);
    return parseInt(stdout.trim(), 10) > 0;
  } catch {
    return false;
  }
}

// Simple mutex to prevent syncOnce and write operations from interleaving
let syncLock: Promise<void> | null = null;

async function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  while (syncLock) {
    await syncLock;
  }
  let resolve: () => void;
  syncLock = new Promise((r) => { resolve = r; });
  try {
    return await fn();
  } finally {
    syncLock = null;
    resolve!();
  }
}

export async function pullBeforeWrite(): Promise<void> {
  await withSyncLock(async () => {
    const result = await pull();
    if (result.status === "conflict") {
      throw new Error(`Sync conflict — cannot write: ${result.message}`);
    }
    // "error" status (no remote, network down) is non-blocking
  });
}

export async function syncOnce(onPulled?: () => void): Promise<void> {
  await withSyncLock(async () => {
    try {
      await fetch();
    } catch {
      return; // Network error — try again next tick
    }

    if (await isBehind()) {
      const result = await pull();
      if (result.status === "ok") {
        onPulled?.();
      }
    }

    if (await isAhead()) {
      try {
        await push();
      } catch {
        // Push failed — will retry next tick
      }
    }
  });
}

// --- Batched commit system ---

const pendingFiles: Set<string> = new Set();
const pendingMessages: string[] = [];
let batchTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleBatch(): void {
  if (batchTimer) return;
  const config = getConfig();
  const windowMs = Math.max(config.sync.batch_window_ms ?? 5000, 1000);
  batchTimer = setTimeout(() => {
    batchTimer = null;
    flushBatch().catch(() => {});
  }, windowMs);
  batchTimer.unref();
}

export async function flushBatch(): Promise<void> {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  if (pendingFiles.size === 0) return;

  const files = [...pendingFiles];
  const messages = [...pendingMessages];
  // Don't clear yet — re-add on failure

  await withSyncLock(async () => {
    try {
      await commit(messages.length === 1 ? messages[0] : `batch: ${messages.join("; ")}`, files);
    } catch {
      // Commit failed — re-add files so next flush retries
      for (const f of files) pendingFiles.add(f);
      return;
    }
    // Commit succeeded — safe to clear
    pendingFiles.clear();
    pendingMessages.length = 0;
    try {
      await push();
    } catch {
      // Push failed — background sync loop will retry
    }
  });
}

export function addToBatch(files: string[]): void {
  for (const f of files) pendingFiles.add(f);
  scheduleBatch();
}

export async function commitOrBatch(message: string, files: string[]): Promise<void> {
  const config = getConfig();
  if (config.sync.commit_strategy === "batched") {
    addToBatch(files);
    pendingMessages.push(message);
  } else {
    await commit(message, files);
    try {
      await push();
    } catch {
      // Push failed — background sync loop will retry
    }
  }
}

export async function getHeadCommit(): Promise<string | null> {
  try {
    const { stdout } = await git(["rev-parse", "HEAD"]);
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function getStatus(): Promise<{
  initialized: boolean;
  clean: boolean;
  commit: string | null;
  memoriesCount: number;
}> {
  if (!isInitialized()) {
    return { initialized: false, clean: true, commit: null, memoriesCount: 0 };
  }

  const commitHash = await getHeadCommit();

  let clean = true;
  try {
    await git(["diff", "--quiet"]);
    await git(["diff", "--cached", "--quiet"]);
  } catch {
    clean = false;
  }

  let memoriesCount = 0;
  try {
    const { stdout } = await exec("find", [
      join(VAULT_DIR, "memories"),
      "-name",
      "mem_*.md",
      "-type",
      "f",
    ]);
    memoriesCount = stdout.trim().split("\n").filter(Boolean).length;
  } catch {
    // empty
  }

  return { initialized: true, clean, commit: commitHash, memoriesCount };
}
