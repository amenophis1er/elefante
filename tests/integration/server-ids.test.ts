import { renameSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTempVault } from "../helpers/vault-harness.js";
import { SAMPLE_CREATE_INPUT } from "../helpers/fixtures.js";

const { mockVaultDir } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

import { createMemory, readMemory } from "../../src/memory.js";
import { startServer } from "../../src/server.js";

describe("dashboard API memory IDs", () => {
  let cleanup: () => Promise<void>;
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

  afterEach(async () => {
    // Reading a memory queues a commit; let it finish before deleting the vault
    await cleanup();
    close();
  });

  it.each(["notes", "mem_", "..%2F..%2Fnotes", "mem_..%2Fnotes", "mem_a%5Cb", "mem_a%00", "mem_%", "mem_%FF"])(
    "rejects %s with 400 for read, update and delete",
    async (id) => {
      expect((await request(id)).status).toBe(400);
      expect((await request(id, { method: "PUT", body: '{"body":"x"}' })).status).toBe(400);
      expect((await request(id, { method: "DELETE" })).status).toBe(400);
    }
  );

  it("still serves valid IDs, and returns 404 for unknown ones", async () => {
    const memory = await createMemory(SAMPLE_CREATE_INPUT);
    const res = await request(memory.id);
    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(memory.id);
    expect((await request("mem_doesnotexist")).status).toBe(404);
  });

  it.each(["mem_été 2026", "mem_100%", "mem_what?#1", "mem_a%2Fb"])(
    "reads, updates and deletes the hand-made ID %s",
    async (id) => {
      const { id: generated, type } = await createMemory(SAMPLE_CREATE_INPUT);
      const folder = join(mockVaultDir.value, "memories", type);
      renameSync(join(folder, `${generated}.md`), join(folder, `${id}.md`));
      const path = encodeURIComponent(id);

      const read = await request(path);
      expect(read.status).toBe(200);
      expect((await read.json()).id).toBe(id);
      expect((await request(path, { method: "PUT", body: '{"body":"changed"}' })).status).toBe(200);
      expect(readMemory(id)?.body).toBe("changed");
      expect((await request(path, { method: "DELETE" })).status).toBe(200);
      expect(readMemory(id)).toBeNull();
    }
  );

  it("returns 404 for extra path segments, and changes nothing", async () => {
    const { id, body } = await createMemory(SAMPLE_CREATE_INPUT);
    for (const path of [`${id}/anything`, `${id}/`, `${id}/a/b`]) {
      expect((await request(path)).status, path).toBe(404);
      expect((await request(path, { method: "PUT", body: '{"body":"x"}' })).status, path).toBe(404);
      expect((await request(path, { method: "DELETE" })).status, path).toBe(404);
    }
    expect(readMemory(id)?.body).toBe(body);
  });
});
