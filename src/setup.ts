import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { VAULT_DIR } from "./auth.js";
import { sync } from "./sync.js";
import { DEFAULT_VAULT_CONFIG, type SyncResult } from "./types.js";
import {
  CONFIG_FILE,
  explainGitError,
  findRemote,
  getGitStatus,
  git,
  hideCredentials,
  isInitialized,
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
  if (created) await clone(url);
  else await addRemote(url);
  createStructure();
  return { created, sync: await sync() };
}

/** Clones next to the vault's folder first, so an interrupted clone never looks like a vault. */
async function clone(url: string): Promise<void> {
  const parent = dirname(VAULT_DIR);
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(join(parent, `.${basename(VAULT_DIR)}-`)); // private, like the vault
  try {
    await runGit(["clone", "-q", "--", url, temporary], { cwd: parent }).catch((err) => {
      throw new Error(explainGitError(err));
    });
    if (existsSync(VAULT_DIR)) rmdirSync(VAULT_DIR); // empty, as checked above
    renameSync(temporary, VAULT_DIR);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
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
  return bare(current) === bare(url);
}

/** Connects the vault that is already here to `url`. */
async function addRemote(url: string): Promise<void> {
  if (usesGit()) {
    const remote = await findRemote((await getGitStatus()).branch ?? "");
    const current = remote && (await git(["remote", "get-url", remote])).trim();
    if (current && sameUrl(current, url)) return;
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
  if (!usesGit()) {
    const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(heads)?.[1] ?? "main";
    await git(["init", "-q", `--initial-branch=${branch}`]);
  }
  await git(["remote", "add", "origin", "--", url]);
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
