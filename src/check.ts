import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Connection } from "./agents.js";
import { LAUNCHER, installedVersion, runningVersion } from "./local-copy.js";

const LIMIT_MS = 10_000; // what Codex allows

/** Starts Elefante the way an agent does. Throws with a reason when that doesn't work. */
async function withServer<T>(connection: Connection, extraEnv: Record<string, string>, fn: (call: (tool: string, args: Record<string, unknown>) => Promise<string>) => Promise<T>): Promise<T> {
  if (connection.args[0] === LAUNCHER && !installedVersion()) throw new Error("the copy of Elefante that it starts is missing or incomplete");
  const transport = new StdioClientTransport({
    command: connection.command,
    args: connection.args,
    env: { ...getDefaultEnvironment(), ...connection.env, ...extraEnv },
    cwd: homedir(),
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)));
  const client = new Client({ name: "elefante-setup", version: runningVersion() });
  try {
    await client.connect(transport, { timeout: LIMIT_MS });
    return await fn(async (tool, args) => {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: LIMIT_MS });
      const text = (result.content as { text?: string }[]).map((part) => part.text ?? "").join("\n");
      if (result.isError) throw new Error(text);
      return text;
    });
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") throw new Error(`${connection.command} was not found`);
    const lines = stderr.trim().split("\n").filter(Boolean);
    const details = lines.find((line) => /error/i.test(line)) ?? lines.at(-1); // a crash prints much more
    throw new Error(details ? `${message}. Elefante said: ${details}` : message);
  } finally {
    await client.close().catch(() => {});
  }
}

/** Whether an agent with this connection can use the vault. Changes nothing. */
export async function checkConnection(connection: Connection): Promise<void> {
  await withServer(connection, { ELEFANTE_NO_SYNC: "1" }, (call) => call("memory_list", { limit: 1, profile: "all" }));
}

/**
 * Saves a memory through the first connection and finds it through each of them, in a vault of
 * its own, so the user's history has no test memories. Throws when one can't.
 */
export async function checkSharing(connections: Connection[], createVault: (env: Record<string, string>) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "elefante-check-"));
  const env = { ELEFANTE_VAULT_DIR: join(folder, "vault"), ELEFANTE_STATE_DIR: join(folder, "state") };
  try {
    await createVault(env);
    await withServer(connections[0], env, (call) => call("memory_write", { name: "Test memory", type: "user", body: "Elephants never forget", profile: "global" }));
    for (const connection of connections) {
      const found = await withServer(connection, env, (call) => call("memory_search", { query: "elephants" }));
      if (!found.includes("Test memory")) throw new Error("A memory saved by one agent was not found by another");
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
