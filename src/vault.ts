import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import YAML from "yaml";
import type { VaultConfig } from "./types.js";
import { DEFAULT_VAULT_CONFIG } from "./types.js";
import { VAULT_DIR } from "./auth.js";

const exec = promisify(execFile);

const CONFIG_FILE = ".elefante/config.yaml";

const GIT_OPTIONS = [
  "--literal-pathspecs", // a memory ID may contain * or [
  "-c", "merge.renames=false", // similar memories are not the same memory
  "-c", "rebase.backend=merge", // the other one can't show both sides of a conflict
];

/**
 * Git hooks and some dotfile setups export variables that point Git at another repository.
 * With those, saving a memory would commit the vault's files there.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env = {
    ...process.env,
    GIT_EDITOR: "true", // never wait for an editor
    GIT_SEQUENCE_EDITOR: "true",
    LC_ALL: "C", // some of Git's messages are recognised, so not in the user's language
    GIT_OPTIONAL_LOCKS: "0", // looking at the status must not get in the way of a commit
  };
  for (const name of [
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete (env as NodeJS.ProcessEnv)[name];
  }
  return env;
}

/** These take Git's own lock before they change anything, so they can simply be tried again. */
const REPEATABLE = ["add", "checkout", "commit", "reset", "rm"];

export async function git(args: string[], timeoutMs = 0): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { stdout } = await exec("git", [...GIT_OPTIONS, ...args], {
        cwd: VAULT_DIR,
        env: gitEnv(),
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
      });
      return stdout;
    } catch (err) {
      const { stderr, killed } = err as { stderr?: string; killed?: boolean };
      if (timeoutMs > 0 && killed) {
        throw new Error(`The Git remote didn't answer within ${timeoutMs / 1000} seconds`);
      }
      // An editor or a terminal can be using the same repository
      if (!REPEATABLE.includes(args[0]) || !/index\.lock': File exists/.test(stderr ?? "")) throw err;
      if (attempt === 20) {
        throw new Error(
          "Another Git program is using the vault. If none is running, one was interrupted: " +
            `delete ${join(VAULT_DIR, ".git", "index.lock")} and try again.`
        );
      }
      await sleep(100);
    }
  }
}

/** For commands that answer yes or no with their exit code. */
export async function gitSucceeds(args: string[]): Promise<boolean> {
  return git(args).then(() => true, () => false);
}

/** For commands that print file names. Pass -z, so unusual names are not quoted. */
export async function gitPaths(args: string[]): Promise<string[]> {
  return (await git(args)).split("\0").filter(Boolean);
}

/** Whether the vault syncs with Git. Without it, a vault is just a folder of files. */
export function usesGit(): boolean {
  return existsSync(join(VAULT_DIR, ".git"));
}

export function isInitialized(): boolean {
  return usesGit() || existsSync(join(VAULT_DIR, CONFIG_FILE));
}

/** Creates a vault on this computer only, or clones `repoUrl` to sync with it. */
export async function init(repoUrl?: string): Promise<void> {
  if (isInitialized()) {
    throw new Error(`Vault already initialized at ${VAULT_DIR}`);
  }

  if (!repoUrl) {
    if (existsSync(VAULT_DIR) && readdirSync(VAULT_DIR).length > 0) {
      throw new Error(`${VAULT_DIR} already contains files that are not an Elefante vault`);
    }
    mkdirSync(VAULT_DIR, { recursive: true, mode: 0o700 });
    createStructure();
    return;
  }

  mkdirSync(dirname(VAULT_DIR), { recursive: true });
  await exec("git", ["clone", "--", repoUrl, VAULT_DIR], { env: gitEnv() });
  createStructure();

  await git(["add", "."]);
  await git(["diff", "--cached", "--quiet"]).catch(async () => {
    await git(["commit", "-m", "Initialize elefante vault"]);
    await git(["push"]).catch(() => {
      // Push may fail if remote is empty, that's ok
    });
  });
}

function createStructure(): void {
  const dirs = [
    "memories/user",
    "memories/feedback",
    "memories/project",
    "memories/reference",
    "profiles",
    ".elefante",
  ];
  // .gitkeep files create the directories and keep them tracked while empty
  for (const dir of dirs) {
    if (!vaultFileExists(`${dir}/.gitkeep`)) {
      writeVaultFile(`${dir}/.gitkeep`, "");
    }
  }

  // Write default config if not present
  if (!vaultFileExists(CONFIG_FILE)) {
    writeVaultFile(CONFIG_FILE, YAML.stringify(DEFAULT_VAULT_CONFIG));
  }
}

