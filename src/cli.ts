#!/usr/bin/env node

import { createRequire } from "node:module";
import { Command } from "commander";
import { VaultBusyError } from "./lock.js";
import { createMemory, describeSkippedFiles, readMemory, deleteMemory, updateMemory, type SkippedFile } from "./memory.js";
import { countMemories, search, listMemories, listSkippedFiles, rebuildIndex } from "./indexer.js";
import { listChanges } from "./local-state.js";
import { flushBatch, sync } from "./sync.js";
import { VAULT_DIR } from "./auth.js";
import { init } from "./setup.js";
import * as vault from "./vault.js";
import { startMcpServer } from "./mcp-server.js";
import { DEV_API_PORT, startServer, viteDevUrl } from "./server.js";
import type { MemoryType } from "./types.js";
import { MEMORY_TYPES, isValidMemoryId } from "./types.js";
import { importClaudeMemories } from "./import-claude.js";
import { findAgent, AGENTS } from "./agents.js";
import { doctor } from "./doctor.js";
import { connectAgents, disconnectAgents, printConnection, setup } from "./onboarding.js";
import { closeTerminal, commandName, displayPath } from "./terminal.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const program = new Command();

program
  .name("elefante")
  .description("An open, local-first memory protocol for MCP agents")
  .version(pkg.version);

const agentNames = AGENTS.map((a) => a.id).join(", ");

program
  .command("setup")
  .description("Create a vault and connect your agents to it. Run it again to update")
  .option("-y, --yes", "Connect every agent found, without questions")
  .option("--allow-tools", "Let Claude Code use Elefante without asking, except to delete")
  .option("--no-allow-tools", "Don't offer that")
  .option("--import", "Copy the memories that Claude Code keeps itself")
  .option("--no-import", "Don't offer that")
  .action(async (opts) => {
    if (!(await setup(opts))) process.exitCode = 1;
  });

program
  .command("connect")
  .description("Connect agents to your vault")
  .argument("[agents...]", `Which ones (${agentNames}). All that are installed otherwise`)
  .option("-y, --yes", "Without questions")
  .option("--allow-tools", "Let Claude Code use Elefante without asking, except to delete")
  .option("--no-allow-tools", "Don't offer that")
  .option("--print", "Only show the settings for any other agent")
  .action(async (ids: string[], opts) => {
    if (opts.print) return printConnection();
    const { ok } = await connectAgents(ids.map(findAgent), opts);
    if (!ok) process.exitCode = 1;
  });

program
  .command("disconnect")
  .description("Remove Elefante from agents. Your memories stay")
  .argument("[agents...]", `Which ones (${agentNames}). All that are connected otherwise`)
  .option("-y, --yes", "Without questions")
  .action(async (ids: string[], opts) => {
    if (!(await disconnectAgents(ids.map(findAgent), opts))) process.exitCode = 1;
  });

program
  .command("doctor")
  .description("Check the vault, sync and your agents. Changes nothing")
  .action(async () => {
    if (!(await doctor())) process.exitCode = 1;
  });

program
  .command("init")
  .description("Create a vault in ~/.elefante/vault/, or complete the one that is there")
  .argument("[repo-url]", "Private Git repository to sync with. Can be added later")
  .action(async (repoUrl?: string) => {
    const result = await init(repoUrl);
    console.log(`${result.created ? "Vault created" : "The vault is ready"} at ${displayPath(VAULT_DIR)}`);
    if (!repoUrl) {
      if (!vault.usesGit()) console.log("It stays on this computer. To sync it later, run `elefante init <repo-url>`.");
    } else if (result.sync?.status === "ok") {
      console.log(`It syncs with ${vault.hideCredentials(repoUrl)}`);
    } else {
      console.error(`\nIt could not sync yet: ${result.sync?.message}`);
      if (result.sync?.status !== "offline") process.exitCode = 1;
    }
  });

program
  .command("status")
  .description("Show vault status")
  .action(async () => {
    const status = await vault.getStatus();
    if (!status.initialized) {
      console.log(`There is no vault yet. Run \`${commandName()} setup\`.`);
      return;
    }
    console.log(`Vault:     ${displayPath(VAULT_DIR)}`);
    if (status.sync === "git") {
      console.log(`Status:    ${status.clean ? "clean" : "dirty"}`);
      console.log(`Commit:    ${status.commit?.substring(0, 8) ?? "none"}`);
    } else {
      console.log(`Sync:      none, this computer only`);
    }
    if (status.problem) console.log(`Problem:   ${status.problem}. Run \`elefante sync\` to repair it or see what to do.`);
    let skipped: SkippedFile[] = [];
    let count = status.memoriesCount;
    try {
      skipped = listSkippedFiles();
      count = countMemories();
    } catch (err) {
      console.log(`Index:     not available. ${err instanceof Error ? err.message : err}`);
    }
    console.log(`Memories:  ${count}`);
    if (skipped.length > 0) {
      console.log(`\nNot used as memories:`);
      for (const { path, reason } of skipped) console.log(`  ${path}: ${reason}`);
    }
  });

