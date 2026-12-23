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

import { createMemory, listAllMemories, readMemory } from "../../src/memory.js";
import { startServer } from "../../src/server.js";
import { flushBatch } from "../../src/vault.js";

const OTHER_SITE = { Origin: "https://example.com" };

describe("dashboard API access", () => {
  let cleanup: () => void;
  let close: () => void;
  let origin: string;
  let token: string;

  beforeEach(async () => {
    const vault = await createTempVault();
    mockVaultDir.value = vault.dir;
    cleanup = vault.cleanup;

    const server = await startServer({ open: false });
    close = server.close;
    const url = new URL(server.url);
    origin = url.origin;
    token = url.searchParams.get("token")!;
  });

  afterEach(async () => {
    await flushBatch();
    close();
    cleanup();
  });

  it("rejects requests without the right token, and changes nothing", async () => {
    const memory = await createMemory(SAMPLE_CREATE_INPUT);
    const one = `/api/memories/${memory.id}`;
    const requests: [string, RequestInit][] = [
      ["/api/memories", {}],
      ["/api/memories?token=wrong", {}],
      [one, {}],
      [one, { headers: { Authorization: "Bearer wrong" } }],
      ["/api/search?q=dark", {}],
      ["/api/status", {}],
      [one, { method: "DELETE" }],
      [one, { method: "PUT", body: '{"body":"changed"}' }],
      ["/api/sync", { method: "POST" }],
      // A plain-text POST is what another site can send without asking the browser first
      ["/api/memories", {
        method: "POST",
        headers: { ...OTHER_SITE, "Content-Type": "text/plain" },
        body: JSON.stringify(SAMPLE_CREATE_INPUT),
      }],
    ];

    for (const [path, init] of requests) {
      const res = await fetch(origin + path, init);
      expect(res.status, `${init.method ?? "GET"} ${path}`).toBe(401);
    }
    expect(listAllMemories()).toHaveLength(1);
    expect(readMemory(memory.id)?.body).toBe(SAMPLE_CREATE_INPUT.body);
  });

  it("accepts the token in the URL or the Authorization header", async () => {
    expect((await fetch(`${origin}/api/memories?token=${token}`)).status).toBe(200);
    const headers = { Authorization: `Bearer ${token}` };
    expect((await fetch(`${origin}/api/memories`, { headers })).status).toBe(200);
  });

  it("never allows another origin, even for requests with the token", async () => {
    const preflight = await fetch(`${origin}/api/memories`, {
      method: "OPTIONS",
      headers: { ...OTHER_SITE, "Access-Control-Request-Method": "DELETE" },
    });
    const withToken = await fetch(`${origin}/api/memories?token=${token}`, { headers: OTHER_SITE });

    expect(preflight.ok).toBe(false);
    for (const res of [preflight, withToken]) {
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
