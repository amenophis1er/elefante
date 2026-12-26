import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { VAULT_DIR } from "./auth.js";
import { withVaultLock } from "./lock.js";
import { sync } from "./sync.js";
import { DEFAULT_VAULT_CONFIG, type SyncResult } from "./types.js";
import {
  CONFIG_FILE,
  commit,
  explainGitError,
  findRemote,
  getGitStatus,
  git,
  gitSucceeds,
  hideCredentials,
  isInitialized,
  readVaultFile,
  runGit,
  usesGit,
  vaultFileExists,
  writeVaultFile,
} from "./vault.js";

export interface SetupResult {
  /** False when there already was a vault, which was checked and completed. */
  created: boolean;
  /** How the first sync went, or null for a vault without one. */
  sync: SyncResult | null;
}

/**
 * Creates a vault on this computer, or one that syncs with `repoUrl`. Safe to run again: it
 * completes what an earlier attempt left unfinished, and adds sync to a vault without it.
 */
export async function init(repoUrl?: string): Promise<SetupResult> {
  const created = !isInitialized();
  if (created && existsSync(VAULT_DIR) && readdirSync(VAULT_DIR).length > 0) {
    throw new Error(`${VAULT_DIR} already contains files that are not an Elefante vault. Move them, or choose another folder with ELEFANTE_VAULT_DIR.`);
  }

  if (!repoUrl) {
    mkdirSync(VAULT_DIR, { recursive: true, mode: 0o700 });
    createStructure();
    return { created, sync: null };
  }

  // Git would look for a relative path from the vault's folder
  const url = localRepository(repoUrl, process.cwd()) ?? repoUrl;
  let connection: Connection | null = null;
  if (created) {
    await clone(url);
    await withVaultLock(commitStructure);
  } else {
    connection = await connect(url);
    createStructure();
  }

  const result = await sync();
  if (connection && (result.status === "conflict" || result.status === "error")) {
    // Otherwise nothing could be saved until the user has repaired it with Git
    await withVaultLock(connection.undo);
    const reason = result.conflicts
      ? `These files are not the same here and there: ${result.conflicts.join(", ")}. ` +
        "Make them the same, or move the ones here out of the vault, then try again."
      : result.message;
    throw new Error(`The vault was not connected, and still works as before. ${reason}`);
  }
  return { created, sync: result };
}

/** For a new repository. Later on, new files are the user's own changes. A failure shows up in the sync. */
async function commitStructure(): Promise<void> {
  await commit("Initialize elefante vault", createStructure()).catch(() => {});
}