program
  .command("list")
  .description("List memories")
  .option("-t, --type <type>", "Filter by type (user, feedback, project, reference)")
  .option("-p, --profile <profile>", "Filter by profile")
  .option("-s, --sort <sort>", "Sort by (updated, importance, created)", "updated")
  .option("-l, --limit <n>", "Max results", "20")
  .action(async (opts) => {
    ensureInit();
    const metas = listMemories(
      {
        type: validateType(opts.type),
        profile: opts.profile,
        sort: opts.sort,
      },
      parseLimit(opts.limit, 20)
    );

    printSkippedFiles();
    if (metas.length === 0) {
      console.log("No memories found.");
      return;
    }

    for (const m of metas) {
      const desc = m.description ? ` — ${m.description}` : "";
      console.log(`  [${m.type.padEnd(9)}] ${m.name} (${m.id})${desc}`);
    }
    console.log(`\n${metas.length} memories`);
  });

program
  .command("search")
  .description("Search memories")
  .argument("<query>", "Search query")
  .option("-t, --type <type>", "Filter by type")
  .option("-p, --profile <profile>", "Filter by profile")
  .option("-l, --limit <n>", "Max results", "10")
  .action(async (query: string, opts) => {
    ensureInit();
    const results = await search(
      query,
      { type: validateType(opts.type), profile: opts.profile },
      parseLimit(opts.limit, 20)
    );

    printSkippedFiles();
    if (results.length === 0) {
      console.log("No memories found.");
      return;
    }

    for (const r of results) {
      const body = r.memory.body.substring(0, 100).replace(/\n/g, " ");
      console.log(`  [${r.memory.type.padEnd(9)}] ${r.memory.name} (${r.memory.id})`);
      console.log(`             ${body}${r.memory.body.length > 100 ? "..." : ""}`);
      console.log();
    }
    console.log(`${results.length} results`);
  });

program
  .command("read")
  .description("Read a specific memory")
  .argument("<id>", "Memory ID")
  .action(async (id: string) => {
    ensureInit();
    ensureValidId(id);
    const memory = readMemory(id);
    if (!memory) {
      console.error(`Memory ${id} not found`);
      process.exit(1);
    }

    console.log(`# ${memory.name}`);
    console.log(`Type: ${memory.type} | ID: ${memory.id}`);
    if (memory.description) console.log(`Description: ${memory.description}`);
    if (memory.profile) console.log(`Profile: ${memory.profile}`);
    if (memory.tags.length > 0) console.log(`Tags: ${memory.tags.join(", ")}`);
    console.log(`Importance: ${memory.importance} | Updated: ${memory.updated_at}`);
    console.log(`---`);
    console.log(memory.body);
  });

program
  .command("add")
  .description("Create a new memory")
  .requiredOption("-n, --name <name>", "Memory title")
  .requiredOption("-t, --type <type>", "Memory type (user, feedback, project, reference)")
  .requiredOption("-b, --body <body>", "Memory content")
  .option("-d, --description <desc>", "One-line description")
  .option("-p, --profile <profile>", "Profile scope")
  .option("--tags <tags>", "Comma-separated tags")
  .action(async (opts) => {
    ensureInit();
    const type = validateType(opts.type);
    if (!type) {
      console.error(`Invalid type: ${opts.type}. Must be one of: ${MEMORY_TYPES.join(", ")}`);
      process.exit(1);
    }
    const memory = await createMemory({
      name: opts.name,
      type,
      body: opts.body,
      description: opts.description,
      profile: opts.profile,
      tags: opts.tags?.split(",").map((t: string) => t.trim()),
    });
    console.log(`Created memory ${memory.id}: "${memory.name}" (${memory.type})`);
  });

program
  .command("delete")
  .description("Delete a memory")
  .argument("<id>", "Memory ID")
  .action(async (id: string) => {
    ensureInit();
    ensureValidId(id);
    const deleted = await deleteMemory(id);
    if (!deleted) {
      console.error(`Memory ${id} not found`);
      process.exit(1);
    }
    console.log(`Deleted memory ${id}`);
  });

program
  .command("sync")
  .description("Pull remote changes, push local changes")
  .action(async () => {
    ensureInit();
    const result = await sync();
    if (result.status !== "ok") {
      console.error(`Sync failed: ${result.message}`);
      process.exit(1);
    }
    console.log(`Synced. ${result.message}.`);
  });

