import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempVault } from "../helpers/vault-harness.js";
import { SAMPLE_CREATE_INPUT } from "../helpers/fixtures.js";

const { mockVaultDir } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

import { createMemory } from "../../src/memory.js";
import { startServer } from "../../src/server.js";

describe("dashboard API memory IDs", () => {
  let cleanup: () => void;
  let close: () => void;
  let request: (id: string, init?: RequestInit) => Promise<Response>;

  beforeEach(async () => {
    const vault = await createTempVault();
    mockVaultDir.value = vault.dir;
    cleanup = vault.cleanup;

    const server = await startServer({ open: false });
    close = server.close;
    const url = new URL(server.url);
    const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
    request = (id, init) => fetch(`${url.origin}/api/memories/${id}`, { ...init, headers });
  });

  afterEach(() => {
    close();
    cleanup();
  });

  it.each(["notes", "mem_", "mem_a.b", "..%2F..%2Fnotes", "mem_..%2F..%2Fnotes"])(
    "rejects %s with 400 for read, update and delete",
    async (id) => {
      const target = join(mockVaultDir.value, "notes.md");
      writeFileSync(target, "secret");

      expect((await request(id)).status).toBe(400);
      expect((await request(id, { method: "PUT", body: '{"body":"x"}' })).status).toBe(400);
      expect((await request(id, { method: "DELETE" })).status).toBe(400);
      expect(existsSync(target)).toBe(true);
    }
  );

  it("still serves valid IDs, and returns 404 for unknown ones", async () => {
    const memory = await createMemory(SAMPLE_CREATE_INPUT);
    const res = await request(memory.id);
    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(memory.id);
    expect((await request("mem_doesnotexist")).status).toBe(404);
  });
});
