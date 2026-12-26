import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { createSandbox, finished } from "../helpers/cli.js";

let box: ReturnType<typeof createSandbox>;

const git = (...args: string[]) => execFileSync("git", args, { cwd: box.vault, env: box.env, encoding: "utf-8", stdio: "pipe" });
const add = (name: string) => box.run("add", "-n", name, "-t", "user", "-b", `${name} text`);
const files = () => readdirSync(join(box.vault, "memories/user")).filter((name) => name.endsWith(".md"));
const texts = () => files().map((name) => readFileSync(join(box.vault, "memories/user", name), "utf-8")).join("\n");
const numbers = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

/** Another process that holds the vault's lock until it is killed. */
async function holdLock(): Promise<() => void> {
  await box.run("search", "anything"); // creates the state folder
  const [folder] = readdirSync(join(box.root, "state"));
  const holder = spawn(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(join(box.root, "state", folder, "lock.db"))});
    db.exec("BEGIN EXCLUSIVE");
    console.log("locked");
    setInterval(() => {}, 1000);
  `]);
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  return () => holder.kill("SIGKILL");
}

beforeEach(() => {
  box = createSandbox();
});

afterEach(() => box.cleanup());

describe("several processes on one vault", () => {
  it("all save at once, each with its own commit, and send everything", async () => {
    const remote = join(box.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote], { env: box.env });
    expect(await box.run("init", remote)).toMatchObject({ code: 0 });

    const results = await Promise.all([...numbers(8).map((n) => add(`Fact ${n}`)), box.run("sync"), box.run("sync")]);
    for (const result of results) expect(result).toMatchObject({ code: 0, stderr: "" });

    expect(files()).toHaveLength(8);
    const subjects = git("log", "--format=%s").split("\n").filter((s) => s.startsWith("remember: "));
    expect(subjects.sort()).toEqual(numbers(8).map((n) => `remember: Fact ${n}`));
    expect(git("status", "--porcelain")).toBe("");
    expect(git("ls-remote", "origin", "refs/heads/main").split("\t")[0]).toBe(git("rev-parse", "HEAD").trim());
  });

  it("don't lose each other's change to the same memory", async () => {
    await box.run("init");
    await add("Shared");
    const id = files()[0].replace(".md", "");
    const update = (field: object) => {
      const server = box.start("mcp");
      const send = (body: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
      send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/call", params: { name: "memory_update", arguments: { id, ...field } } });
      server.stdin.end();
      return new Promise((resolve) => server.once("close", resolve));
    };
    await Promise.all([update({ name: "New name" }), update({ body: "New body" }), update({ description: "New description" })]);
    expect(texts()).toMatch(/New name[^]*New description[^]*New body/);
  });

  it("report a busy vault without saving, and go on when the process that used it was killed", async () => {
    await box.run("init");
    const kill = await holdLock();

    box.env.ELEFANTE_LOCK_WAIT_MS = "300";
    expect(await add("Too early")).toMatchObject({ code: 1, stderr: expect.stringContaining("The vault is busy") });
    expect(files()).toEqual([]);
    expect(await box.run("sync")).toMatchObject({ code: 1, stderr: expect.stringContaining("Sync failed: The vault is busy") });
    const server = box.start("mcp"); // it can still read
    const result = finished(server);
    server.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    expect(await result).toMatchObject({ code: 0, stdout: expect.stringContaining("serverInfo"), stderr: expect.stringContaining("The vault is busy") });

    delete box.env.ELEFANTE_LOCK_WAIT_MS;
    const waiting = add("Patient");
    setTimeout(kill, 500);
    expect(await waiting).toMatchObject({ code: 0 });
    expect(files()).toHaveLength(1);
  });
});

it("a remote that is slow to accept changes stops nobody from saving", async () => {
  const remote = join(box.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote], { env: box.env });
  await box.run("init", remote);
  const started = join(box.root, "started");
  writeFileSync(join(remote, "hooks/pre-receive"), `#!/bin/sh\ntouch '${started}'\nsleep 3\n`, { mode: 0o755 });

  box.env.ELEFANTE_LOCK_WAIT_MS = "1000";
  const first = add("First");
  while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await add("Second")).toMatchObject({ code: 0, stderr: "" });
  expect(await first).toMatchObject({ code: 0, stderr: "" });
  expect(git("ls-remote", "origin", "refs/heads/main").split("\t")[0]).toBe(git("rev-parse", "HEAD").trim());
});

