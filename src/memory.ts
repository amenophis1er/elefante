import { lstatSync, readdirSync } from "node:fs";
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
import { deleteVaultFile, getConfig, readVaultFile, vaultFileExists, writeVaultFile } from "./vault.js";
import { saveToVault } from "./sync.js";
import { forgetAccess, keepAccess, readAccess, readAccessOf, recordAccess, recordChange } from "./local-state.js";
import type { Access } from "./local-state.js";
import { VAULT_DIR } from "./auth.js";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.js";

function generateId(): string {
  return `mem_${nanoid(12)}`;
}

function memoryPath(type: MemoryType, id: string): string {
  return `memories/${type}/${id}.md`;
}

function now(): string {
  return new Date().toISOString();
}

function serializeMemory(memory: Memory): string {
  // Counters stay on this computer: writing them here would change synced files on every search
  const { body, access_count: _count, last_accessed_at: _last, ...frontmatterData } = memory;
  return stringifyFrontmatter(body, frontmatterData);
}

/**
 * The file's location decides its ID and type. Frontmatter can disagree after a hand edit,
 * or be hostile, and trusting it would make update and delete act on another file.
 */
export function parseMemoryFile(content: string, type: MemoryType, id: string): Memory {
  const { data, body } = parseFrontmatter(content);
  return {
    id,
    type,
    name: data.name,
    body: body.trim(),
    description: data.description ?? null,
    profile: data.profile ?? null,
    importance: data.importance ?? 0,
    tags: data.tags ?? [],
    created_at: data.created_at,
    updated_at: data.updated_at,
    last_accessed_at: data.last_accessed_at ?? null,
    author: data.author ?? "unknown",
    access_count: data.access_count ?? 0,
  };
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
    const path = memoryPath(memory.type, memory.id);
    const content = serializeMemory(memory);
    writeVaultFile(path, content);
    recordChange("create", memory, content);
    return { result: memory, message: `remember: ${memory.name}`, files: [path] };
  });
  return memory;
}

/** The memory's path and file content, or null. */
function findMemoryFile(id: string): { path: string; type: MemoryType; content: string } | null {
  // Everything that builds a path from an ID looks the memory up here first
  if (!isValidMemoryId(id)) return null;

  for (const type of MEMORY_TYPES) {
    const path = memoryPath(type, id);
    if (vaultFileExists(path)) return { path, type, content: readVaultFile(path) };
  }
  return null;
}

export function readMemory(id: string): Memory | null {
  const file = findMemoryFile(id);
  return file && withAccess(parseMemoryFile(file.content, file.type, id), readAccessOf(id));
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

    if (input.name !== undefined) memory.name = input.name;
    if (input.type !== undefined) memory.type = input.type;
    if (input.body !== undefined) memory.body = input.body;
    if (input.description !== undefined) memory.description = input.description;
    if (input.tags !== undefined) memory.tags = input.tags;
    memory.updated_at = now();

    const newPath = memoryPath(memory.type, input.id);
    const content = serializeMemory(memory);
    keepAccess(memory.id, memory);
    writeVaultFile(newPath, content);
    // If the type changed, delete the old file, but only once the new one is written
    if (newPath !== oldPath) deleteVaultFile(oldPath);
    recordChange("update", memory, content);

    return { result: memory, message: `update: ${memory.name}`, files: [...new Set([oldPath, newPath])] };
  });
}

export async function deleteMemory(id: string): Promise<boolean> {
  const deleted = await saveToVault(() => {
    const file = findMemoryFile(id);
    if (!file) return null;
    const memory = parseMemoryFile(file.content, file.type, id);
    deleteVaultFile(file.path);
    recordChange("delete", memory, file.content);
    forgetAccess(id);
    return { result: true, message: `forget: ${memory.name}`, files: [file.path] };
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

/** Every memory file in the vault. Links, and names that can't be an ID, are left out. */
export function listMemoryFiles(): MemoryFile[] {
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
      const id = name.slice(0, -".md".length);
      if (!name.endsWith(".md") || !isValidMemoryId(id)) continue;
      try {
        const stat = lstatSync(join(VAULT_DIR, folder, name), { bigint: true });
        if (!stat.isFile()) continue;
        const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
        files.push({ path: `${folder}/${name}`, type, id, stamp });
      } catch {
        // deleted a moment ago
      }
    }
  }
  return files;
}

export function listAllMemories(): Memory[] {
  const access = readAccess();
  const memories: Memory[] = [];
  for (const { path, type, id } of listMemoryFiles()) {
    try {
      memories.push(withAccess(parseMemoryFile(readVaultFile(path), type, id), access.get(id)));
    } catch {
      // skip malformed files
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