program
  .command("import")
  .description("Import memories from another source")
  .requiredOption("--from <source>", "Source to import from (claude)")
  .option("--dry-run", "Preview what would be imported without writing")
  .option("-t, --type <type>", "Type for memories that have none (they are left out otherwise)")
  .option("--global", "Import memories about an unknown project for every project (they are left out otherwise)")
  .action(async (opts) => {
    ensureInit();
    if (opts.from !== "claude") {
      console.error(`Unknown source: ${opts.from}. Supported: claude`);
      process.exit(1);
    }
    const { errors } = await importClaudeMemories({ dryRun: opts.dryRun, type: validateType(opts.type), global: opts.global });
    if (errors > 0) process.exitCode = 1;
  });

program
  .command("reindex")
  .description("Rebuild the local search index from the Markdown files")
  .action(async () => {
    ensureInit();
    await rebuildIndex();
    console.log("Index rebuilt.");
    printSkippedFiles();
  });

program
  .command("log")
  .description("Show the changes saved on this computer, including deleted memories")
  .argument("[id]", "Only this memory")
  .option("-l, --limit <n>", "Show only the last n changes")
  .option("--json", "One JSON object per line, with the full text (use it as a backup)")
  .action((id: string | undefined, opts) => {
    ensureInit();
    const changes = listChanges({ id, limit: opts.limit ? parseLimit(opts.limit, 20) : undefined });
    if (!opts.json && changes.length === 0) console.log("No changes recorded.");
    for (const c of changes) {
      console.log(opts.json ? JSON.stringify(c) : `  ${c.at}  ${c.action.padEnd(6)}  ${c.name ?? "(no name)"} (${c.id})`);
    }
  });

program
  .command("serve")
  .description("Start the web dashboard")
  .option("-p, --port <port>", "Port number (default: random)")
  .option("--no-open", "Don't open the browser")
  .option("--dev", `Serve the API for the Vite dev server, on port ${DEV_API_PORT} (used by npm run dev)`)
  .action(async (opts) => {
    ensureInit();
    if (opts.dev && opts.port) {
      console.error(`--dev always uses port ${DEV_API_PORT}. Remove --port.`);
      process.exit(1);
    }
    const port = opts.dev ? DEV_API_PORT : opts.port ? parseInt(opts.port, 10) : undefined;
    try {
      const { url } = await startServer({ port, open: opts.open && !opts.dev });
      console.log(`\nElefante dashboard`);
      console.log(`${opts.dev ? viteDevUrl(url) : url}\n`);
      console.log(`Press Ctrl+C to stop.`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        const fix = opts.dev ? "Stop the program using it." : "Choose another one, or leave out --port.";
        console.error(`Port ${port} is already in use. ${fix}`);
      } else {
        console.error(`Error: ${err instanceof Error ? err.message : err}`);
      }
      process.exit(1); // npm run dev relies on this to stop Vite too
    }
  });

program
  .command("mcp")
  .description("Start MCP stdio server")
  .action(async () => {
    await startMcpServer();
  });

/** Problems that people run into, in words. Never a stack trace. */
function describeError(err: unknown): string {
  const { code, path } = err as NodeJS.ErrnoException;
  if (path && (code === "EACCES" || code === "EPERM" || code === "EROFS")) {
    return `Elefante is not allowed to use ${path}. Check the permissions of that file or folder.`;
  }
  if (code === "ENOSPC") return "The disk is full.";
  return vault.hideCredentials(err instanceof Error ? err.message : String(err));
}

function printSkippedFiles(): void {
  const note = describeSkippedFiles(listSkippedFiles());
  if (note) console.error(`${note}\n`);
}

function ensureInit(): void {
  if (!vault.isInitialized()) {
    console.error(`There is no vault yet. Run \`${commandName()} setup\` first.`);
    process.exit(1);
  }
}

function ensureValidId(id: string): void {
  if (!isValidMemoryId(id)) {
    console.error(`Invalid memory ID: ${id}. Expected something like mem_abc123def456.`);
    process.exit(1);
  }
}

function validateType(type?: string): MemoryType | undefined {
  if (!type) return undefined;
  if (MEMORY_TYPES.includes(type as MemoryType)) return type as MemoryType;
  console.error(`Invalid type: ${type}. Must be one of: ${MEMORY_TYPES.join(", ")}`);
  process.exit(1);
}

function parseLimit(value: string, fallback: number): number {
  const n = parseInt(value, 10);
  if (isNaN(n) || n < 1) return fallback;
  return n;
}

try {
  await program.parseAsync();
  // A batched save would otherwise wait for a timer that never fires
  await flushBatch().catch((err) => {
    // Its message says to try again, which would save it twice
    const reason = err instanceof VaultBusyError ? "Another Elefante process is using the vault." : err instanceof Error ? err.message : err;
    console.error(`Saved, but not committed yet. The next save or sync will do it. ${reason}`);
  });
} catch (err) {
  console.error(`Error: ${describeError(err)}`);
  process.exitCode = 1;
} finally {
  closeTerminal();
}
