import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const { mockVaultDir } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

import { search } from "../../src/indexer.js";
import { closeLocalState } from "../../src/local-state.js";
import { createMemory, deleteMemory, listAllMemories, readMemory, updateMemory } from "../../src/memory.js";
import { flushBatch, pull, sync } from "../../src/sync.js";
import { init } from "../../src/setup.js";
import { getStatus } from "../../src/vault.js";

// Two devices, A and B, sharing one remote. All of it is in a temporary folder.
let root: string;
const remote = () => join(root, "remote.git");
const file = (...parts: string[]) => join(mockVaultDir.value, ...parts);

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: mockVaultDir.value, encoding: "utf-8", stdio: "pipe" });
}

function on(device: "A" | "B"): void {
  mockVaultDir.value = join(root, device);
}

function write(path: string, content: string): void {
  mkdirSync(dirname(file(path)), { recursive: true });
  writeFileSync(file(path), content);
}

const offline = () => git("remote", "set-url", "origin", join(root, "unreachable.git"));
const online = () => git("remote", "set-url", "origin", remote());

const add = (name: string, body = "text") => createMemory({ name, type: "user", body });
const names = () => listAllMemories().map((m) => m.name).sort();

/** The device is on its branch, has nothing left to commit, and matches the remote. */
function expectInSync(): void {
  expect(git("status", "--porcelain")).toBe("");
  expect(git("symbolic-ref", "--short", "HEAD").trim()).toBe("main");
  expect(git("rev-parse", "HEAD")).toBe(git("ls-remote", "origin", "refs/heads/main").split("\t")[0] + "\n");
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "elefante-sync-"));
  const config = join(root, "gitconfig");
  writeFileSync(
    config,
    "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n"
  );
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  execFileSync("git", ["init", "-q", "--bare", remote()]);
  for (const device of ["A", "B"] as const) {
    on(device);
    await init(remote());
  }
});

