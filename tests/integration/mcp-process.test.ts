import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandbox, finished } from "../helpers/cli.js";

let box: ReturnType<typeof createSandbox>;

beforeEach(async () => {
  box = createSandbox();
  expect(await box.run("init")).toMatchObject({ code: 0 });
});

afterEach(() => box.cleanup());

const git = (...args: string[]) => execFileSync("git", args, { cwd: box.vault, env: box.env, encoding: "utf-8" });

const message = (body: object) => `${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`;
const HELLO =
  message({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  }) + message({ method: "notifications/initialized" });
const save = (name: string) =>
  message({ id: 2, method: "tools/call", params: { name: "memory_write", arguments: { name, type: "user", body: "text" } } });

it("starts in time for agents that wait 10 seconds, when the remote doesn't answer", async () => {
  git("init", "-q");
  git("remote", "add", "origin", "ssh://git@localhost/memory.git");
  box.env.GIT_SSH_COMMAND = "sleep 14; false";
  const start = Date.now();
  const server = box.start("mcp");
  server.stdin.write(HELLO);
  await new Promise((resolve) => server.stdout.once("data", resolve));
  expect(Date.now() - start).toBeLessThan(8_000);
});

it("asks agents that have a memory of their own to use the shared one", async () => {
  const server = box.start("mcp");
  server.stdin.write(HELLO);
  const reply = await new Promise<Buffer>((resolve) => server.stdout.once("data", resolve));
  expect(JSON.parse(String(reply)).result.instructions).toMatch(/memory_write.*even if you have a memory of your own/);
});

describe("elefante mcp without a vault", () => {
  it("starts, says how to create one, and then works without a restart", async () => {
    rmSync(box.vault, { recursive: true });
    const folder = join(realpathSync(box.root), "it's $HOME");
    box.env.ELEFANTE_VAULT_DIR = "it's $HOME"; // relative, and special in a shell
    const server = box.start("mcp");
    const replies = new Map<number, any>();
    let text = "";
    server.stdout.on("data", (data) => {
      text += data;
      const lines = text.split("\n");
      text = lines.pop()!;
      for (const line of lines) replies.set(JSON.parse(line).id, JSON.parse(line).result);
    });
    const ask = async (id: number, body: object) => {
      server.stdin.write(message({ ...body, id }));
      return vi.waitFor(() => replies.get(id) ?? Promise.reject(new Error("no reply")), { timeout: 10_000 });
    };
    const call = (id: number, name: string, args: object = {}) => ask(id, { method: "tools/call", params: { name, arguments: args } });
    const setting = `ELEFANTE_VAULT_DIR='${folder.replace("'", "'\\''")}'`;
    const command = `${setting} npx -y elefante-mcp init`;
    expect(execFileSync("sh", ["-c", `${setting} sh -c 'echo "$ELEFANTE_VAULT_DIR"'`], { encoding: "utf-8" }).trim()).toBe(folder);

    const hello = await ask(1, JSON.parse(HELLO.split("\n")[0]));
    server.stdin.write(message({ method: "notifications/initialized" }));
    expect(hello.instructions).toContain(command);

    const memory = { name: "Early", type: "user", body: "text" };
    const calls: [string, object][] = [
      ["memory_write", memory], ["memory_read", { id: "mem_x" }], ["memory_search", { query: "x" }], ["memory_list", {}],
      ["memory_update", { id: "mem_x", name: "y" }], ["memory_delete", { id: "mem_x" }], ["memory_sync", {}],
    ];
    const { tools } = await ask(2, { method: "tools/list" });
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual(calls.map(([name]) => name).sort());
    for (const [i, [name, args]] of calls.entries()) {
      const result = await call(10 + i, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(command);
    }
    expect(existsSync(folder)).toBe(false);

    expect(await box.run("init")).toMatchObject({ code: 0 });
    expect((await call(30, "memory_write", memory)).content[0].text).toContain("Early");
    expect((await call(31, "memory_search", { query: "early" })).content[0].text).toContain("Early");
    const ended = new Promise((resolve) => server.once("close", resolve));
    server.stdin.end();
    expect(await ended).toBe(0);
  });
});

describe("elefante mcp", () => {
  it("ends when the client is gone", async () => {
    const server = box.start("mcp");
    const result = finished(server);
    server.stdin.end(HELLO);
    expect(await result).toMatchObject({ code: 0, stdout: expect.stringContaining('"serverInfo"') });
  });

  it.each([false, true])("commits a save that waits for its batch when the client is gone (stopped reading: %s)", async (stopReading) => {
    git("init", "-q");
    const config = join(box.vault, ".elefante/config.yaml");
    writeFileSync(config, readFileSync(config, "utf-8").replace(/commit_strategy: .*/, "commit_strategy: batched").replace(/batch_window_ms: .*/, "batch_window_ms: 600000"));
    git("add", "-A");
    git("commit", "-qm", "start");

    const server = box.start("mcp");
    const result = finished(server);
    if (stopReading) server.stdout.destroy();
    server.stdin.end(HELLO + save("Last words"));
    expect(await result).toMatchObject({ code: 0 });
    expect(git("log", "-1", "--format=%s")).toContain("Last words");
    expect(git("status", "--porcelain")).toBe("");
  });
});
