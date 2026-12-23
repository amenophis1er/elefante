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
import { DEV_API_PORT, startServer, viteDevUrl, type ServeOptions } from "../../src/server.js";
import { flushBatch } from "../../src/vault.js";
import viteConfig from "../../vite.config.js";
import pkg from "../../package.json" with { type: "json" };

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

  it("has no option that turns the token off", async () => {
    // `dev` used to do that; this fails if it comes back
    const server = await startServer({ open: false, dev: true } as ServeOptions);
    try {
      const res = await fetch(`${new URL(server.url).origin}/api/memories`);
      expect(res.status).toBe(401);
    } finally {
      server.close();
    }
  });

  it("links to the Vite dev server with the token", () => {
    const link = new URL(viteDevUrl(`${origin}?token=${token}`));
    expect(link.searchParams.get("token")).toBe(token);
    expect(link.origin).toBe("http://127.0.0.1:5173");

    // Vite must listen on exactly that address, or fail; and only pass API calls to Elefante
    expect(viteConfig.server).toEqual({
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      cors: false,
      proxy: { "/api": `http://127.0.0.1:${DEV_API_PORT}` },
    });
  });

  it("npm run dev uses a fresh build, and stops both servers when one stops", () => {
    // An old build could still have a dev mode without the token
    expect(pkg.scripts.predev).toBe("npm run build");
    expect(pkg.scripts.dev).toContain("concurrently --kill-others ");
  });

  it.each([
    "https://example.com",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
  ])("sends no CORS headers to %s, even with the token", async (other) => {
    const preflight = await fetch(`${origin}/api/memories`, {
      method: "OPTIONS",
      headers: { Origin: other, "Access-Control-Request-Method": "DELETE" },
    });
    const withToken = await fetch(`${origin}/api/memories?token=${token}`, { headers: { Origin: other } });

    expect(preflight.ok).toBe(false);
    expect(withToken.status).toBe(200);
    for (const res of [preflight, withToken]) {
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
