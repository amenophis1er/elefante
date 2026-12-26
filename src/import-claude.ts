import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { parseFrontmatter } from "./frontmatter.js";
import { checkBodyLength, createMemory, listAllMemories } from "./memory.js";
import { toText } from "./normalize.js";
import { detectProfile } from "./profile.js";
import type { MemoryType } from "./types.js";
import { MEMORY_TYPES } from "./types.js";

interface ClaudeMemory {
  name: string;
  /** null when the file doesn't say, or says something Elefante doesn't know. */
  type: MemoryType | null;
  description: string | null;
  body: string;
  /** null when Claude's project has no Git remote, or its folder is gone. */
  profile: string | null;
  sourcePath: string;
  projectDir: string | null;
}

function claudeProjectsDir(): string {
  return join(homedir(), ".claude", "projects");
}

/**
 * The folder that Claude's name for a project stands for. Claude replaces everything but
 * letters and digits with a dash, so the folders on disk decide what `-Users-me-my-app` means.
 * Returns null when there is no such folder, or more than one.
 */
function findProjectDir(claudeName: string): string | null {
  const found: string[] = [];
  let left = 10_000; // links that lead back to their own folder could keep this busy for hours
  const search = (dir: string, rest: string) => {
    if (left-- <= 0) return;
    let names: string[];
    try {
      names = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isFile()).map((e) => e.name);
    } catch {
      return; // not a folder, or not readable
    }
    for (const name of names) {
      const encoded = name.replace(/[^a-zA-Z0-9]/g, "-");
      const start = rest.slice(0, encoded.length);
      const next = rest.slice(encoded.length);
      if (next && !next.startsWith("-")) continue;
      if (start !== encoded) {
        // Renamed since, from my-app to My-App: still the same folder where the disk ignores case
        if (start.toLowerCase() !== encoded.toLowerCase()) continue;
        const other = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();
        if (names.includes(other) || !existsSync(join(dir, other))) continue;
      }
      if (next) search(join(dir, name), next.slice(1));
      else found.push(join(dir, name));
    }
  };
  search("/", claudeName.replace(/^-/, ""));
  return found.length === 1 && left >= 0 ? found[0] : null;
}

function readType(data: Record<string, any>): MemoryType | null {
  // Claude Code nests it now; older files have it at the top
  return [data.metadata?.type, data.type].find((type) => MEMORY_TYPES.includes(type)) ?? null;
}

