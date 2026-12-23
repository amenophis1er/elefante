import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTempVault } from "../helpers/vault-harness.js";

const { mockVaultDir } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

import { startServer } from "../../src/server.js";

let cleanup: () => Promise<void>;

beforeEach(async () => {
  const vault = await createTempVault();
  mockVaultDir.value = vault.dir;
  cleanup = vault.cleanup;
});

afterEach(() => cleanup());

describe("bad requests", () => {
  /** Sends bytes that fetch would refuse to send, and returns the status line. */
  function sendRaw(port: number, request: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let reply = "";
      const socket = connect(port, "127.0.0.1", () => socket.write(request));
      socket.on("data", (data) => (reply += data));
      socket.on("end", () => resolve(reply.split("\r\n")[0]));
      socket.on("error", reject);
    });
  }

  it.each([
    ["a malformed Host header", "/", "a b"],
    ["a malformed Host header on the API", "/api/memories", "a b"],
    ["an invalid port in the Host header", "/", "127.0.0.1:99999"],
    ["a malformed address", "//[", "127.0.0.1"],
  ])("answers 400 to %s, and keeps running", async (_name, path, host) => {
    const server = await startServer({ open: false });
    try {
      const { port } = new URL(server.url);
      const status = await sendRaw(+port, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      expect(status).toBe("HTTP/1.1 400 Bad Request");

      const { origin, search } = new URL(server.url);
      expect((await fetch(`${origin}/api/memories${search}`)).status).toBe(200);
    } finally {
      server.close();
    }
  });

  it("answers 500 when a memory can't be turned into JSON, and keeps running", async () => {
    // A YAML alias that points to its own list
    const file = "---\nid: mem_loop\ntype: user\nname: Loop\ntags: &t [*t]\n---\nText\n";
    writeFileSync(join(mockVaultDir.value, "memories", "user", "mem_loop.md"), file);

    const server = await startServer({ open: false });
    try {
      const { origin, search } = new URL(server.url);
      expect((await fetch(`${origin}/api/memories/mem_loop${search}`)).status).toBe(500);
      expect((await fetch(`${origin}/api/status${search}`)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe("a port that is taken", () => {
  let other: Server;
  let port: number;

  beforeEach(async () => {
    other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    port = (other.address() as AddressInfo).port;
  });

  afterEach(() => {
    other.close();
    vi.restoreAllMocks();
  });

  it("makes startServer reject", async () => {
    await expect(startServer({ port, open: false })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("makes the serve command explain it and exit with code 1", async () => {
    const argv = process.argv;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = ["node", "elefante", "serve", "--no-open", "--port", String(port)];
    try {
      await import("../../src/cli.js"); // runs the command
      await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    } finally {
      process.argv = argv;
    }
    expect(exit.mock.calls).toEqual([[1]]);
    expect(stderr.mock.calls).toEqual([
      [`Port ${port} is already in use. Choose another one, or leave out --port.`],
    ]);
  });
});