afterEach(async () => {
  await flushBatch().catch(() => {});
  closeLocalState();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("two devices", () => {
  it("both sync after adding different memories offline", async () => {
    for (const device of ["A", "B"] as const) {
      on(device);
      offline();
      await add(`From ${device}`);
      await add(`Also from ${device}`);
      online();
    }
    const all = ["Also from A", "Also from B", "From A", "From B"];

    for (const device of ["A", "B", "A"] as const) {
      on(device);
      expect((await sync()).status).toBe("ok");
      expectInSync();
    }
    expect(names()).toEqual(all);
    on("B");
    expect(names()).toEqual(all);
  });

  it("sync after searching, and after searching and then deleting", async () => {
    on("A");
    const { id } = await add("Giraffe");
    expect(await search("giraffe")).toHaveLength(1);
    expect((await sync()).status).toBe("ok");
    expectInSync();

    await search("giraffe");
    await deleteMemory(id);
    expect((await sync()).status).toBe("ok");
    expectInSync();

    on("B");
    await sync();
    expect(names()).toEqual([]);
  });

  it("report a conflict, undo the pull, and refuse to save until it is fixed", async () => {
    on("A");
    const { id } = await add("Shared", "original");
    on("B");
    await sync();
    offline();
    await updateMemory({ id, body: "from B" });
    on("A");
    await updateMemory({ id, body: "from A" });

    on("B");
    online();
    const head = git("rev-parse", "HEAD");
    for (const operation of [sync, pull]) {
      const result = await operation();
      expect(result.status).toBe("conflict");
      expect(result.message).toContain(`memories/user/${id}.md`);
    }
    await expect(add("Lost?")).rejects.toThrow("Nothing was saved");
    expect(names()).toEqual(["Shared"]);
    expect(readMemory(id)?.body).toBe("from B");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect((await getStatus()).problem).toBeNull(); // no rebase left open

    // The way out that the message describes
    expect(() => git("pull", "--rebase")).toThrow();
    expect((await getStatus()).problem).toContain("rebase");
    await expect(add("Lost?")).rejects.toThrow("unfinished");
    write(`memories/user/${id}.md`, readFileSync(file(`memories/user/${id}.md`), "utf-8").replace(/^[<=>]{7}.*\n/gm, ""));
    git("add", ".");
    git("-c", "core.editor=true", "rebase", "--continue");
    await add("Saved");
    expectInSync();
  });

  it("don't mix up similar memories when one is deleted and another added", async () => {
    const text = "line\n".repeat(50);
    on("A");
    const { id } = await add("First", text);
    on("B");
    await sync();
    offline();
    await updateMemory({ id, body: `${text}changed on B` });
    on("A");
    await deleteMemory(id);
    const other = await add("First", text);

    on("B");
    online();
    expect((await sync()).status).toBe("conflict");
    on("A");
    expect(readMemory(other.id)?.body).not.toContain("changed on B");
  });

  it.each([
    ["rm", (path: string) => rmSync(file(path))],
    ["git rm", (path: string) => git("rm", "-q", path)],
    ["git mv", (path: string) => git("mv", path, "memories/user/mem_moved.md")],
  ])("send a file removed by hand with %s", async (command, remove) => {
    on("A");
    const { id } = await add("Removed");
    on("B");
    await add("From B");
    on("A");
    remove(`memories/user/${id}.md`);
    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    on("B");
    await sync();
    expect(names()).toEqual(command === "git mv" ? ["From B", "Removed"] : ["From B"]);
    expect(readMemory(id)).toBeNull();
  });

  it("send what is left of a mixed set of staged changes", async () => {
    on("A");
    const { id } = await add("Edited");
    const path = `memories/user/${id}.md`;
    write("memories/user/mem_gone.md", "---\nname: Gone\n---\ntext\n");
    git("add", "memories");
    rmSync(file("memories/user/mem_gone.md"));
    write(path, readFileSync(file(path), "utf-8").replace("text", "staged"));
    git("add", path);
    write(path, readFileSync(file(path), "utf-8").replace("staged", "final"));
    git("mv", path, "memories/user/mem_lower.md");
    git("mv", "memories/user/mem_lower.md", "memories/user/mem_LOWER.md"); // only the case differs
    write("memories/user/mem_new.md", "---\nname: New\n---\ntext\n");

    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    on("B");
    await sync();
    expect(names()).toEqual(["Edited", "New"]);
    expect(readMemory("mem_LOWER")?.body).toBe("final");
  });

  it.each([
    ["git stash pop", "conflicts in memories/user/"],
    ["git cherry-pick", "cherry-pick"],
    ["git revert", "revert"],
  ])("never send the conflict markers that %s left", async (command, problem) => {
    on("A");
    const { id } = await add("Shared", "original");
    const path = `memories/user/${id}.md`;
    const edit = (from: string, to: string) => write(path, readFileSync(file(path), "utf-8").replace(from, to));
    edit("original", "stashed");
    if (command === "git stash pop") {
      git("stash");
      edit("original", "newer");
      await sync();
      expect(() => git("stash", "pop")).toThrow();
    } else {
      if (command === "git cherry-pick") git("checkout", "-q", "-b", "other");
      git("commit", "-qam", "stashed");
      const commit = git("rev-parse", "HEAD").trim();
      if (command === "git cherry-pick") git("checkout", "-q", "main");
      edit(command === "git revert" ? "stashed" : "original", "newer");
      await sync();
      expect(() => git(command.slice(4), ...(command === "git revert" ? ["--no-edit"] : []), commit)).toThrow();
    }
    write("memories/user/mem_new.md", "---\nname: New\n---\ntext\n");

    expect(await sync()).toMatchObject({ status: "error", message: expect.stringContaining(problem) });
    await expect(add("Lost?")).rejects.toThrow(problem);
    expect((await getStatus()).problem).toContain(problem);
    on("B");
    await sync();
    expect(readMemory(id)?.body).toBe("newer");
  });

  it("send a memory whose file name only changed case", async () => {
    on("A");
    write("memories/user/mem_abc.md", "---\nname: Case\n---\ntext\n");
    await sync();
    git("mv", "memories/user/mem_abc.md", "memories/user/mem_ABC.md");
    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    expect(git("ls-files", "memories/user/mem_*")).toBe("memories/user/mem_ABC.md\n");
  });

  it("send files that were edited by hand", async () => {
    on("A");
    const { id } = await add("Edited", "before");
    const path = `memories/user/${id}.md`;
    write(path, readFileSync(file(path), "utf-8").replace("before", "after"));
    write("memories/user/mem_hand.md", "---\nname: By hand\n---\ntext\n");
    write("memories/.DS_Store", "x");
    expect((await sync()).status).toBe("ok");
    on("B");
    await sync();
    expect(readMemory(id)?.body).toBe("after");
    expect(names()).toEqual(["By hand", "Edited"]);
    expect(existsSync(file("memories/.DS_Store"))).toBe(false);
  });
});

describe("one device", () => {
  beforeEach(() => on("A"));

  it("keeps saving while offline, and catches up later", async () => {
    offline();
    await add("Offline");
    expect((await sync()).status).toBe("offline");
    online();
    expect((await sync()).status).toBe("ok");
    expectInSync();
  });

  it("refuses to save when no branch is checked out", async () => {
    git("checkout", "-q", "--detach");
    await expect(add("Lost?")).rejects.toThrow("no Git branch");
    expect(names()).toEqual([]);
  });

  it("works without a remote, and without Git", async () => {
    git("remote", "remove", "origin");
    await add("No remote");
    expect((await sync()).status).toBe("ok");

    mockVaultDir.value = join(root, "local");
    await init();
    const { id } = await add("No Git");
    await updateMemory({ id, type: "project", body: "changed" });
    expect(await search("changed")).toHaveLength(1);
    expect((await sync()).status).toBe("ok");
    await flushBatch();
    expect(await deleteMemory(id)).toBe(true);
    expect(names()).toEqual([]);

    // Git can be added to it later
    await add("Before Git");
    git("init", "-q");
    await add("After Git");
    expect(git("status", "--porcelain", "memories/user/*.md")).toBe("");
  });

  it("joins a remote that already has memories, when Git is added to a local vault", async () => {
    await add("From A");
    mockVaultDir.value = join(root, "local");
    await init();
    await add("Local");
    git("init", "-q");
    git("remote", "add", "origin", remote());
    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    expect(names()).toEqual(["From A", "Local"]);
  });

  it("uses the vault's repository whatever the environment says", async () => {
    mockVaultDir.value = join(root, "project");
    mkdirSync(mockVaultDir.value);
    git("init", "-q");
    vi.stubEnv("GIT_DIR", file(".git"));
    vi.stubEnv("GIT_WORK_TREE", mockVaultDir.value);
    on("A");
    await add("Mine");
    expect((await sync()).status).toBe("ok");
    vi.stubEnv("GIT_DIR", undefined);
    vi.stubEnv("GIT_WORK_TREE", undefined);
    expectInSync();
    expect(git("log", "-1", "--format=%s")).toBe("remember: Mine\n");
    mockVaultDir.value = join(root, "project");
    expect(() => git("rev-parse", "HEAD")).toThrow(); // still no commits
  });

  it("can start as a local vault, add Git, and then be joined by another device", async () => {
    execFileSync("git", ["init", "-q", "--bare", join(root, "empty.git")]);
    mockVaultDir.value = join(root, "first");
    await init();
    await add("First");
    git("init", "-q");
    git("remote", "add", "origin", join(root, "empty.git"));
    expect((await sync()).status).toBe("ok");

    mockVaultDir.value = join(root, "second");
    await init(join(root, "empty.git"));
    await add("Second");
    expectInSync();
    mockVaultDir.value = join(root, "first");
    expect(await sync()).toMatchObject({ status: "ok" });
    expect(names()).toEqual(["First", "Second"]);
  });

  describe("with batched commits", () => {
    const subjects = () => git("log", "--format=%s").split("\n");
    beforeEach(() => write(".elefante/config.yaml", "sync:\n  commit_strategy: batched\n  batch_window_ms: 60000\n"));

    it("commits a batch once, even when a memory in it is already gone", async () => {
      await add("One");
      const { id } = await add("Two");
      await deleteMemory(id);
      expect(subjects()[0]).not.toContain("One");
      await flushBatch();
      expect(subjects()[0]).toBe("batch: remember: One; remember: Two; forget: Two");
      expect((await sync()).status).toBe("ok");
      expectInSync();
    });

    it("can commit a batch while other saves are running", async () => {
      await add("First");
      await Promise.all([flushBatch(), add("Second"), flushBatch(), add("Third"), sync(), flushBatch()]);
      await flushBatch();
      expectInSync();
      expect(names()).toEqual(["First", "Second", "Third"]);
    });

    it("doesn't commit where the batch would be lost", async () => {
      await add("One");
      git("checkout", "-q", "--detach");
      const head = git("rev-parse", "HEAD");
      await expect(add("Two")).rejects.toThrow("no Git branch");
      await expect(flushBatch()).rejects.toThrow("no Git branch");
      expect(git("rev-parse", "HEAD")).toBe(head);
      git("checkout", "-q", "main");
      await add("Three");
      await flushBatch();
      expect(names()).toEqual(["One", "Three"]);
      expect(git("status", "--porcelain")).toBe("");
    });

    it("stops accepting saves when a batch can't be committed", async () => {
      await add("One");
      git("config", "user.useConfigOnly", "true");
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      await expect(flushBatch()).rejects.toThrow();
      await expect(add("Two")).rejects.toThrow();
      expect((await sync()).status).toBe("error");
      expect(names()).toEqual(["One"]);
    });
  });
});

describe("vaults from v0.1", () => {
  const old = (name: string, count: number, body = "text") =>
    `---\nid: mem_old\ntype: user\nname: ${name}\naccess_count: ${count}\nlast_accessed_at: "2026-01-0${count}T00:00:00Z"\n---\n${body}\n`;
  const commitAll = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  const writeIndex = (text: string) => {
    write("index/manifest.json", text);
    write("index/search.json", text);
  };

  beforeEach(async () => {
    on("A");
    writeIndex("{}");
    write("memories/user/mem_old.md", old("Old", 1));
    commitAll("v0.1");
    git("push", "-q");
    on("B");
    git("pull", "-q");
  });

  it("lose the index and uncommitted counters, but keep the counts", async () => {
    write("memories/user/mem_old.md", old("Old", 5));
    write("index/mine.txt", "not generated");
    expect((await sync()).status).toBe("ok");
    expectIndexGone();
    expect(existsSync(file("index/mine.txt"))).toBe(true);
    expect(readFileSync(file("memories/user/mem_old.md"), "utf-8")).toBe(old("Old", 1));
    expect(readMemory("mem_old")?.access_count).toBe(5);
    expect(git("log", "-1", "--format=%s").trim()).toBe("Remove the generated index from the vault");
  });

  function expectIndexGone(): void {
    expect(git("ls-files", "index")).toBe("");
    expect(existsSync(file("index/manifest.json"))).toBe(false);
  }

  it("migrate on both devices, even with unsent v0.1 commits on each", async () => {
    for (const [device, count] of [["A", 2], ["B", 3]] as const) {
      on(device);
      write(`memories/user/mem_${device}.md`, old(`From ${device}`, 1));
      writeIndex(`{"by":"${device}"}`);
      commitAll("remember");
      write("memories/user/mem_old.md", old("Old", count)); // only counters
      commitAll("batch: ");
      writeIndex(`{"by":"${device}","again":true}`);
      commitAll("again");
    }
    for (const device of ["A", "B", "A"] as const) {
      on(device);
      expect(await sync()).toMatchObject({ status: "ok" });
      expectInSync();
      expectIndexGone();
    }
    for (const device of ["A", "B"] as const) {
      on(device);
      expect(names()).toEqual(["From A", "From B", "Old"]);
    }
  });

  it.each([
    ["by default", ""],
    ["with rebase.backend=apply", "[rebase]\n\tbackend = apply\n"],
    ["with an editor that fails", "[core]\n\teditor = false\n"],
  ])("keep a real edit when the other device only counted an access, %s", async (_name, config) => {
    writeFileSync(join(root, "gitconfig"), readFileSync(join(root, "gitconfig"), "utf-8") + config);
    vi.stubEnv("GIT_EDITOR", "false");
    on("A");
    write("memories/user/mem_old.md", old("Old", 2));
    commitAll("batch: ");
    git("push", "-q");
    on("B");
    write("memories/user/mem_old.md", old("Old", 3, "edited"));
    commitAll("update");
    expect((await sync()).status).toBe("ok");
    expect(readMemory("mem_old")?.body).toBe("edited");
    expectInSync();
  });

  it("merge a memory that both devices added with different counters", async () => {
    for (const [device, count] of [["A", 2], ["B", 5]] as const) {
      on(device);
      write("memories/user/mem_same.md", old("Same", count));
      commitAll("remember");
    }
    for (const device of ["A", "B"] as const) {
      on(device);
      expect(await sync()).toMatchObject({ status: "ok" });
      expectInSync();
    }
    expect(names()).toEqual(["Old", "Same"]);
  });

  it("finish a rebase left open while a batch is waiting", async () => {
    write(".elefante/config.yaml", "sync:\n  commit_strategy: batched\n  batch_window_ms: 60000\n");
    writeIndex('{"by":"B"}');
    commitAll("remember");
    on("A");
    writeIndex('{"by":"A"}');
    commitAll("remember");
    git("push", "-q");
    on("B");
    offline();
    await add("Waiting");
    online();
    expect(() => git("pull", "--rebase")).toThrow();
    await add("Next");
    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    expect(names()).toEqual(["Next", "Old", "Waiting"]);
  });

  it.each([
    ["merge", (text: string) => `${text}typed by hand\n`],
    ["merge", (text: string) => text.replace(/^access_count: 3\n/m, "")],
    ["diff3", (text: string) => text.replace(/^=======\n/m, "")],
    ["zdiff3", () => null],
  ])("leave a conflict alone once someone has started to edit it (%s, %#)", async (style, edit) => {
    writeFileSync(join(root, "gitconfig"), `${readFileSync(join(root, "gitconfig"), "utf-8")}[merge]\n\tconflictStyle = ${style}\n`);
    on("A");
    write("memories/user/mem_old.md", old("Old", 2));
    commitAll("batch: ");
    git("push", "-q");
    on("B");
    write("memories/user/mem_old.md", old("Old", 3, "edited"));
    commitAll("update");
    expect(() => git("pull", "--rebase")).toThrow();
    const conflicted = readFileSync(file("memories/user/mem_old.md"), "utf-8");
    const edited = edit(conflicted);
    expect(edited).not.toBe(conflicted);
    if (edited === null) rmSync(file("memories/user/mem_old.md"));
    else write("memories/user/mem_old.md", edited);

    expect(await sync()).toMatchObject({ status: "conflict", message: expect.stringContaining("mem_old.md") });
    expect(existsSync(file("memories/user/mem_old.md"))).toBe(edited !== null);
    if (edited !== null) expect(readFileSync(file("memories/user/mem_old.md"), "utf-8")).toBe(edited);

    write("memories/user/mem_old.md", conflicted);
    expect(await sync()).toMatchObject({ status: "ok" });
    expect(readMemory("mem_old")?.body).toBe("edited");
    expectInSync();
  });

  it.each(["2", "3"])("stop when Git can't read version %s in a conflict, instead of taking it as deleted", async (stage) => {
    on("A");
    write("memories/user/mem_old.md", old("Old", 2));
    commitAll("remember");
    git("push", "-q");
    on("B");
    write("memories/user/mem_old.md", old("Old", 3));
    commitAll("remember");
    expect(() => git("pull", "--rebase")).toThrow();
    const conflicted = readFileSync(file("memories/user/mem_old.md"), "utf-8");
    const version = git("ls-files", "--unmerged").split("\n").find((line) => line.split(/[ \t]/)[2] === stage)!.split(" ")[1];
    const object = file(".git/objects", version.slice(0, 2), version.slice(2));
    renameSync(object, `${object}.hidden`);

    expect(await sync()).toMatchObject({ status: "error" });
    await expect(add("Lost?")).rejects.toThrow("Nothing was saved");
    expect(readFileSync(file("memories/user/mem_old.md"), "utf-8")).toBe(conflicted);

    renameSync(`${object}.hidden`, object);
    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    expect(names()).toEqual(["Old"]);
  });

  it("recover from the rebase that v0.1 left open, with what was saved since", async () => {
    on("A");
    write("memories/user/mem_A.md", old("From A", 1));
    writeIndex('{"by":"A"}');
    commitAll("remember");
    git("push", "-q");
    on("B");
    write("memories/user/mem_B.md", old("From B", 1));
    writeIndex('{"by":"B"}');
    commitAll("remember");
    expect(() => git("pull", "--rebase")).toThrow();
    // v0.1 then reported success for this, on a detached HEAD
    write("memories/user/mem_B2.md", old("Later from B", 1));
    writeIndex('{"by":"B2"}');
    git("add", "memories", "index");
    git("commit", "-q", "-m", "remember");

    expect(await sync()).toMatchObject({ status: "ok" });
    expectInSync();
    expectIndexGone();
    expect(names()).toEqual(["From A", "From B", "Later from B", "Old"]);
  });

  it("remove the index again when a device still on v0.1 adds it back", async () => {
    await sync();
    on("A");
    git("pull", "-q", "--rebase");
    writeIndex("{}");
    commitAll("remember");
    git("push", "-q");
    on("B");
    expect((await sync()).status).toBe("ok");
    expectIndexGone();
    expectInSync();
  });
});
