import { readdirSync } from "node:fs";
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
import {
  readVaultFile,
  writeVaultFile,
  deleteVaultFile,
  vaultFileExists,
  commitOrBatch,
  addToBatch,
  pullBeforeWrite,
  getConfig,
} from "./vault.js";
import { VAULT_DIR } from "./auth.js";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.js";
import { rebuildIndex } from "./indexer.js";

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
  const { body, ...frontmatterData } = memory;
  return stringifyFrontmatter(body, frontmatterData);
}

/**
 * The file's location decides its ID and type. Frontmatter can disagree after a hand edit,
 * or be hostile, and trusting it would make update and delete act on another file.
 */
function parseMemoryFile(content: string, type: MemoryType, id: string): Memory {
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

export async function createMemory(input: CreateMemoryInput): Promise<Memory> {
  const config = getConfig();
  const id = generateId();
  const timestamp = now();

  if (config.memory.max_body_length > 0 && input.body.length > config.memory.max_body_length) {
    throw new Error(`Body exceeds max length of ${config.memory.max_body_length} characters`);
  }

  const memory: Memory = {
    id,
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

  await pullBeforeWrite();

  const path = memoryPath(memory.type, id);
  writeVaultFile(path, serializeMemory(memory));

  if (config.index.auto_rebuild) {
    await rebuildIndex();
  }

  await commitOrBatch(`remember: ${memory.name}`, [path, "index/"]);

  return memory;
}

export function readMemory(id: string): Memory | null {
  // Update, delete and touch all look the memory up here before building a path from its ID
  if (!isValidMemoryId(id)) return null;

  for (const type of MEMORY_TYPES) {
    const path = memoryPath(type, id);
    if (vaultFileExists(path)) {
      const content = readVaultFile(path);
      return parseMemoryFile(content, type, id);
    }
  }
  return null;
}

export async function touchMemory(id: string): Promise<void> {
  const memory = readMemory(id);
  if (!memory) return;

  memory.access_count += 1;
  memory.last_accessed_at = now();

  const path = memoryPath(memory.type, id);
  writeVaultFile(path, serializeMemory(memory));
  // Always batch touches — they're low-priority metadata updates
  addToBatch([path]);
}

export async function updateMemory(input: UpdateMemoryInput): Promise<Memory | null> {
  await pullBeforeWrite();

  const existing = readMemory(input.id);
  if (!existing) return null;

  const config = getConfig();
  if (input.body !== undefined && config.memory.max_body_length > 0 && input.body.length > config.memory.max_body_length) {
    throw new Error(`Body exceeds max length of ${config.memory.max_body_length} characters`);
  }

  const oldType = existing.type;
  const oldPath = memoryPath(oldType, input.id);

  if (input.name !== undefined) existing.name = input.name;
  if (input.type !== undefined) existing.type = input.type;
  if (input.body !== undefined) existing.body = input.body;
  if (input.description !== undefined) existing.description = input.description;
  if (input.tags !== undefined) existing.tags = input.tags;
  existing.updated_at = now();

  const newPath = memoryPath(existing.type, input.id);

  writeVaultFile(newPath, serializeMemory(existing));

  // If type changed, delete the old file, but only once the new one is written
  if (oldType !== existing.type) {
    deleteVaultFile(oldPath);
  }

  if (config.index.auto_rebuild) {
    await rebuildIndex();
  }

  const filesToCommit = oldType !== existing.type
    ? [oldPath, newPath, "index/"]
    : [newPath, "index/"];

  await commitOrBatch(`update: ${existing.name}`, filesToCommit);

  return existing;
}

export async function deleteMemory(id: string): Promise<boolean> {
  await pullBeforeWrite();

  const memory = readMemory(id);
  if (!memory) return false;

  const path = memoryPath(memory.type, id);

  deleteVaultFile(path);

  const config = getConfig();
  if (config.index.auto_rebuild) {
    await rebuildIndex();
  }

  await commitOrBatch(`forget: ${memory.name}`, [path, "index/"]);

  return true;
}

export function listAllMemories(): Memory[] {
  const memories: Memory[] = [];

  for (const type of MEMORY_TYPES) {
    const dir = join(VAULT_DIR, "memories", type);
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.startsWith("mem_") && f.endsWith(".md"));
    } catch {
      continue;
    }

    for (const file of files) {
      const id = file.slice(0, -".md".length);
      if (!isValidMemoryId(id)) continue; // readMemory couldn't open it
      const path = `memories/${type}/${file}`;
      try {
        const content = readVaultFile(path);
        memories.push(parseMemoryFile(content, type, id));
      } catch {
        // skip malformed files
      }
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
