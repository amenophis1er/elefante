import { lstatSync, readdirSync, statSync, type Dirent } from "node:fs";
import { isUtf8 } from "node:buffer";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type {
  Memory,
  MemoryMeta,
  MemoryType,
  CreateMemoryInput,
  UpdateMemoryInput,
} from "./types.js";
import { MEMORY_TYPES, isValidMemoryId } from "./types.js";
import { getConfig, readVaultBytes, readVaultFile, vaultFileExists } from "./vault.js";
import { saveToVault } from "./sync.js";
import { forgetAccess, keepAccess, readAccess, readAccessOf, recordAccess, recordChange } from "./local-state.js";
import type { Access } from "./local-state.js";
import { VAULT_DIR } from "./auth.js";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.js";
import { parseMemoryFile } from "./normalize.js";

function generateId(): string {
  return `mem_${nanoid(12)}`;
}

function memoryPath(type: MemoryType, id: string): string {
  return `memories/${type}/${id}.md`;
}

function now(): string {
  return new Date().toISOString();
}

/** `extra` has fields that Elefante doesn't know, which people may have added for other programs. */
function serializeMemory(memory: Memory, extra: Record<string, unknown> = {}): string {
  // Counters stay on this computer: writing them here would change synced files on every search
  const { body, access_count: _count, last_accessed_at: _last, ...frontmatterData } = memory;
  const unknown = Object.entries(extra).filter(([field]) => !Object.hasOwn(memory, field));
  return stringifyFrontmatter(body, { ...frontmatterData, ...Object.fromEntries(unknown) });
}

export function readMemoryFile(path: string, type: MemoryType, id: string): Memory {
  try {
    const bytes = readVaultBytes(path);
    if (!bytes) throw new Error("it is gone");
    // An update would write such a file back damaged
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("it is not UTF-8 text");
    return parseMemoryFile(bytes.toString("utf-8"), type, id, statSync(join(VAULT_DIR, path)).mtime);
  } catch (err) {
    // The rest of a YAML error is a drawing of the place
    const reason = (err instanceof Error ? err.message : String(err)).split("\n")[0].replace(/:$/, "");
    throw new Error(`${path} can't be read: ${reason}`, { cause: reason });
  }
}

/** Counters live in local state. Files written by v0.1 may still carry their own. */
function withAccess(memory: Memory, access: Access | null | undefined): Memory {
  return access ? { ...memory, ...access } : memory;
}

function checkBodyLength(body: string): void {
  const max = getConfig().memory.max_body_length;
  if (max > 0 && body.length > max) {
    throw new Error(`Body exceeds max length of ${max} characters`);
  }
}

export async function createMemory(input: CreateMemoryInput): Promise<Memory> {
  checkBodyLength(input.body);
  const timestamp = now();
  const memory: Memory = {
    id: generateId(),
    type: input.type,
    name: input.name,
    body: input.body,
    description: input.description ?? null,
    profile: input.profile ?? null,
    importance: 0,
    tags: input.tags ?? [],
    created_at: timestamp,
    updated_at: timestamp,
    last_accessed_at: null,
    author: input.author ?? "unknown",
    access_count: 0,
  };

  await saveToVault(() => {
    const content = serializeMemory(memory);
    return {
      result: memory,
      message: `remember: ${memory.name}`,
      files: { [memoryPath(memory.type, memory.id)]: content },
      onSaved: () => recordChange("create", memory, content),
    };
  });
  return memory;
}

/** Where the memory is, or null. */
function findMemoryFile(id: string): { path: string; type: MemoryType } | null {
  // Everything that builds a path from an ID looks the memory up here first
  if (!isValidMemoryId(id)) return null;

  for (const type of MEMORY_TYPES) {
    const path = memoryPath(type, id);
    if (vaultFileExists(path)) return { path, type };
  }
  return null;
}

export function readMemory(id: string): Memory | null {
  const file = findMemoryFile(id);
  return file && withAccess(readMemoryFile(file.path, file.type, id), readAccessOf(id));
}

/** Counts an access, on this computer only. */
export function touchMemory(id: string): void {
  const memory = readMemory(id);
  if (memory) recordAccess(memory);
}

export async function updateMemory(input: UpdateMemoryInput): Promise<Memory | null> {
  if (input.body !== undefined) checkBodyLength(input.body);

  return saveToVault(() => {
    const memory = readMemory(input.id);
    if (!memory) return null;
    const oldPath = memoryPath(memory.type, input.id);
    const { data } = parseFrontmatter(readVaultFile(oldPath));

    if (input.name !== undefined) memory.name = input.name;
    if (input.type !== undefined) memory.type = input.type;
    if (input.body !== undefined) memory.body = input.body;
    if (input.description !== undefined) memory.description = input.description;
    if (input.tags !== undefined) memory.tags = input.tags;
    memory.updated_at = now();

    const newPath = memoryPath(memory.type, input.id);
    const content = serializeMemory(memory, data);
    return {
      result: memory,
      message: `update: ${memory.name}`,
      files: { [oldPath]: null, [newPath]: content }, // the same path unless the type changed
      onSaved: () => {
        keepAccess(memory.id, memory);
        recordChange("update", memory, content);
      },
    };
  });
}