export function getConfig(): VaultConfig {
  if (!vaultFileExists(CONFIG_FILE)) {
    return DEFAULT_VAULT_CONFIG;
  }
  const raw = readVaultFile(CONFIG_FILE);
  const parsed = YAML.parse(raw) ?? {};
  return {
    ...DEFAULT_VAULT_CONFIG,
    ...parsed,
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

/**
 * Whether the path is, or goes through, a symlink inside the vault. A synced vault could
 * contain one that leads to any file on this computer. The vault itself may be a symlink.
 */
function hasSymlink(fullPath: string): boolean {
  let current = resolve(VAULT_DIR);
  for (const part of relative(current, fullPath).split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false; // Missing or unreachable, so there is nothing further to follow
    }
  }
  return false;
}

function safeFilePath(relativePath: string): string {
  const full = safePath(relativePath);
  if (hasSymlink(full)) {
    throw new Error(`Symlinks are not allowed in the vault: ${relativePath}`);
  }
  return full;
}

export function readVaultFile(relativePath: string): string {
  return readFileSync(safeFilePath(relativePath), "utf-8");
}

/** The exact content, whatever its encoding, or null when there is no such file. */
export function readVaultBytes(relativePath: string): Buffer | null {
  return vaultFileExists(relativePath) ? readFileSync(safeFilePath(relativePath)) : null;
}

export function writeVaultFile(relativePath: string, content: string | Buffer): void {
  const fullPath = safeFilePath(relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

export function deleteVaultFile(relativePath: string): void {
  const fullPath = safeFilePath(relativePath);
  if (existsSync(fullPath)) {
    rmSync(fullPath);
  }
}

/** False for symlinks, so they are skipped like missing files instead of being followed. */
export function vaultFileExists(relativePath: string): boolean {
  const fullPath = safePath(relativePath);
  return !hasSymlink(fullPath) && existsSync(fullPath);
}

export async function commit(message: string, files: string[]): Promise<void> {
  if (!usesGit()) return;
  // Git refuses paths it has never seen, such as a memory added and deleted in one batch
  const missing = files.filter((f) => !vaultFileExists(f));
  let staged = new Set<string>();
  let committed = new Set<string>();
  if (missing.length > 0) {
    staged = new Set(await gitPaths(["ls-files", "-z", "--", ...missing]));
    // `git rm` has already taken a file out of the staged ones
    committed = new Set(await gitPaths(["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...missing]).catch(() => []));
  }
  const toAdd = files.filter((f) => !missing.includes(f) || staged.has(f));
  const known = files.filter((f) => !missing.includes(f) || committed.has(f));

  if (toAdd.length > 0) await git(["add", "-A", "--", ...toAdd]);
  if (known.length === 0) return;
  try {
    await git(["commit", "-q", "-m", message, "--", ...known]);
  } catch (err) {
    // Fine if there was nothing left to commit: another process may have done it already
    if (!(await gitSucceeds(["diff", "HEAD", "--quiet", "--", ...known]))) throw err;
  }
}

export interface GitStatus {
  /** null when no branch is checked out. */
  branch: string | null;
  hasCommits: boolean;
  /** Commits to send and to bring in, or null when the branch isn't on the remote yet. */
  ahead: number | null;
  behind: number | null;
  changed: string[];
  conflicts: string[];
  untracked: string[];
}

export async function getGitStatus(): Promise<GitStatus> {
  const status: GitStatus = {
    branch: null, hasCommits: true, ahead: null, behind: null, changed: [], conflicts: [], untracked: [],
  };
  const lines = await gitPaths(["status", "--porcelain=v2", "--branch", "--no-renames", "--untracked-files=all", "-z"]);
  for (const line of lines) {
    const fields = line.split(" ");
    if (line.startsWith("# branch.head ")) status.branch = line === "# branch.head (detached)" ? null : fields[2];
    else if (line === "# branch.oid (initial)") status.hasCommits = false;
    else if (line.startsWith("# branch.ab ")) {
      status.ahead = Number(fields[2]);
      status.behind = -Number(fields[3]);
    }
    // The path comes last and may contain spaces
    else if (fields[0] === "1") status.changed.push(fields.slice(8).join(" "));
    else if (fields[0] === "u") status.conflicts.push(fields.slice(10).join(" "));
    else if (fields[0] === "?") status.untracked.push(line.slice(2));
  }
  return status;
}

function gitDirHas(name: string): boolean {
  let dir = join(VAULT_DIR, ".git");
  try {
    dir = resolve(VAULT_DIR, readFileSync(dir, "utf-8").replace(/^gitdir: /, "").trim()); // a worktree
  } catch {
    // A folder, as usual
  }
  return existsSync(join(dir, name));
}

export function isRebasing(): boolean {
  return gitDirHas("rebase-merge") || gitDirHas("rebase-apply");
}

/** Why commits would not reach the vault's branch, or null when all is well. */
export function findGitProblem(status: GitStatus): string | null {
  if (isRebasing()) return "a Git rebase was left unfinished";
  if (gitDirHas("MERGE_HEAD")) return "a Git merge was left unfinished";
  if (gitDirHas("CHERRY_PICK_HEAD")) return "a Git cherry-pick was left unfinished";
  if (gitDirHas("REVERT_HEAD")) return "a Git revert was left unfinished";
  if (status.branch === null) return "no Git branch is checked out";
  // For example after `git stash pop`. Committing would send the conflict markers.
  if (status.conflicts.length > 0) {
    return `there are unresolved conflicts in ${status.conflicts.join(", ")}. Edit these files, then run \`git add\` on them`;
  }
  return null;
}

export async function getHeadCommit(): Promise<string | null> {
  try {
    return (await git(["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
}

export async function getStatus(): Promise<{
  initialized: boolean;
  clean: boolean;
  commit: string | null;
  memoriesCount: number;
  sync: "git" | "none";
  problem: string | null;
}> {
  if (!isInitialized()) {
    return { initialized: false, clean: true, commit: null, memoriesCount: 0, sync: "none", problem: null };
  }

  const status = usesGit() ? await getGitStatus() : null;
  const commitHash = status && (await getHeadCommit());
  const problem = status && findGitProblem(status);
  const clean = !status || status.changed.length + status.conflicts.length === 0;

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

  return { initialized: true, clean, commit: commitHash, memoriesCount, sync: status ? "git" : "none", problem };
}
