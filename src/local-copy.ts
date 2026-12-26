import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withInstallLock } from "./lock.js";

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
export function installLocalCopy(): Promise<string> {
  return withInstallLock(APP_DIR, async () => update());
}

function update(): string {
  const version = runningVersion();
  if (basename(dirname(PACKAGE_DIR)) !== "node_modules") {
    writeLauncher(pathToFileURL(join(PACKAGE_DIR, "dist", "cli.js")).href);
    return "source";
  }
  const installed = installedVersion();
  // npx can still have an old version in its cache
  if (installed && installed !== "source" && (installed === version || isNewer(installed, version))) return installed;

  if (!existsSync(cliOf(version))) install(version);
  writeLauncher(`./versions/${version}/node_modules/${PACKAGE}/dist/cli.js`);
  // A server that is still running can need the files of the one before
  for (const name of readdirSync(VERSIONS_DIR)) {
    if (name !== version && name !== installed) rmSync(join(VERSIONS_DIR, name), { recursive: true, force: true });
  }
  return version;
}

/** Copies the program that is running, so agents get exactly the same one, without a connection. */
function install(version: string): void {
  mkdirSync(VERSIONS_DIR, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(VERSIONS_DIR, ".new-"));
  try {
    copyPackages(temporary);
    const target = join(VERSIONS_DIR, version);
    rmSync(target, { recursive: true, force: true }); // an incomplete one
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

interface Placed {
  folder: string;
  source: string;
  /** What is in its node_modules. */
  packages: Map<string, Placed>;
}

/**
 * Copies this package and all it needs. They go in one node_modules, except for a second version
 * of something: that goes inside the package that needs it.
 */
function copyPackages(folder: string): void {
  const root: Placed = { folder, source: "", packages: new Map() };
  addDependencies([root, copyPackage(PACKAGE, PACKAGE_DIR, root)]);
}

function copyPackage(name: string, source: string, parent: Placed): Placed {
  const folder = join(parent.folder, "node_modules", name);
  cpSync(source, folder, { recursive: true, dereference: true, filter: (path) => path === source || basename(path) !== "node_modules" });
  const placed = { folder, source, packages: new Map() };
  parent.packages.set(name, placed);
  return placed;
}

/** `chain` is the package, after the folders around it where Node also looks for what it needs. */
function addDependencies(chain: Placed[]): void {
  const own = chain[chain.length - 1];
  const manifest = JSON.parse(readFileSync(join(own.source, "package.json"), "utf-8"));
  const optional = Object.keys(manifest.optionalDependencies ?? {});
  const required = Object.keys(manifest.dependencies ?? {}).filter((name) => !optional.includes(name));
  const peers = Object.keys(manifest.peerDependencies ?? {}).filter((name) => !manifest.peerDependenciesMeta?.[name]?.optional);
  const added: Placed[][] = [];
  // All of them before what they need themselves, which has to see the same versions as before
  for (const name of new Set([...required, ...optional, ...peers])) {
    const source = findPackage(name, own.source);
    if (!source) {
      if (required.includes(name)) throw new Error(`Elefante is not completely installed: ${name} is missing. Install it again.`);
      continue;
    }
    const visible = [...chain].reverse().find(({ packages }) => packages.has(name))?.packages.get(name);
    if (visible?.source === source) continue;
    if (visible) added.push([...chain, copyPackage(name, source, own)]);
    else added.push([chain[0], copyPackage(name, source, chain[0])]);
  }
  added.forEach(addDependencies);
}

/** Where Node finds `name` for a file in `folder`. */
function findPackage(name: string, folder: string): string | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dir === dirname(dir)) return null;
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
  const folders = (process.env.PATH ?? "").split(delimiter);
  const homebrew = /^(.+)\/Cellar\/([^/]+)\//.exec(real);
  if (homebrew) folders.push(join(homebrew[1], "opt", homebrew[2], "bin"));
  for (const folder of folders) {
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
