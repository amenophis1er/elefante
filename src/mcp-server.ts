import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { DEFAULT_VAULT_CONFIG, MEMORY_TYPES, memoryIdSchema } from "./types.js";
import { createMemory, readMemory, updateMemory, deleteMemory } from "./memory.js";
import { search, listMemories, listSkippedFiles } from "./indexer.js";
import { describeSkippedFiles } from "./memory.js";
import { VAULT_DIR } from "./auth.js";
import { isInitialized, getConfig } from "./vault.js";
import { flushBatch, pull, sync } from "./sync.js";
import { buildContext } from "./context.js";
import { detectProfile } from "./profile.js";

const START_WAIT_MS = 4_000;

// For agents that ask before they use a tool that changes something
const READS = { readOnlyHint: true, openWorldHint: false };
const ADDS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const CHANGES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function resolveAuthor(server: McpServer): string {
  const client = server.server.getClientVersion();
  if (!client?.name) return "unknown";
  return client.version ? `${client.name}/${client.version}` : client.name;
}

/** Tells the agent what to do, because a user can't see why a server stopped. */
function noVaultMessage(): string {
  let command = "npx -y elefante-mcp init";
  if (process.env.ELEFANTE_VAULT_DIR) {
    // The user's terminal may not have this setting
    command = process.platform === "win32"
      ? `$env:ELEFANTE_VAULT_DIR='${VAULT_DIR.replace(/'/g, "''")}'; ${command}` // PowerShell
      : `ELEFANTE_VAULT_DIR='${VAULT_DIR.replace(/'/g, "'\\''")}' ${command}`;
  }
  return (
    `Elefante has no vault on this computer yet, so nothing can be remembered or found. ` +
    `Ask the user to run this once in a terminal: ${command}\n` +
    `To sync with their other devices, they add the address of a private Git repository at the end. ` +
    `Nothing needs to be restarted afterwards: try again when they are done.`
  );
}

