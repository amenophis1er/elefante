import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempVault } from "../helpers/vault-harness.js";

const { mockVaultDir } = vi.hoisted(() => {
  return { mockVaultDir: { value: "" } };
});

vi.mock("../../src/auth.js", () => ({
  get VAULT_DIR() { return mockVaultDir.value; },
  resolveAuth: vi.fn(),
}));

import { rebuildIndex, search, listMemories, stem } from "../../src/indexer.js";
import { closeLocalState, stateDir } from "../../src/local-state.js";
import { createMemory, readMemory } from "../../src/memory.js";

let cleanup: () => Promise<void>;

beforeEach(async () => {
  const vault = await createTempVault();
  mockVaultDir.value = vault.dir;
  cleanup = vault.cleanup;

  // Create 3 memories with distinct content
  await createMemory({
    name: "TypeScript preferences",
    type: "user",
    body: "Always use strict mode and ESM modules",
    tags: ["typescript", "config"],
  });

  await createMemory({
    name: "Database testing",
    type: "feedback",
    body: "Never mock the database in integration tests",
    tags: ["testing", "database"],
  });

  await createMemory({
    name: "Auth rewrite",
    type: "project",
    body: "Rewriting authentication middleware for legal compliance",
    tags: ["auth"],
    profile: "owner/repo",
  });

});

afterEach(async () => {
  await cleanup?.();
});

describe("the index", () => {
  const file = (id: string) => join(mockVaultDir.value, "memories", "user", `${id}.md`);
  const write = (id: string, name: string, more = "") =>
    writeFileSync(file(id), `---\nname: ${name}\nupdated_at: "2026-01-01T00:00:00Z"\n${more}---\ntext\n`);
  const names = () => listMemories().map((m) => m.name);
  const everyFile = () =>
    readdirSync(mockVaultDir.value, { recursive: true, encoding: "utf-8" })
      .filter((f) => !f.startsWith(".git/") && statSync(join(mockVaultDir.value, f)).isFile())
      .map((f) => [f, readFileSync(join(mockVaultDir.value, f), "utf-8")]);

  it("is not in the vault, and searching changes nothing there", async () => {
    const before = everyFile();
    const [first] = await search("typescript");
    await search("typescript");
    await rebuildIndex();

    expect(everyFile()).toEqual(before);
    expect(before.map(([name]) => name).filter((name) => name.startsWith("index"))).toEqual([]);
    expect(readMemory(first.memory.id)).toMatchObject({ access_count: 2 });
    expect(listMemories().find((m) => m.id === first.memory.id)?.access_count).toBe(2);
    expect(readMemory(first.memory.id)?.last_accessed_at).toMatch(/^20/);
  });

  it("follows files that are added, edited and deleted by hand", async () => {
    write("mem_hand", "Giraffe");
    expect((await search("giraffe"))[0].memory.id).toBe("mem_hand");

    // Same size and same modification time
    const { atime, mtime } = statSync(file("mem_hand"));
    write("mem_hand", "Leopard");
    utimesSync(file("mem_hand"), atime, mtime);
    expect((await search("leopard"))[0].memory.id).toBe("mem_hand");
    expect(names()).not.toContain("Giraffe");

    rmSync(file("mem_hand"));
    expect(names()).not.toContain("Leopard");
    expect(await search("leopard", { type: "user" })).toEqual([]);
  });

  it("leaves out a file it can't read, until it is fixed", () => {
    write("mem_bad", "Broken", "tags: [unclosed\n");
    write("mem_number", "Number", "tags: [2026]\n");
    expect(names()).toHaveLength(4);
    expect(names()).toContain("Number");
    write("mem_bad", "Fixed");
    expect(names()).toContain("Fixed");
  });

  it.each([
    ["deleted", (path: string) => rmSync(path)],
    ["damaged", (path: string) => writeFileSync(path, "not a database ".repeat(1000))],
  ])("is rebuilt when it was %s", async (_name, harm) => {
    const before = (await search("typescript")).map((r) => [r.memory.id, r.score.toFixed(3)]);
    closeLocalState();
    harm(join(stateDir(), "index.db"));
    expect((await search("typescript")).map((r) => [r.memory.id, r.score.toFixed(3)])).toEqual(before);
    expect(listMemories()).toHaveLength(3);
  });
});

describe("search", () => {
  it("finds TypeScript preferences by keyword 'typescript'", async () => {
    const results = await search("typescript");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "TypeScript preferences")).toBe(true);
  });

  it("finds Database testing by keyword 'database'", async () => {
    const results = await search("database");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "Database testing")).toBe(true);
  });

  it("finds Auth rewrite by keyword 'authentication'", async () => {
    const results = await search("authentication");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "Auth rewrite")).toBe(true);
  });

  it("filters by type", async () => {
    const results = await search("testing", { type: "feedback" });
    expect(results.length).toBeGreaterThanOrEqual(1);
    for (const r of results) {
      expect(r.memory.type).toBe("feedback");
    }
    expect(results.some((r) => r.memory.name === "Database testing")).toBe(true);
  });

  it("filters by profile: includes matching profile and global memories", async () => {
    const results = await search("auth", { profile: "owner/repo" });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "Auth rewrite")).toBe(true);
    // Global memories (profile: null) may also appear if they match
    for (const r of results) {
      expect(
        r.memory.profile === null || r.memory.profile === "owner/repo"
      ).toBe(true);
    }
  });

  it("filters by profile '__global__': only returns memories with null profile", async () => {
    const results = await search("strict mode", { profile: "__global__" });
    for (const r of results) {
      expect(r.memory.profile).toBeNull();
    }
  });

  it("returns empty array for non-matching query", async () => {
    const results = await search("zzzzqqqwww");
    expect(results).toEqual([]);
  });

  it("respects limit parameter", async () => {
    // Create extra memories so there are more than 1 possible result
    await createMemory({
      name: "Extra code style",
      type: "user",
      body: "Always use strict linting rules and strict formatting",
      tags: ["style"],
    });

    const results = await search("strict", undefined, 1);
    expect(results.length).toBe(1);
  });
});

