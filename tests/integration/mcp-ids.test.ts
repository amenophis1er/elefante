import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTempVault } from "../helpers/vault-harness.js";
import { SAMPLE_CREATE_INPUT } from "../helpers/fixtures.js";

const { mockVaultDir, serverSide } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" }, serverSide: { transport: null as unknown } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

// Run the real startMcpServer, but over an in-memory transport instead of stdio
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: function () { return serverSide.transport; },
}));

import { createMemory } from "../../src/memory.js";
import { startMcpServer } from "../../src/mcp-server.js";

describe("MCP tool memory IDs", () => {
  let cleanup: () => Promise<void>;
  let client: Client;

  beforeEach(async () => {
    const vault = await createTempVault();
    mockVaultDir.value = vault.dir;
    cleanup = vault.cleanup;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverSide.transport = serverTransport;
    client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([startMcpServer(), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await cleanup();
    await client.close();
  });

  it.each([
    ["memory_read", {}],
    ["memory_update", { body: "overwritten" }],
    ["memory_delete", {}],
  ])("%s rejects an ID that points outside the memory folders", async (name, args) => {
    const target = join(mockVaultDir.value, "notes.md");
    writeFileSync(target, "secret");

    const result = await client.callTool({ name, arguments: { id: "../../notes", ...args } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Invalid memory ID");
    expect(readFileSync(target, "utf-8")).toBe("secret");
  });

  it("memory_read still returns a valid memory", async () => {
    const memory = await createMemory(SAMPLE_CREATE_INPUT);
    const result = await client.callTool({ name: "memory_read", arguments: { id: memory.id } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain(memory.body);
  });
});