/** Clones next to the vault's folder first, so an interrupted clone never looks like a vault. */
async function clone(url: string): Promise<void> {
  const exists = existsSync(VAULT_DIR); // and is empty, as checked above
  const target = exists ? realpathSync(VAULT_DIR) : VAULT_DIR;
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  if (exists && !canReplace(target)) {
    await runGit(["clone", "-q", "--", url, target], { cwd: target }).catch((err) => {
      throw new Error(explainGitError(err));
    });
    return;
  }
  const temporary = mkdtempSync(join(parent, `.${basename(target)}-`)); // private, like the vault
  try {
    await runGit(["clone", "-q", "--", url, temporary], { cwd: parent }).catch((err) => {
      throw new Error(explainGitError(err));
    });
    if (exists) rmdirSync(target);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Not when it is a mounted disk, or in a folder that others manage. */
function canReplace(folder: string): boolean {
  const parent = dirname(folder);
  try {
    accessSync(parent, constants.W_OK);
  } catch {
    return false;
  }
  return statSync(folder).dev === statSync(parent).dev;
}

/** The folder that Git would use for `url` when it runs in `from`, or null when it isn't one. */
function localRepository(url: string, from: string): string | null {
  const path = resolve(from, url);
  return [path, `${path}.git`].find((folder) => existsSync(folder)) ?? null;
}

/** `current` is the vault's own setting, so a relative path starts from the vault. */
function sameUrl(current: string, url: string): boolean {
  const [a, b] = [localRepository(current, VAULT_DIR), localRepository(url, process.cwd())];
  if (a && b) return realpathSync(a) === realpathSync(b); // `memory` and `memory.git` can both exist
  const bare = (address: string) => address.replace(/(\.git)?\/*$/, "");
  // Without sign-in details in the new address, those of the vault are fine
  const withoutUser = (address: string) => address.replace(/^(https?:\/\/)[^/]*@/, "$1");
  return bare(current) === bare(url) || bare(withoutUser(current)) === bare(url);
}

/** An empty repository has a default branch too, but only a clone tells its name. */
async function emptyRepositoryBranch(url: string): Promise<string | undefined> {
  const folder = mkdtempSync(join(tmpdir(), "elefante-"));
  try {
    await runGit(["clone", "-q", "--bare", "--", url, folder], { cwd: folder, timeout: 60_000 });
    return (await runGit(["symbolic-ref", "--short", "HEAD"], { cwd: folder })).trim();
  } catch {
    return undefined;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

interface Connection {
  /** Makes the vault what it was before. Call it with the vault's lock. */
  undo: () => Promise<void>;
}

/** Throws when the vault already syncs with something else. */
async function isConnectedTo(url: string): Promise<boolean> {
  if (!usesGit()) return false;
  const remote = await findRemote((await getGitStatus()).branch ?? "");
  if (!remote) return false;
  const current = (await git(["remote", "get-url", remote])).trim();
  if (sameUrl(current, url)) return true;
  throw new Error(
    `This vault already syncs with ${hideCredentials(current)}. ` +
      `To change that, run \`git remote set-url ${remote} <new URL>\` in ${VAULT_DIR}.`
  );
}

/** Connects the vault that is already here to `url`. Returns null when it already was. */
async function connect(url: string): Promise<Connection | null> {
  if (await isConnectedTo(url)) return null;
  // Checked before anything changes, so a wrong URL doesn't stay in the vault
  const heads = await git(["ls-remote", "--symref", "--", url, "HEAD"]).catch((err) => {
    throw new Error(explainGitError(err));
  });
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(heads)?.[1] ?? (await emptyRepositoryBranch(url));

  // A running server must not sync a vault that is only half connected
  return withVaultLock(async () => {
    if (await isConnectedTo(url)) return null; // by another process, meanwhile
    const isNew = !usesGit();
    let oldBranch: string | null = null;
    const undo = async () => {
      if (isNew) {
        rmSync(join(VAULT_DIR, ".git"), { recursive: true, force: true });
        createStructure();
        return;
      }
      await git(["remote", "remove", "origin"]).catch(() => {}); // it may not have come that far
      if (oldBranch) await git(["branch", "-m", oldBranch]);
    };
    try {
      if (isNew) await git(["init", "-q", `--initial-branch=${branch ?? "main"}`]);
      else oldBranch = await useBranch(branch);
      await git(["remote", "add", "origin", "--", url]);
      await git(["fetch", "-q", "origin"], 60_000);
      if (isNew) {
        // Settings that nobody changed here give way to those of the repository
        const theirs = await git(["show", `refs/remotes/origin/${branch}:${CONFIG_FILE}`]).catch(() => null);
        if (theirs !== null && !hasOwnSettings()) writeVaultFile(CONFIG_FILE, theirs);
        await commitStructure();
      }
      return { undo };
    } catch (err) {
      await undo();
      throw new Error(explainGitError(err));
    }
  });
}

/**
 * Renames the vault's branch to the repository's. Under another name, both would sync without
 * ever seeing each other's memories. Returns the old name, or null if nothing changed.
 */
async function useBranch(theirs: string | undefined): Promise<string | null> {
  const { branch } = await getGitStatus();
  if (!theirs || !branch || branch === theirs) return null;
  if (await gitSucceeds(["rev-parse", "--verify", "-q", `refs/heads/${theirs}`])) {
    throw new Error(
      `The repository uses the branch ${theirs}, but this vault is on ${branch} and also has a ${theirs}. ` +
        `Run \`git switch ${theirs}\` in ${VAULT_DIR}, or delete that branch, then try again.`
    );
  }
  await git(["branch", "-m", theirs]);
  return branch;
}

const hasOwnSettings = () => vaultFileExists(CONFIG_FILE) && readVaultFile(CONFIG_FILE) !== YAML.stringify(DEFAULT_VAULT_CONFIG);

/** Returns the files that every vault has. */
function createStructure(): string[] {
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
  return [...dirs.map((dir) => `${dir}/.gitkeep`), CONFIG_FILE];
}
