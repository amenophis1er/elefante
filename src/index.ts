export type {
  Memory,
  MemoryMeta,
  MemoryType,
  VaultConfig,
  SearchResult,
  CreateMemoryInput,
  UpdateMemoryInput,
  SearchMemoryInput,
  ListMemoryInput,
} from "./types.js";

export { MEMORY_TYPES } from "./types.js";
export { createMemory, readMemory, updateMemory, deleteMemory, listAllMemories } from "./memory.js";
export { search, listMemories, rebuildIndex } from "./indexer.js";
export { init } from "./setup.js";
export { isInitialized, getStatus, getConfig } from "./vault.js";
export { pull, sync, flushBatch } from "./sync.js";
export { listChanges } from "./local-state.js";
export { resolveAuth } from "./auth.js";
export { startMcpServer } from "./mcp-server.js";
export { buildContext } from "./context.js";
export { detectProfile, normalizeRemote } from "./profile.js";
export { discoverClaudeMemories, importClaudeMemories } from "./import-claude.js";
