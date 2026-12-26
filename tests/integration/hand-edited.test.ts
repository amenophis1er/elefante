import { mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, finished } from "../helpers/cli.js";

let box: ReturnType<typeof createSandbox>;

const file = (name: string) => join(box.vault, "memories/user", name);

/** Starts the server, calls one tool, and returns the server's instructions and the reply. */
async function askServer(tool: string, args: object): Promise<{ instructions: string; text: string }> {
  const server = box.start("mcp");
  const result = finished(server);
  const send = (body: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: tool, arguments: args } });
  server.stdin.end();
  const replies = (await result).stdout.trim().split("\n").map((line) => JSON.parse(line));
  return {
    instructions: replies.find((r) => r.id === 1).result.instructions,
    text: replies.find((r) => r.id === 2).result.content[0].text,
  };
}

beforeEach(async () => {
  box = createSandbox();
  await box.run("init");
  writeFileSync(file("mem_a.md"), "---\nname: Apples\nupdated_at: 2026-04-14T10:30:00Z\n---\nred fruit\n");
  writeFileSync(file("mem_b.md"), "---\nname: Bananas\ntags: [2026]\n---\nyellow fruit\n");
  writeFileSync(file("mem_c.md"), "Cherries\n\ndark fruit\n");
  writeFileSync(file("mem_bad.md"), "---\nname: [Broken\n---\nlost fruit\n");
  writeFileSync(file("notes.md"), "---\nname: Notes\n---\nmisnamed fruit\n");
  symlinkSync(file("mem_a.md"), file("mem_link.md"));
  mkdirSync(file("mem_folder.md"));
});

afterEach(() => box.cleanup());

describe("files edited by hand", () => {
  it("don't stop the server, and agents hear about the ones that can't be used", async () => {
    const { instructions, text } = await askServer("memory_list", {});
    for (const output of [instructions, text]) {
      expect(output).toMatch(/Apples[^]*/);
      expect(output).toMatch(/Bananas/);
      expect(output).toMatch(/Cherries/);
      expect(output).toContain("memories/user/mem_bad.md: ");
      expect(output).toContain("memories/user/notes.md: its name must start with mem_");
      expect(output).toContain("4 files in the vault are not used");
    }
    expect((await askServer("memory_search", { query: "yellow fruit" })).text).toContain("Bananas");
  });

  it("are reported by the CLI, until they are fixed", async () => {
    for (const command of [["list"], ["search", "fruit"], ["reindex"]]) {
      const result = await box.run(...command);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("memories/user/mem_bad.md: ");
      if (command[0] !== "reindex") expect(result.stdout).toMatch(/Apples/);
    }
    expect((await box.run("status")).stdout).toMatch(/Not used as memories:\n(.*\n)*.*mem_bad\.md/);

    writeFileSync(file("mem_bad.md"), "---\nname: Fixed\n---\nfound fruit\n");
    for (const name of ["notes.md", "mem_link.md", "mem_folder.md"]) rmSync(file(name), { recursive: true });
    const fixed = await box.run("search", "fruit");
    expect(fixed.stdout).toContain("Fixed");
    expect(fixed.stderr).toBe("");
  });

  it("are never written back damaged, and keep fields that Elefante doesn't know", async () => {
    const latin1 = Buffer.from("---\nname: Cafe\n---\ncr\xe8me br\xfbl\xe9e\n", "latin1");
    writeFileSync(file("mem_latin.md"), latin1);
    expect((await askServer("memory_update", { id: "mem_latin", description: "x" })).text).toContain("not UTF-8");
    expect(readFileSync(file("mem_latin.md"))).toEqual(latin1);

    writeFileSync(file("mem_extra.md"), "---\nname: Extra\ntags: [3.10]\n# mine\nsource: https://example.com\nversion: 3.10 # keep\nreviewed: 2026-01-01\naliases: [one, two]\naccess_count: 4\n---\ntext\n");
    await askServer("memory_update", { id: "mem_extra", description: "x" });
    const saved = readFileSync(file("mem_extra.md"), "utf-8");
    expect(saved).toContain("# mine\nsource: https://example.com\nversion: 3.10 # keep\nreviewed: 2026-01-01\naliases: [ one, two ]\n---\n");
    expect(saved).toContain("'3.10'");
    expect(saved).not.toContain("access_count");
  });

  it("are reported in the wrong folder too, and status counts only memories", async () => {
    mkdirSync(join(box.vault, "memories/user/work"));
    for (const name of ["user/work/mem_sub.md", "mem_top.md", "user/mem_x.markdown", "user/mem_upper.MD"]) {
      writeFileSync(join(box.vault, "memories", name), "---\nname: Lost\n---\ntext\n");
    }
    const outside = join(box.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.md"), "private");
    symlinkSync(outside, join(box.vault, "memories/linked"));
    symlinkSync(outside, join(box.vault, "memories/user/work/linked"));
    const { stdout } = await box.run("status");
    expect(stdout).not.toContain("secret");
    expect(stdout).toMatch(/Memories: +3\n/);
    for (const name of ["user/work/mem_sub.md", "mem_top.md", "user/mem_x.markdown", "user/mem_upper.MD"]) {
      expect(stdout).toContain(`memories/${name}: memories are .md files directly in memories/user`);
    }
    writeFileSync(join(box.root, "not-a-folder"), "");
    box.env.ELEFANTE_STATE_DIR = join(box.root, "not-a-folder/state");
    expect(await box.run("status")).toMatchObject({ code: 0, stdout: expect.stringContaining("Index:     not available") });
  });

  it("can be updated, which keeps what was there, or deleted even when unreadable", async () => {
    utimesSync(file("mem_c.md"), new Date(), new Date("2026-03-03T03:03:03Z"));
    await askServer("memory_update", { id: "mem_c", description: "A fruit" });
    const saved = readFileSync(file("mem_c.md"), "utf-8");
    expect(saved).toMatch(/name: Cherries/);
    expect(saved).toMatch(/created_at: '2026-03-03T03:03:03.000Z'/);
    expect(saved).toMatch(/dark fruit/);

    expect(await box.run("read", "mem_bad")).toMatchObject({ code: 1, stderr: expect.stringContaining("memories/user/mem_bad.md can't be read") });
    const before = readFileSync(file("mem_bad.md"), "utf-8");
    expect((await askServer("memory_update", { id: "mem_bad", name: "x" })).text).toContain("can't be read");
    expect(readFileSync(file("mem_bad.md"), "utf-8")).toBe(before);
    expect(await box.run("delete", "mem_bad")).toMatchObject({ code: 0 });
    expect((await box.run("log", "mem_bad", "--json")).stdout).toContain("lost fruit");
  });
});