describe("the index, used by several processes", () => {
  const write = (n: number, text: string) =>
    writeFileSync(join(box.vault, `memories/user/mem_${n}.md`), `---\nname: N${n}\nupdated_at: 2026-01-01\n---\n${text}\n`);

  it("works when they all open it for the first time", async () => {
    await box.run("init");
    for (const n of numbers(100)) write(n, `shared word${n}`);
    for (const _ of numbers(5)) {
      rmSync(join(box.root, "state"), { recursive: true, force: true });
      const results = await Promise.all(numbers(4).map((n) => box.run("search", `word${n}`)));
      for (const [i, result] of results.entries()) {
        expect(result).toMatchObject({ code: 0, stderr: "", stdout: expect.stringContaining(`N${i + 1} (`) });
      }
    }
  });

  it("gives the right memory while another process changes it", async () => {
    await box.run("init");
    for (const n of numbers(200)) write(n, `zebra${n} giraffe`);
    // Memories 1 to 100 keep changing, so their rows are removed and added all the time
    const script = (body: string) => `
      const { utimesSync } = require("node:fs");
      const pick = () => 1 + Math.floor(Math.random() * 100);
      (async () => {
        const { search, listMemories, rebuildIndex } = await import(${JSON.stringify(pathToFileURL(join(inject("cliPath"), "../indexer.js")).href)});
        const end = Date.now() + 3000;
        ${body}
      })();`;
    const run = (body: string) => finished(box.startNode("-e", script(body)));
    const [writer, ...readers] = await Promise.all([
      run(`for (let i = 0; Date.now() < end; i++) {
        if (i % 5 === 0) await rebuildIndex();
        for (let k = 0; k < 20; k++) utimesSync(process.env.ELEFANTE_VAULT_DIR + "/memories/user/mem_" + pick() + ".md", new Date(), new Date());
        listMemories();
      }`),
      ...numbers(2).map(() => run(`let searches = 0, wrong = 0;
        while (Date.now() < end) {
          const n = pick(); // one that changes
          const [first] = await search("zebra" + n, undefined, 1);
          searches++;
          if (first?.memory.id !== "mem_" + n) wrong++;
        }
        console.log(JSON.stringify({ enough: searches > 20, wrong }));`)),
    ]);
    expect(writer).toMatchObject({ code: 0, stderr: "" });
    for (const reader of readers) {
      expect(reader).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(reader.stdout)).toEqual({ enough: true, wrong: 0 });
    }
  });
});

describe("a save that fails", () => {
  beforeEach(async () => {
    await box.run("init");
    git("init", "-q");
    await box.run("sync"); // commits the vault's own files
  });

  it("leaves nothing behind", async () => {
    await add("Kept");
    const before = texts();
    const id = files()[0].replace(".md", "");
    const hook = join(box.vault, ".git/hooks/pre-commit");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho not today >&2\nexit 1\n");
    chmodSync(hook, 0o755);

    for (const failed of [await add("Lost"), await box.run("delete", id)]) {
      expect(failed).toMatchObject({ code: 1, stderr: expect.stringMatching(/Nothing was saved.*not today/) });
    }
    expect(texts()).toBe(before);
    expect(git("status", "--porcelain")).toBe("");
    expect((await box.run("log")).stdout.trim().split("\n")).toHaveLength(1);

    rmSync(hook);
    expect(await add("Lost")).toMatchObject({ code: 0 });
    expect(files()).toHaveLength(2);
  });

  it("in a later batch commit is not reported as a failed save", async () => {
    const config = join(box.vault, ".elefante/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf-8").replace(/^\s*commit_strategy:.*$/m, "  commit_strategy: batched")}`);
    await box.run("sync");
    const hook = join(box.vault, ".git/hooks/pre-commit");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // Failing here would make an agent save it twice
    expect(await add("Kept")).toMatchObject({ code: 0, stderr: expect.stringContaining("Saved, but not committed yet") });
    rmSync(hook);
    expect(await box.run("sync")).toMatchObject({ code: 0 });
    expect(files()).toHaveLength(1);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("waits for another Git program, and says so when it never finishes", async () => {
    Object.assign(box.env, { LC_ALL: "fr_FR.UTF-8", LANGUAGE: "fr" }); // where Git has translations
    const lock = join(box.vault, ".git/index.lock");
    writeFileSync(lock, "");
    expect(await add("Lost")).toMatchObject({ code: 1, stderr: expect.stringContaining(`delete ${lock}`) });
    expect(files()).toEqual([]);

    const waiting = add("Patient");
    setTimeout(() => rmSync(lock), 700);
    expect(await waiting).toMatchObject({ code: 0 });
    expect(existsSync(lock)).toBe(false);
    expect(files()).toHaveLength(1);
  });
});
