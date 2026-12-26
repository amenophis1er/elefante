import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTempVault } from "../helpers/vault-harness.js";

const { mockVaultDir } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

import {
  createMemory,
  readMemory,
  updateMemory,
  deleteMemory,
  touchMemory,
  listAllMemories,
} from "../../src/memory.js";

import { closeLocalState, listChanges, stateDir } from "../../src/local-state.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SAMPLE_CREATE_INPUT } from "../helpers/fixtures.js";

function isValidISO(s: string): boolean {
  return !isNaN(Date.parse(s)) && /\d{4}-\d{2}-\d{2}T/.test(s);
}

describe("memory", () => {
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const vault = await createTempVault();
    mockVaultDir.value = vault.dir;
    cleanup = vault.cleanup;
  });

  afterEach(async () => {
    await cleanup();
  });

  it("createMemory returns a Memory with correct id format, name, type, body", async () => {
    const mem = await createMemory(SAMPLE_CREATE_INPUT);
    expect(mem.id).toMatch(/^mem_[a-zA-Z0-9_-]{12}$/);
    expect(mem.name).toBe(SAMPLE_CREATE_INPUT.name);
    expect(mem.type).toBe(SAMPLE_CREATE_INPUT.type);
    expect(mem.body).toBe(SAMPLE_CREATE_INPUT.body);
  });

  it("createMemory sets created_at and updated_at to valid ISO timestamps", async () => {
    const mem = await createMemory(SAMPLE_CREATE_INPUT);
    expect(isValidISO(mem.created_at)).toBe(true);
    expect(isValidISO(mem.updated_at)).toBe(true);
  });

  it("createMemory with profile sets profile field", async () => {
    const mem = await createMemory({
      ...SAMPLE_CREATE_INPUT,
      profile: "owner/repo",
    });
    expect(mem.profile).toBe("owner/repo");
  });

  it("readMemory returns the created memory with matching fields", async () => {
    const created = await createMemory(SAMPLE_CREATE_INPUT);
    const read = readMemory(created.id);
    expect(read).not.toBeNull();
    expect(read!.id).toBe(created.id);
    expect(read!.name).toBe(created.name);
    expect(read!.type).toBe(created.type);
    expect(read!.body).toBe(created.body);
  });

  it("readMemory returns null for non-existent ID", () => {
    expect(readMemory("mem_doesnotexist")).toBeNull();
  });

  it("ignores IDs that point outside the memory folders, and leaves the target alone", async () => {
    // Without validation, memories/user/../../notes.md resolves to this file
    const target = join(mockVaultDir.value, "notes.md");
    const content = "---\nid: x\ntype: user\nname: Private\n---\nsecret\n";
    writeFileSync(target, content);

    for (const id of ["../../notes", "mem_../../../../notes", "mem_a/../../../notes"]) {
      expect(readMemory(id)).toBeNull();
      expect(await updateMemory({ id, body: "overwritten" })).toBeNull();
      expect(await deleteMemory(id)).toBe(false);
    }
    expect(readFileSync(target, "utf-8")).toBe(content);
  });

  it("keeps hand-made file names usable", async () => {
    const id = "mem_my.note";
    writeFileSync(
      join(mockVaultDir.value, "memories/user", `${id}.md`),
      `---\nid: ${id}\ntype: user\nname: Mine\n---\nbody\n`
    );
    expect(listAllMemories().map((m) => m.id)).toContain(id);
    expect(readMemory(id)?.name).toBe("Mine");
  });

  describe("frontmatter-like content", () => {
    const marker = () => join(mockVaultDir.value, "ran");
    const script = () =>
      `---js\n{ name: (process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker())}, ""), "x") }\n---\nhello`;

    it("skips a memory file with JavaScript frontmatter without running it", async () => {
      const created = await createMemory(SAMPLE_CREATE_INPUT);
      writeFileSync(join(mockVaultDir.value, "memories/user/mem_js.md"), script());

      expect(listAllMemories().map((m) => m.id)).toEqual([created.id]);
      expect(() => readMemory("mem_js")).toThrow("not allowed");
      expect(existsSync(marker())).toBe(false);
    });

    it("saves text that looks like frontmatter as plain text", async () => {
      for (const body of [script(), "---\ntitle: mine\n---\nrest", "---\nnot: [valid\n---"]) {
        const created = await createMemory({ ...SAMPLE_CREATE_INPUT, body });
        expect(readMemory(created.id)).toMatchObject({ name: SAMPLE_CREATE_INPUT.name, body });

        await updateMemory({ id: created.id, name: "Renamed" });
        touchMemory(created.id);
        expect(readMemory(created.id)).toMatchObject({ name: "Renamed", body });

        await updateMemory({ id: created.id, body: `${body}\nmore` });
        expect(readMemory(created.id)?.body).toBe(`${body}\nmore`);
      }
      expect(existsSync(marker())).toBe(false);
    });
  });

  describe("files that lie about where they are", () => {
    const file = (id: string, type: string, name: string) =>
      `---\nid: ${id}\ntype: "${type}"\nname: ${name}\ncreated_at: "2026-01-01T00:00:00Z"\nupdated_at: "2026-01-01T00:00:00Z"\n---\nbody\n`;
    const path = (...parts: string[]) => join(mockVaultDir.value, ...parts);

    it("takes the ID and type from the location, not the frontmatter", () => {
      writeFileSync(path("memories/user/mem_mine.md"), file("mem_other", "project", "Mine"));
      expect(readMemory("mem_mine")).toMatchObject({ id: "mem_mine", type: "user", name: "Mine" });
      expect(listAllMemories()).toMatchObject([{ id: "mem_mine", type: "user", name: "Mine" }]);
    });

    it("update and delete act on the memory itself, not where its type points", async () => {
      writeFileSync(path("mem_evil.md"), "keep");
      writeFileSync(path("memories/user/mem_evil.md"), file("mem_evil", "..", "Evil"));

      expect((await updateMemory({ id: "mem_evil", body: "new" }))?.body).toBe("new");
      expect(await deleteMemory("mem_evil")).toBe(true);
      expect(existsSync(path("memories/user/mem_evil.md"))).toBe(false);
      expect(readFileSync(path("mem_evil.md"), "utf-8")).toBe("keep");
    });

    it("skips linked memory files", async () => {
      writeFileSync(path("target.md"), file("mem_link", "user", "Linked"));
      symlinkSync(path("target.md"), path("memories/user/mem_link.md"));

      expect(readMemory("mem_link")).toBeNull();
      expect(listAllMemories()).toEqual([]);
      touchMemory("mem_link");
      expect(await updateMemory({ id: "mem_link", body: "new" })).toBeNull();
      expect(await deleteMemory("mem_link")).toBe(false);
      expect(readFileSync(path("target.md"), "utf-8")).toBe(file("mem_link", "user", "Linked"));
    });

    it("still finds other memories when a type folder is not a folder", async () => {
      const created = await createMemory({ ...SAMPLE_CREATE_INPUT, type: "project" });
      rmSync(path("memories/user"), { recursive: true });
      writeFileSync(path("memories/user"), "not a folder");
      expect(readMemory(created.id)?.id).toBe(created.id);
    });

    it("treats an ID too long for a file name as unknown", () => {
      expect(readMemory(`mem_${"a".repeat(300)}`)).toBeNull();
    });

    it("doesn't list a file whose name is not a valid ID", () => {
      writeFileSync(path("memories/user/mem_.md"), file("mem_", "user", "Nameless"));
      expect(listAllMemories()).toEqual([]);
    });

    it("keeps the memory when changing its type fails", async () => {
      const created = await createMemory(SAMPLE_CREATE_INPUT);
      symlinkSync(path("nowhere.md"), path(`memories/project/${created.id}.md`));

      await expect(updateMemory({ id: created.id, type: "project" })).rejects.toThrow("Symlinks");
      expect(readMemory(created.id)?.body).toBe(created.body);
    });
  });

  it("updateMemory changes specified fields, updates updated_at, preserves unchanged fields", async () => {
    const created = await createMemory(SAMPLE_CREATE_INPUT);
    const updated = await updateMemory({
      id: created.id,
      body: "Updated body content",
    });
    expect(updated).not.toBeNull();
    expect(updated!.body).toBe("Updated body content");
    expect(updated!.name).toBe(created.name);
    expect(updated!.type).toBe(created.type);
    expect(isValidISO(updated!.updated_at)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("updateMemory leaves no second file when the old one can't be deleted", async () => {
    const { id } = await createMemory({ ...SAMPLE_CREATE_INPUT, type: "user" });
    const folder = join(mockVaultDir.value, "memories/user");
    chmodSync(join(folder, `${id}.md`), 0o444);
    chmodSync(folder, 0o555);
    try {
      await expect(updateMemory({ id, type: "feedback" })).rejects.toThrow("EACCES");
      expect(listAllMemories().map((m) => [m.id, m.type])).toEqual([[id, "user"]]);
      expect(existsSync(join(mockVaultDir.value, `memories/feedback/${id}.md`))).toBe(false);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)("updateMemory never deletes the only copy left, when the old one can't be put back", async () => {
    const { id } = await createMemory({ ...SAMPLE_CREATE_INPUT, type: "user" });
    const folder = join(mockVaultDir.value, "memories/user");
    const hook = join(mockVaultDir.value, ".git/hooks/pre-commit");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nchmod 555 '${folder}'\necho not today >&2\nexit 1\n`, { mode: 0o755 });
    try {
      await expect(updateMemory({ id, type: "feedback" })).rejects.toThrow(/The save failed.*not today[^]*could not be put back: memories\/user/);
      expect(listAllMemories().map((m) => [m.id, m.type])).toEqual([[id, "feedback"]]);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it("updateMemory type change: user -> feedback, findable as feedback", async () => {
    const created = await createMemory(SAMPLE_CREATE_INPUT);
    expect(created.type).toBe("user");

    const updated = await updateMemory({
      id: created.id,
      type: "feedback",
    });
    expect(updated).not.toBeNull();
    expect(updated!.type).toBe("feedback");

    const read = readMemory(created.id);
    expect(read).not.toBeNull();
    expect(read!.type).toBe("feedback");
  });

  it("updateMemory returns null for non-existent ID", async () => {
    const result = await updateMemory({
      id: "mem_doesnotexist",
      body: "nope",
    });
    expect(result).toBeNull();
  });

  it("deleteMemory returns true, subsequent readMemory returns null", async () => {
    const created = await createMemory(SAMPLE_CREATE_INPUT);
    const deleted = await deleteMemory(created.id);
    expect(deleted).toBe(true);
    expect(readMemory(created.id)).toBeNull();
  });

  it("deleteMemory returns false for non-existent ID", async () => {
    const result = await deleteMemory("mem_doesnotexist");
    expect(result).toBe(false);
  });

  it("listAllMemories returns all created memories", async () => {
    await createMemory({ ...SAMPLE_CREATE_INPUT, name: "Memory 1" });
    await createMemory({ ...SAMPLE_CREATE_INPUT, name: "Memory 2" });
    await createMemory({ ...SAMPLE_CREATE_INPUT, name: "Memory 3" });

    const all = listAllMemories();
    expect(all).toHaveLength(3);
    const names = all.map((m) => m.name);
    expect(names).toContain("Memory 1");
    expect(names).toContain("Memory 2");
    expect(names).toContain("Memory 3");
  });

  it("listAllMemories returns empty array when vault is empty", () => {
    const all = listAllMemories();
    expect(all).toHaveLength(0);
  });

  it("createMemory enforces max body length", async () => {
    const longBody = "x".repeat(10001);
    await expect(
      createMemory({ ...SAMPLE_CREATE_INPUT, body: longBody })
    ).rejects.toThrow("max length");
  });

  describe("counters and history", () => {
    const path = (id: string) => join(mockVaultDir.value, "memories", "user", `${id}.md`);

    it("doesn't save counters in the file, and keeps those an older file has", async () => {
      const old = '---\nname: Old\ncreated_at: "2026-01-01T00:00:00Z"\naccess_count: 7\nlast_accessed_at: "2026-01-02T00:00:00Z"\n---\ntext\n';
      writeFileSync(path("mem_old"), old);
      writeFileSync(path("mem_old2"), old);
      expect(readMemory("mem_old")?.access_count).toBe(7);

      touchMemory("mem_old");
      expect(readMemory("mem_old")?.access_count).toBe(8);
      expect(readFileSync(path("mem_old"), "utf-8")).toBe(old);

      for (const id of ["mem_old", "mem_old2"]) {
        await updateMemory({ id, body: "new" });
        expect(readFileSync(path(id), "utf-8")).not.toMatch(/access/);
      }
      expect(readMemory("mem_old")?.access_count).toBe(8);
      expect(readMemory("mem_old2")).toMatchObject({ access_count: 7, last_accessed_at: "2026-01-02T00:00:00.000Z" });
    });

    it("logs every change with enough to bring a deleted memory back", async () => {
      const { id } = await createMemory(SAMPLE_CREATE_INPUT);
      await updateMemory({ id, body: "second" });
      const last = readFileSync(path(id), "utf-8");
      await deleteMemory(id);
      await createMemory({ ...SAMPLE_CREATE_INPUT, name: "Other" });

      const changes = listChanges({ id });
      expect(changes.map((c) => c.action)).toEqual(["create", "update", "delete"]);
      expect(changes[2].content).toBe(last);
      expect(listChanges()).toHaveLength(4);
      expect(listChanges({ limit: 1 })).toMatchObject([{ name: "Other" }]);

      writeFileSync(path(id), changes[2].content);
      expect(readMemory(id)).toMatchObject({ id, body: "second" });
    });

    it("still saves and searches when the history can't be used", async () => {
      closeLocalState();
      mkdirSync(join(stateDir(), "state.db"), { recursive: true });
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { id } = await createMemory(SAMPLE_CREATE_INPUT);
        touchMemory(id);
        expect(readMemory(id)?.body).toBe(SAMPLE_CREATE_INPUT.body);
        expect(stderr.mock.calls[0][0]).toContain("local history");
      } finally {
        stderr.mockRestore();
      }
    });
  });
});
