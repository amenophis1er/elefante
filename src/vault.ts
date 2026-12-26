import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import YAML from "yaml";
import type { VaultConfig } from "./types.js";
import { DEFAULT_VAULT_CONFIG, MEMORY_TYPES } from "./types.js";
import { VAULT_DIR } from "./auth.js";

const exec = promisify(execFile);

export const CONFIG_FILE = ".elefante/config.yaml";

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

export async function runGit(args: string[], options: { cwd: string; timeout?: number }): Promise<string> {
  const { stdout } = await exec("git", [...GIT_OPTIONS, ...args], {
    ...options,
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

const COMMITTING = ["commit", "rebase"];
let hasIdentity = false;

/** Git refuses to commit without a name and an email address, which many people never set. */
async function identityOptions(): Promise<string[]> {
  if (hasIdentity) return [];
  const inVault = { cwd: VAULT_DIR };
  try {
    await runGit(["var", "GIT_COMMITTER_IDENT"], inVault);
    await runGit(["var", "GIT_AUTHOR_IDENT"], inVault);
    hasIdentity = true;
    return [];
  } catch {
    const configured = (key: string) => runGit(["config", key], inVault).then((out) => out.trim(), () => "");
    const name = (await configured("user.name")) || "Elefante";
    const email = (await configured("user.email")) || "elefante@localhost";
    return ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
  }
}

/** A URL can contain a password or token. */
export function hideCredentials(text: string): string {
  return text.replace(/(\w:\/\/)[^/@\s'"]+@/g, "$1");
}

const GIT_ADVICE: [RegExp, string][] = [
  [/Host key verification failed/i,
    "This computer has never connected to that server. Run `ssh -T git@github.com` once (with your server's name), then try again."],
  [/Permission denied \(publickey|Load key/i,
    "The server didn't accept your SSH key. Add it to your account there, or use the repository's https:// address."],
  [/could not read (Username|Password)|Authentication failed|terminal prompts disabled|HTTP Basic: Access denied|error: 40[13]/i,
    "Git could not sign in. For GitHub, run `gh auth login` and then `gh auth setup-git`, or use the repository's SSH address."],
  [/Could not resolve host|Failed to connect|Connection (refused|timed out|reset)|Operation timed out|Network is unreachable|No route to host/i,
    "The server can't be reached. Check your connection and the address."],
  [/repository not found|repository '.*' (not found|does not exist)|does not appear to be a git repository/i,
    "That repository doesn't exist, or you don't have access to it. Create an empty private repository first, and check the address."],
];

/** What went wrong in a Git command, and what to do about it if that is clear. */
export function explainGitError(err: unknown): string {
  const { stderr, code } = err as { stderr?: string; code?: unknown };
  if (code === "ENOENT" && !stderr) {
    return "Git is not installed. Elefante only needs it for syncing: install it from https://git-scm.com, or use a vault without a repository.";
  }
  const text = hideCredentials(stderr?.trim() || (err instanceof Error ? err.message : String(err)));
  for (const [pattern, advice] of stderr ? GIT_ADVICE : []) {
    const reason = text.split("\n").find((line) => pattern.test(line));
    if (reason) return `${advice}\nGit said: ${reason.trim()}`;
  }
  return text;
}

/** These take Git's own lock before they change anything, so they can simply be tried again. */
const REPEATABLE = ["add", "checkout", "commit", "reset", "rm"];

export async function git(args: string[], timeoutMs = 0): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const identity = COMMITTING.includes(args[0]) ? await identityOptions() : [];
      return await runGit([...identity, ...args], { cwd: VAULT_DIR, timeout: timeoutMs });
    } catch (err) {
      const { stderr, killed } = err as { stderr?: string; killed?: boolean };
      if (timeoutMs > 0 && killed) {
        throw new Error(`The Git remote didn't answer within ${timeoutMs / 1000} seconds`);
      }
      // An editor or a terminal can be using the same repository
      if (!(REPEATABLE.includes(args[0]) || args.includes("--abort")) || !/index\.lock': File exists/.test(stderr ?? "")) throw err;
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
  // The memory folders too, so a deleted settings file or an interrupted setup can be repaired
  return usesGit() || [CONFIG_FILE, ...MEMORY_TYPES.map((type) => `memories/${type}`)].some((path) => existsSync(join(VAULT_DIR, path)));
}

export function getConfig(): VaultConfig {
  if (!vaultFileExists(CONFIG_FILE)) {
    return DEFAULT_VAULT_CONFIG;
  }
  const raw = readVaultFile(CONFIG_FILE);
  let parsed: Record<string, any>;
  try {
    parsed = YAML.parse(raw) ?? {};
  } catch (err) {
    const [reason] = String((err as Error).message).split("\n");
    throw new Error(`${join(VAULT_DIR, CONFIG_FILE)} can't be read: ${reason.replace(/:$/, "")}. Fix it, or delete it to use the default settings.`);
  }
  return {
    ...DEFAULT_VAULT_CONFIG,
    ...parsed,
    memory: withNumbers(DEFAULT_VAULT_CONFIG.memory, parsed.memory),
    sync: withNumbers(DEFAULT_VAULT_CONFIG.sync, parsed.sync),
  };
}

/** Uses the default for a number that isn't one. As a delay, that would mean "all the time". */
function withNumbers<T extends object>(defaults: T, settings: object | undefined): T {
  const result = { ...defaults, ...settings };
  for (const [key, value] of Object.entries(defaults)) {
    if (typeof value === "number" && !Number.isFinite((result as Record<string, unknown>)[key])) {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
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

/** The remote that a branch syncs with, or null without one. */
export async function findRemote(branch: string): Promise<string | null> {
  const remotes = (await git(["remote"])).split("\n").filter(Boolean);
  if (remotes.length <= 1) return remotes[0] ?? null;
  const configured = await git(["config", `branch.${branch}.remote`]).then((out) => out.trim(), () => "");
  if (remotes.includes(configured)) return configured;
  return remotes.includes("origin") ? "origin" : remotes[0];
}

function inGitDir(name: string): string {
  let dir = join(VAULT_DIR, ".git");
  try {
    dir = resolve(VAULT_DIR, readFileSync(dir, "utf-8").replace(/^gitdir: /, "").trim()); // a worktree
  } catch {
    // A folder, as usual
  }
  return join(dir, name);
}

const gitDirHas = (name: string) => existsSync(inGitDir(name));

/**
 * What `elefante init` needs to undo a connection. It exists only until the first pull that works:
 * from then on the vault and the repository share their history, and undoing would destroy it.
 */
export const connectionRecord = () => inGitDir("elefante-connecting.json");

/** The vault's own last commit. During a rebase, HEAD is on the repository's side. */
export function ownHead(): string {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    if (gitDirHas(`${dir}/orig-head`)) return readFileSync(inGitDir(`${dir}/orig-head`), "utf-8").trim();
  }
  return "HEAD";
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