export async function startMcpServer(): Promise<void> {
  const hasVault = isInitialized();
  const syncs = !process.env.ELEFANTE_NO_SYNC; // `doctor` only looks
  if (hasVault && syncs) {
    // Agents give up on a server that takes long to start (Codex after 10 seconds). Then the
    // sync goes on in the background, and the agent starts with the memories that are here.
    const pulled = pull().then((result) => {
      if (result.status !== "ok") console.error(`Elefante could not sync: ${result.message}`);
    });
    await Promise.race([pulled, sleep(START_WAIT_MS, undefined, { ref: false })]);
  } else if (!hasVault) {
    console.error("Elefante has no vault yet. Run `elefante init`.");
  }

  // Auto-detect project profile from cwd
  const detectedProfile = await detectProfile();
  const contextBlock = hasVault ? buildContext({ profile: detectedProfile ?? undefined }) : noVaultMessage();
  const skippedNote = hasVault ? noteSkippedFiles() : null;

  const profileNote = detectedProfile
    ? `Current project profile: "${detectedProfile}". Memories written without an explicit profile will be scoped to this project. Use profile: "global" to store a memory that applies everywhere.`
    : "No project detected. Memories will be stored globally.";

  const server = new McpServer(
    {
      name: "elefante",
      version: pkg.version,
    },
    {
      instructions: [
        `You have access to Elefante v${pkg.version}, a persistent memory vault of Markdown files.`,
        profileNote,
        "When the user asks you to remember something, store it using memory_write. Do so even if you have a memory of your own: the user connected Elefante so that all their agents share one memory, and the others can't see yours.",
        "When the user asks about their preferences, past decisions, or project context, search with memory_search first.",
        "When the user says 'what do you know about me' or similar, use memory_list or memory_search.",
        "Memories of type 'user' or 'feedback' are typically global (apply to all projects). Memories of type 'project' or 'reference' are typically project-scoped.",
        "When the user corrects your approach or confirms a non-obvious choice, silently store it as a feedback memory (type: 'feedback', profile: 'global'). Do not ask permission. Only store guidance that would be useful in future sessions.",
        "",
        ...(hasVault ? ["Here is the current memory context loaded from the vault:", ""] : []),
        contextBlock,
        ...(skippedNote ? ["", `${skippedNote}\nTell the user about it if they miss a memory or ask about their vault.`] : []),
      ].join("\n"),
    }
  );

  server.tool(
    "memory_write",
    "Save something to remember in later sessions. All of the user's agents can find it, unlike what you keep in a memory of your own. Use it when the user asks to remember something, or corrects how you work. Use type 'user' for user preferences/facts, 'feedback' for behavioral guidance, 'project' for active work context, 'reference' for external resource pointers." +
      (detectedProfile
        ? ` Current project: "${detectedProfile}". Omit profile to auto-scope to this project. Set profile to "global" for cross-project memories (user preferences, feedback).`
        : ""),
    {
      name: z.string().min(1).max(100).describe("Short title for the memory (1-100 chars)"),
      type: z.enum(MEMORY_TYPES).describe("Memory type"),
      body: z.string().min(1).describe("Memory content"),
      description: z.string().max(200).optional().describe("One-line description (max 200 chars)"),
      profile: z.string().optional().describe("Profile scope. Omit to auto-scope to current project. Use 'global' for cross-project memories."),
      tags: z.array(z.string()).optional().describe("Free-form tags"),
    },
    ADDS,
    async (args) => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        // Resolve profile: "global" → no profile (null), omitted → detected project
        let resolvedProfile: string | undefined;
        if (args.profile === "global") {
          resolvedProfile = undefined; // createMemory treats undefined as null (global)
        } else {
          resolvedProfile = args.profile ?? detectedProfile ?? undefined;
        }

        const memory = await createMemory({ ...args, profile: resolvedProfile, author: resolveAuthor(server) });
        const scope = memory.profile ? `scoped to ${memory.profile}` : "global";
        return {
          content: [
            {
              type: "text" as const,
              text: `Stored memory ${memory.id}: "${memory.name}" (${memory.type}, ${scope})`,
            },
          ],
        };
      } catch (err) {
        return errorResult(`Failed to write memory: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  server.tool(
    "memory_read",
    "Retrieve a specific memory by its ID.",
    {
      id: memoryIdSchema.describe("Memory ID (e.g. mem_abc123def456)"),
    },
    READS,
    async ({ id }) => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        const memory = readMemory(id);
        if (!memory) {
          return errorResult(`Memory ${id} not found`);
        }
        return {
          content: [
            {
              type: "text" as const,
              text: formatMemory(memory),
            },
          ],
        };
      } catch (err) {
        return errorResult(`Failed to read memory: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  server.tool(
    "memory_search",
    "Search what the user and their agents have saved: preferences, past decisions, project facts. Use it before you answer a question about any of these. Returns memories ranked by relevance.",
    {
      query: z.string().min(1).describe("Search query"),
      type: z.enum(MEMORY_TYPES).optional().describe("Filter by memory type"),
      profile: z.string().optional().describe("Filter by profile. Omit to search current project + global. Use 'all' for everything, 'global' for global-only."),
      limit: z.number().int().min(1).max(50).default(10).describe("Max results"),
    },
    READS,
    async ({ query, type, profile, limit }) => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        const resolvedProfile = resolveProfileFilter(profile, detectedProfile);
        const results = await search(query, { type, profile: resolvedProfile }, limit);
        if (results.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No memories found matching your query." }],
          };
        }
        const text = results
          .map((r, i) => `${i + 1}. [${r.memory.type}] **${r.memory.name}** (${r.memory.id})\n   ${truncate(r.memory.body, 200)}`)
          .join("\n\n");
        return {
          content: [{ type: "text" as const, text: `Found ${results.length} memories:\n\n${text}` }],
        };
      } catch (err) {
        return errorResult(`Search failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  server.tool(
    "memory_list",
    "List memories in the vault. Returns metadata only (no body). Use memory_read to get full content.",
    {
      type: z.enum(MEMORY_TYPES).optional().describe("Filter by memory type"),
      profile: z.string().optional().describe("Filter by profile. Omit to list current project + global. Use 'all' for everything, 'global' for global-only."),
      sort: z.enum(["updated", "importance", "created"]).default("updated").describe("Sort order"),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results"),
      offset: z.number().int().min(0).default(0).describe("Offset for pagination"),
    },
    READS,
    async ({ type, profile, sort, limit, offset }) => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        const resolvedProfile = resolveProfileFilter(profile, detectedProfile);
        const metas = listMemories({ type, profile: resolvedProfile, sort }, limit, offset);
        const skippedNote = noteSkippedFiles();
        const note = skippedNote ? `\n\n${skippedNote}` : "";
        if (metas.length === 0) {
          return {
            content: [{ type: "text" as const, text: `No memories found.${note}` }],
          };
        }
        const text = metas
          .map((m) => `- [${m.type}] **${m.name}** (${m.id})${m.description ? ` — ${m.description}` : ""}`)
          .join("\n");
        return {
          content: [{ type: "text" as const, text: `${metas.length} memories:\n\n${text}${note}` }],
        };
      } catch (err) {
        return errorResult(`List failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  server.tool(
    "memory_update",
    "Update an existing memory. Only provided fields are changed.",
    {
      id: memoryIdSchema.describe("Memory ID to update"),
      name: z.string().min(1).max(100).optional().describe("New title"),
      type: z.enum(MEMORY_TYPES).optional().describe("New type"),
      body: z.string().min(1).optional().describe("New content"),
      description: z.string().max(200).optional().describe("New description"),
      tags: z.array(z.string()).optional().describe("New tags"),
    },
    CHANGES,
    async (args) => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        const memory = await updateMemory(args);
        if (!memory) {
          return errorResult(`Memory ${args.id} not found`);
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `Updated memory ${memory.id}: "${memory.name}"`,
            },
          ],
        };
      } catch (err) {
        return errorResult(`Update failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  server.tool(
    "memory_delete",
    "Delete a memory. Its content stays in the change log on this computer, and in Git history if the vault uses Git.",
    {
      id: memoryIdSchema.describe("Memory ID to delete"),
    },
    CHANGES,
    async ({ id }) => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        const deleted = await deleteMemory(id);
        if (!deleted) {
          return errorResult(`Memory ${id} not found`);
        }
        return {
          content: [{ type: "text" as const, text: `Deleted memory ${id}` }],
        };
      } catch (err) {
        return errorResult(`Delete failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  server.tool(
    "memory_sync",
    "Pull the latest changes from the remote vault. Use this when you suspect another device or agent has written memories since the session started.",
    {},
    ADDS,
    async () => {
      if (!isInitialized()) return errorResult(noVaultMessage());
      try {
        const result = await sync();
        if (result.status !== "ok") {
          return errorResult(`Sync failed: ${result.message}`);
        }
        return {
          content: [{ type: "text" as const, text: `Vault synced. ${result.message}.` }],
        };
      } catch (err) {
        return errorResult(`Sync failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Background sync loop
  let config = DEFAULT_VAULT_CONFIG;
  try {
    config = getConfig();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err); // saving reports it too
  }
  const pollMs = Math.max(config.sync.poll_interval_s, 10) * 1000;

  let syncing = false;
  const syncTimer = setInterval(() => {
    if (!syncs || syncing || !isInitialized()) return; // the remote can be slow
    syncing = true;
    sync().catch(() => {}).finally(() => (syncing = false));
  }, pollMs);
  // Only the connection keeps the server running, so it ends when the client is gone
  syncTimer.unref();
  // Everything has finished by then, apart from saves that wait for the next batch
  process.once("beforeExit", () => void flushBatch().catch(() => {}));
  // A client that is gone can't read replies. That must not stop a save halfway.
  process.stdout.on("error", () => {});

  // Clean up on server close (chain with existing handler)
  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    clearInterval(syncTimer);
    flushBatch().catch(() => {});
    prevOnClose?.();
  };

  // Clean up on process signals
  const cleanup = () => {
    clearInterval(syncTimer);
    flushBatch().then(() => process.exit(0)).catch(() => process.exit(0));
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
}

/** Files that people may be missing. A problem with them must not stop anything else. */
function noteSkippedFiles(): string | null {
  try {
    return describeSkippedFiles(listSkippedFiles());
  } catch {
    return null;
  }
}

/**
 * Resolve the profile filter for search/list operations.
 * - "all" → undefined (no filter, return everything)
 * - "global" → "__global__" (sentinel that indexer treats as null-only)
 * - omitted → detected profile (current project + global)
 * - explicit value → use as-is
 */
function resolveProfileFilter(
  profile: string | undefined,
  detectedProfile: string | null
): string | undefined {
  if (profile === "all") return undefined;
  if (profile === "global") return "__global__";
  return profile ?? detectedProfile ?? undefined;
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength - 3) + "...";
}

function formatMemory(memory: {
  id: string;
  type: string;
  name: string;
  description: string | null;
  body: string;
  profile: string | null;
  importance: number;
  tags: string[];
  created_at: string;
  updated_at: string;
}): string {
  const lines = [
    `# ${memory.name}`,
    `**ID:** ${memory.id}`,
    `**Type:** ${memory.type}`,
  ];
  if (memory.description) lines.push(`**Description:** ${memory.description}`);
  if (memory.profile) lines.push(`**Profile:** ${memory.profile}`);
  if (memory.tags.length > 0) lines.push(`**Tags:** ${memory.tags.join(", ")}`);
  lines.push(`**Importance:** ${memory.importance}`);
  lines.push(`**Updated:** ${memory.updated_at}`);
  lines.push("");
  lines.push(memory.body);
  return lines.join("\n");
}