export async function deleteMemory(id: string): Promise<boolean> {
  const deleted = await saveToVault(() => {
    const file = findMemoryFile(id);
    if (!file) return null;
    const content = readVaultFile(file.path);
    let name: string | null = null;
    try {
      name = readMemoryFile(file.path, file.type, id).name;
    } catch {
      // A file that can't be read can still be deleted
    }
    return {
      result: true,
      message: `forget: ${name ?? id}`,
      files: { [file.path]: null },
      onSaved: () => {
        recordChange("delete", { id, type: file.type, name }, content);
        forgetAccess(id);
      },
    };
  });
  return deleted ?? false;
}

export interface MemoryFile {
  path: string;
  type: MemoryType;
  id: string;
  /** Changes whenever the file does. */
  stamp: string;
}

/** A file in a memory folder that is not used as a memory, and why. */
export interface SkippedFile {
  path: string;
  reason: string;
}

/** Null when nothing was skipped. */
export function describeSkippedFiles(skipped: SkippedFile[]): string | null {
  if (skipped.length === 0) return null;
  const shown = skipped.slice(0, 5).map(({ path, reason }) => `- ${path}: ${reason}`);
  if (skipped.length > shown.length) shown.push(`- and ${skipped.length - shown.length} more (see \`elefante status\`)`);
  return `${skipped.length === 1 ? "1 file in the vault is" : `${skipped.length} files in the vault are`} not used as a memory:\n${shown.join("\n")}`;
}

/** Every memory file in the vault. Other Markdown files there are added to `skipped`. */
export function listMemoryFiles(skipped: SkippedFile[] = []): MemoryFile[] {
  const files: MemoryFile[] = [];
  for (const type of MEMORY_TYPES) {
    const folder = `memories/${type}`;
    if (!vaultFileExists(folder)) continue;
    let names: string[];
    try {
      names = readdirSync(join(VAULT_DIR, folder)).sort();
    } catch {
      continue; // not a folder
    }
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const path = `${folder}/${name}`;
      const id = name.slice(0, -".md".length);
      if (!isValidMemoryId(id)) {
        skipped.push({ path, reason: "its name must start with mem_, such as mem_coffee.md" });
        continue;
      }
      try {
        const stat = lstatSync(join(VAULT_DIR, folder, name), { bigint: true });
        if (!stat.isFile()) {
          skipped.push({ path, reason: "it is a link or a folder" });
          continue;
        }
        const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
        files.push({ path, type, id, stamp });
      } catch {
        // deleted a moment ago
      }
    }
  }
  return files;
}

/** Markdown files that are nowhere a memory is looked for. */
export function listMisplacedFiles(): SkippedFile[] {
  const skipped: SkippedFile[] = [];
  const reason = `memories are .md files directly in memories/${MEMORY_TYPES.join(", memories/")}`;
  // Not readdir's `recursive`, which follows links out of the vault
  const scan = (folder: string, holdsMemories: boolean) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(VAULT_DIR, folder), { withFileTypes: true });
    } catch {
      return; // not readable
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = `${folder}/${entry.name}`;
      if (holdsMemories && entry.name.endsWith(".md")) continue; // listMemoryFiles looks at these
      if (entry.isDirectory()) scan(path, folder === "memories" && MEMORY_TYPES.includes(entry.name as MemoryType));
      else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) skipped.push({ path, reason });
    }
  };
  if (vaultFileExists("memories")) scan("memories", false);
  return skipped;
}

export function listAllMemories(): Memory[] {
  const access = readAccess();
  const memories: Memory[] = [];
  for (const { path, type, id } of listMemoryFiles()) {
    try {
      memories.push(withAccess(readMemoryFile(path, type, id), access.get(id)));
    } catch {
      // reported by listSkippedFiles
    }
  }
  return memories;
}

export function memoryToMeta(memory: Memory): MemoryMeta {
  return {
    id: memory.id,
    type: memory.type,
    name: memory.name,
    description: memory.description,
    profile: memory.profile,
    importance: memory.importance,
    tags: memory.tags,
    created_at: memory.created_at,
    updated_at: memory.updated_at,
    last_accessed_at: memory.last_accessed_at,
    author: memory.author,
    access_count: memory.access_count,
    path: memoryPath(memory.type, memory.id),
  };
}
