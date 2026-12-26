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
  deleteVaultFile,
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
  const hadGit = usesGit();
  const added = created ? await clone(url).then(() => null) : await addRemote(url);
  // Settings that nobody changed here give way to those of the repository
  const useTheirs = added !== null && !hadGit && (await hasSettings(added.remote)) && !hasOwnSettings();
  if (useTheirs) deleteVaultFile(CONFIG_FILE);
  const files = createStructure(!useTheirs);
  // Later on, new files of an existing vault are the user's own changes. A failure shows up in the sync.
  if (!hadGit) await withVaultLock(() => commit("Initialize elefante vault", files)).catch(() => {});

  const result = await sync();
  if (added && (result.status === "conflict" || result.status === "error")) {
    // Otherwise nothing could be saved until the user has repaired it with Git
    await withVaultLock(async () => {
      if (hadGit) {
        await git(["remote", "remove", added.remote]);
        if (added.oldBranch) await git(["branch", "-m", added.oldBranch]);
      }
      else rmSync(join(VAULT_DIR, ".git"), { recursive: true, force: true });
      createStructure();
    });
    const reason = result.conflicts
      ? `These files are not the same here and there: ${result.conflicts.join(", ")}. ` +
        "Make them the same, or move the ones here out of the vault, then try again."
      : result.message;
    throw new Error(`The vault was not connected, and still works as before. ${reason}`);
  }
  return { created, sync: result };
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
  remote: string;
  /** What the vault's branch was called before, if it had to change. */
  oldBranch?: string;
}

/** Connects the vault that is already here to `url`. Returns null when it already was. */
async function addRemote(url: string): Promise<Connection | null> {
  if (usesGit()) {
    const remote = await findRemote((await getGitStatus()).branch ?? "");
    const current = remote && (await git(["remote", "get-url", remote])).trim();
    if (current && sameUrl(current, url)) return null;
    if (current) {
      throw new Error(
        `This vault already syncs with ${hideCredentials(current)}. ` +
          `To change that, run \`git remote set-url ${remote} <new URL>\` in ${VAULT_DIR}.`
      );
    }
  }
  // Checked before anything changes, so a wrong URL doesn't stay in the vault
  const heads = await git(["ls-remote", "--symref", "--", url, "HEAD"]).catch((err) => {
    throw new Error(explainGitError(err));
  });
  // Under another name, both would sync without ever seeing each other's memories
  const theirs = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(heads)?.[1] ?? (await emptyRepositoryBranch(url));
  let oldBranch: string | undefined;
  if (!usesGit()) {
    await git(["init", "-q", `--initial-branch=${theirs ?? "main"}`]);
  } else {
    const { branch } = await getGitStatus();
    if (theirs && branch && branch !== theirs) {
      if (await gitSucceeds(["rev-parse", "--verify", "-q", `refs/heads/${theirs}`])) {
        throw new Error(
          `The repository uses the branch ${theirs}, but this vault is on ${branch} and also has a ${theirs}. ` +
            `Run \`git switch ${theirs}\` in ${VAULT_DIR}, or delete that branch, then try again.`
        );
      }
      await git(["branch", "-m", theirs]);
      oldBranch = branch;
    }
  }
  await git(["remote", "add", "origin", "--", url]).catch((err) => {
    throw new Error(explainGitError(err));
  });
  return { remote: "origin", oldBranch };
}

async function hasSettings(remote: string): Promise<boolean> {
  const { branch } = await getGitStatus();
  await git(["fetch", "-q", remote], 60_000).catch(() => {}); // the sync reports it
  return gitSucceeds(["cat-file", "-e", `refs/remotes/${remote}/${branch}:${CONFIG_FILE}`]);
}

const hasOwnSettings = () => vaultFileExists(CONFIG_FILE) && readVaultFile(CONFIG_FILE) !== YAML.stringify(DEFAULT_VAULT_CONFIG);

/** Returns the files that every vault has. */
function createStructure(withSettings = true): string[] {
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
  if (withSettings && !vaultFileExists(CONFIG_FILE)) {
    writeVaultFile(CONFIG_FILE, YAML.stringify(DEFAULT_VAULT_CONFIG));
  }
  return [...dirs.map((dir) => `${dir}/.gitkeep`), ...(withSettings ? [CONFIG_FILE] : [])];
}