describe("listMemories", () => {
  it("returns all memories as MemoryMeta (has path, no body)", () => {
    const metas = listMemories();
    expect(metas.length).toBe(3);
    for (const meta of metas) {
      expect(meta).toHaveProperty("path");
      expect(meta).toHaveProperty("id");
      expect(meta).toHaveProperty("name");
      expect(meta).not.toHaveProperty("body");
    }
  });

  it("filters by type", () => {
    const metas = listMemories({ type: "feedback" });
    expect(metas.length).toBe(1);
    expect(metas[0].type).toBe("feedback");
    expect(metas[0].name).toBe("Database testing");
  });

  it("sorts by importance descending", () => {
    const metas = listMemories({ sort: "importance" });
    for (let i = 1; i < metas.length; i++) {
      expect(metas[i - 1].importance).toBeGreaterThanOrEqual(metas[i].importance);
    }
  });

  it("sorts by created descending (newer first)", () => {
    const metas = listMemories({ sort: "created" });
    for (let i = 1; i < metas.length; i++) {
      expect(metas[i - 1].created_at >= metas[i].created_at).toBe(true);
    }
  });

  it("supports pagination with offset and limit", () => {
    const all = listMemories(undefined, 20, 0);
    const page = listMemories(undefined, 1, 1);
    expect(page.length).toBe(1);
    // The single result should match the second item from the full list
    expect(page[0].id).toBe(all[1].id);
  });
});

describe("stem", () => {
  it("strips common suffixes", () => {
    expect(stem("testing")).toBe("test");
    expect(stem("databases")).toBe("databas");
    expect(stem("configured")).toBe("configur");
    expect(stem("memories")).toBe("memory");
    expect(stem("persistence")).toBe("persist");
  });

  it("preserves short words", () => {
    expect(stem("db")).toBe("db");
    expect(stem("api")).toBe("api");
  });
});

describe("search v2 improvements", () => {
  it("ranks name matches higher than body matches", async () => {
    await createMemory({
      name: "Linting rules",
      type: "feedback",
      body: "Some unrelated content about deployment",
    });
    await createMemory({
      name: "Deployment pipeline",
      type: "project",
      body: "We use strict linting in the pipeline",
    });

    const results = await search("linting");
    expect(results.length).toBeGreaterThanOrEqual(2);
    // "Linting rules" should rank first (name match > body match)
    expect(results[0].memory.name).toBe("Linting rules");
  });

  it("finds memories via synonym: 'db' finds 'database'", async () => {
    const results = await search("db");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "Database testing")).toBe(true);
  });

  it("finds memories via stemming: 'persist' finds 'persistence'", async () => {
    await createMemory({
      name: "Data persistence layer",
      type: "reference",
      body: "We use SQLite for local persistence of session data",
    });

    const results = await search("persist");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "Data persistence layer")).toBe(true);
  });

  it("boosts exact tag matches", async () => {
    // "Database testing" has tag "database"
    // Search for "database" should find it with high score
    const results = await search("database");
    expect(results.length).toBeGreaterThanOrEqual(1);
    const dbResult = results.find((r) => r.memory.name === "Database testing");
    expect(dbResult).toBeDefined();
    // It should rank highly since both name and tag match
    expect(results[0].memory.name).toBe("Database testing");
  });

  it("handles multi-word phrase queries", async () => {
    const results = await search("strict mode");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.memory.name === "TypeScript preferences")).toBe(true);
  });
});

describe("words that are also built-in property names", () => {
  // "constructor" and "__proto__" exist on every plain JavaScript object
  const WORDS = ["constructor", "__proto__"];

  it.each(WORDS)("can search for %s when no memory contains it", async (word) => {
    // Fuzzy matching may still find similar words, with a low score
    const best = async () => Math.max(0, ...(await search(word)).map((r) => r.score));

    expect(await best()).toBeLessThan(1);
  });

  it.each(WORDS)("saves and finds memories containing %s", async (word) => {
    const inText = await createMemory({ name: "Pattern", type: "user", body: `use the ${word} pattern` });
    const inTag = await createMemory({ name: "Tagged", type: "user", body: "nothing special", tags: [word] });
    const found = async () => (await search(word, undefined, 2)).map((r) => r.memory.id).sort();

    expect(await found()).toEqual([inText.id, inTag.id].sort());
    await rebuildIndex();
    expect(await found()).toEqual([inText.id, inTag.id].sort());

    const ordinary = await createMemory({ name: "Ordinary", type: "user", body: "zebra" });
    expect((await search("zebra")).map((r) => r.memory.id)).toEqual([ordinary.id]);
  });
});