/** Files that can't be read are added to `unreadable`, with the reason. */
export async function discoverClaudeMemories(unreadable: string[] = []): Promise<ClaudeMemory[]> {
  const projectsDir = claudeProjectsDir();
  if (!existsSync(projectsDir)) return [];

  const memories: ClaudeMemory[] = [];
  const projectDirs = readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());

  for (const projectEntry of projectDirs) {
    const memoryDir = join(projectsDir, projectEntry.name, "memory");
    if (!existsSync(memoryDir)) continue;

    let files: string[];
    try {
      files = readdirSync(memoryDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
    } catch (err) {
      unreadable.push(`${memoryDir}: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    if (files.length === 0) continue;

    const projectDir = findProjectDir(projectEntry.name);
    const profile = projectDir && (await detectProfile(projectDir));

    for (const file of files) {
      const filePath = join(memoryDir, file);
      try {
        const { data, body } = parseFrontmatter(readFileSync(filePath, "utf-8"));
        memories.push({
          name: toText(data.name) ?? basename(file, ".md"),
          type: readType(data),
          description: toText(data.description),
          body: body.trim(),
          profile,
          sourcePath: filePath,
          projectDir,
        });
      } catch (err) {
        const [reason] = (err instanceof Error ? err.message : String(err)).split("\n");
        unreadable.push(`${filePath}: ${reason.replace(/:$/, "")}`);
      }
    }
  }

  return memories;
}

export interface ImportOptions {
  dryRun?: boolean;
  /** Type for memories that have none. Without it, they are left out. */
  type?: MemoryType;
  /** Import project memories as global when their project isn't known. Without it, they are left out. */
  global?: boolean;
  /** Prints nothing. */
  quiet?: boolean;
}

export interface ImportResult {
  imported: number;
  /** Already in the vault. */
  skipped: number;
  /** Left out because their type or project is not known. */
  flagged: number;
  errors: number;
}

/** These are about one project, so without it they would show up where they don't belong. */
const NEEDS_PROJECT: MemoryType[] = ["project", "reference"];

export async function importClaudeMemories(options: ImportOptions = {}): Promise<ImportResult> {
  const say = options.quiet ? () => {} : console.log;
  const complain = options.quiet ? () => {} : console.error;
  const unreadable: string[] = [];
  const claudeMemories = await discoverClaudeMemories(unreadable);
  const result: ImportResult = { imported: 0, skipped: 0, flagged: 0, errors: unreadable.length };

  if (claudeMemories.length + unreadable.length === 0) {
    say("No Claude Code memories found in ~/.claude/projects/");
    return result;
  }

  const existing = listAllMemories().map(({ name, type, profile, body }) => ({ name, type, profile, body }));
  const projects = new Set(claudeMemories.map((m) => m.sourcePath.slice(0, -basename(m.sourcePath).length)));
  say(`Found ${claudeMemories.length} Claude memories across ${projects.size} projects\n`);

  const print = (what: string, type: MemoryType | null, name: string, note: string) =>
    say(`  ${what.padEnd(12)}  [${(type ?? "?").padEnd(9)}] ${name} ${note}`);
  let withoutType = 0;
  let withoutProject = 0;

  for (const mem of claudeMemories) {
    const type = mem.type ?? options.type ?? null;

    // The same text counts whatever its type, because v0.1 could get that wrong. It also counts
    // when one of the two is global: v0.1 again, or Claude's project has been moved since.
    const same = existing.find(
      (m) =>
        m.name === mem.name &&
        ((m.profile === mem.profile && (m.type === type || m.body === mem.body)) || ((m.profile === null || mem.profile === null) && m.body === mem.body))
    );
    if (same) {
      let difference = "";
      if (type && same.type !== type) difference = ` as ${same.type}, but Claude has it as ${type}`;
      else if (same.profile === null && mem.profile) difference = ` for every project, but Claude has it for ${mem.profile}`;
      else if (same.body !== mem.body) difference = `, with another text: ${mem.sourcePath}`;
      print("skip", type, mem.name, `(already in the vault${difference})`);
      result.skipped++;
      continue;
    }

    if (!type) {
      print("no type", type, mem.name, `(${mem.sourcePath})`);
      withoutType++;
      continue;
    }
    if (!mem.profile && NEEDS_PROJECT.includes(type) && !options.global) {
      print("no project", type, mem.name, `(${mem.projectDir ? `no Git remote in ${mem.projectDir}` : "its project folder was not found, or several fit"})`);
      withoutProject++;
      continue;
    }

    const scope = mem.profile ?? "global";
    const saved = { name: mem.name, type, profile: mem.profile, body: mem.body };
    try {
      if (options.dryRun) {
        checkBodyLength(mem.body); // as createMemory does
        existing.push(saved);
        print("would import", type, mem.name, `→ ${scope}`);
        result.imported++;
        continue;
      }
      const created = await createMemory({
        name: mem.name,
        type,
        body: mem.body,
        description: mem.description ?? undefined,
        profile: mem.profile ?? undefined,
      });
      existing.push(saved);
      print("imported", type, created.name, `(${created.id}) → ${scope}`);
      result.imported++;
    } catch (err) {
      complain(`  error  [${type}] ${mem.name}: ${err instanceof Error ? err.message : err}`);
      result.errors++;
    }
  }

  for (const problem of unreadable) complain(`  can't read  ${problem}`);

  result.flagged = withoutType + withoutProject;
  say(
    `\n${result.imported} ${options.dryRun ? "to import" : "imported"}, ${result.skipped} skipped, ` +
      `${result.flagged} left out, ${result.errors} errors`
  );
  if (withoutType > 0) {
    say(`\n${withoutType} without a known type. To import them, add --type <${MEMORY_TYPES.join("|")}>.`);
  }
  if (withoutProject > 0) {
    say(`\n${withoutProject} about a project that could not be found. To import them for every project, add --global.`);
  }
  return result;
}
