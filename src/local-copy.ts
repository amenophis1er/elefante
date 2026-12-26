import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

const PACKAGE = "elefante-mcp";
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = join(homedir(), ".elefante", "app");
const VERSIONS_DIR = join(APP_DIR, "versions");

/**
 * What agents start. It loads the installed version, so an update changes this file and not
 * the settings of every agent.
 */
export const LAUNCHER = join(APP_DIR, "elefante.mjs");

export const runningVersion = (): string =>
  (JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf-8")) as { version: string }).version;

const cliOf = (version: string) => join(VERSIONS_DIR, version, "node_modules", PACKAGE, "dist", "cli.js");

/** The version that agents start, "source" for a copy of the repository, or null when there is none. */
export function installedVersion(): string | null {
  let launcher: string;
  try {
    launcher = readFileSync(LAUNCHER, "utf-8");
  } catch {
    return null;
  }
  const version = /^import "\.\/versions\/([^/"]+)\//m.exec(launcher)?.[1];
  if (version) return existsSync(cliOf(version)) ? version : null;
  const url = /^import "(file:[^"]+)"/m.exec(launcher)?.[1];
  return url && existsSync(fileURLToPath(url)) ? "source" : null;
}

function isNewer(a: string, b: string): boolean {
  const parts = (version: string) => version.split("-")[0].split(".").map(Number);
  const [x, y] = [parts(a), parts(b)];
  const i = x.findIndex((n, index) => n !== y[index]);
  return i >= 0 && x[i] > y[i];
}

/**
 * Agents don't use npx: it asks npm for news at every start, which takes over a minute without a
 * connection, and it reads npm's settings from the project the agent works in, which can be
 * anybody's. Returns the version that agents start from now on.
 */
export async function installLocalCopy(): Promise<string> {
  const version = runningVersion();
  if (basename(dirname(PACKAGE_DIR)) !== "node_modules") {
    writeLauncher(pathToFileURL(join(PACKAGE_DIR, "dist", "cli.js")).href);
    return "source";
  }
  const installed = installedVersion();
  // npx can still have an old version in its cache
  if (installed && installed !== "source" && (installed === version || isNewer(installed, version))) return installed;

  if (!existsSync(cliOf(version))) await install(version);
  writeLauncher(`./versions/${version}/node_modules/${PACKAGE}/dist/cli.js`);
  // A server that is still running can need the files of the one before
  for (const name of readdirSync(VERSIONS_DIR)) {
    if (name !== version && name !== installed) rmSync(join(VERSIONS_DIR, name), { recursive: true, force: true });
  }
  return version;
}

async function install(version: string): Promise<void> {
  mkdirSync(VERSIONS_DIR, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(VERSIONS_DIR, ".new-"));
  try {
    // npx tells the programs it starts about its own options
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_(package|lifecycle|command|config_(package|call|local_prefix|global|prefix))/i.test(name)));
    await exec(
      "npm",
      ["install", "--prefix", temporary, "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--loglevel=error", `${PACKAGE}@${version}`],
      { cwd: temporary, env, timeout: 300_000 }
    ).catch((err: { stderr?: string; message: string }) => {
      throw new Error(`Elefante could not be installed for your agents. npm says: ${err.stderr?.trim() || err.message}`);
    });
    const target = join(VERSIONS_DIR, version);
    rmSync(target, { recursive: true, force: true }); // an incomplete one
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function writeLauncher(target: string): void {
  const text = `// Written by \`elefante setup\`. Your agents start Elefante with this file.\nimport ${JSON.stringify(target)};\n`;
  mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  if (existsSync(LAUNCHER) && readFileSync(LAUNCHER, "utf-8") === text) return;
  const temporary = `${LAUNCHER}.${process.pid}`;
  writeFileSync(temporary, text);
  renameSync(temporary, LAUNCHER);
}

/**
 * The full path of Node, because programs started from the desktop don't have the terminal's
 * PATH. The one on the PATH is better than the running one's real path, which can contain a
 * version number that disappears with the next update (as with Homebrew).
 */
export function nodePath(): string {
  const real = realpathSync(process.execPath);
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    if (!folder.startsWith("/") || folder.includes("fnm_multishells") || folder.includes("node_modules")) continue; // gone later
    const path = join(folder, "node");
    try {
      if (realpathSync(path) === real) return path;
    } catch {
      // not in this one
    }
  }
  return process.execPath;
}
