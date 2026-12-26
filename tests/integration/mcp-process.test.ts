import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
