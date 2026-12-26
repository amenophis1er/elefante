import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { home } = vi.hoisted(() => ({ home: { value: "" } }));

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => home.value,
}));

import { discoverClaudeMemories } from "../../src/import-claude.js";

describe("discoverClaudeMemories", () => {
  beforeEach(() => {
    home.value = mkdtempSync(join(tmpdir(), "elefante-home-"));
  });

  afterEach(() => {
    rmSync(home.value, { recursive: true, force: true });
  });

  it("reads YAML memories and skips JavaScript ones without running them", async () => {
    const dir = join(home.value, ".claude", "projects", "-nowhere", "memory");
    const marker = join(home.value, "ran");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "good.md"), "---\nname: Good\ntype: project\n---\n\nbody\n");
    writeFileSync(
      join(dir, "bad.md"),
      `---js\n{ name: (process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, ""), "x") }\n---\nbody\n`
    );

    expect(await discoverClaudeMemories()).toMatchObject([{ name: "Good", type: "project", body: "body" }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("reads the type where Claude Code writes it, then where it used to be", async () => {
    const dir = join(home.value, ".claude", "projects", "-nowhere", "memory");
    mkdirSync(dir, { recursive: true });
    const files = {
      a: "name: a\nmetadata:\n  node_type: memory\n  type: project",
      b: "name: b\ntype: feedback",
      c: "name: c\ntype: user\nmetadata:\n  type: reference",
      d: "name: d\ntype: idea\nmetadata: none",
      e: "name: e\ntype: feedback\nmetadata:\n  type: idea",
      f: "description: 2026",
    };
    for (const [name, frontmatter] of Object.entries(files)) writeFileSync(join(dir, `${name}.md`), `---\n${frontmatter}\n---\n\nbody\n`);
    const found = await discoverClaudeMemories();
    expect(found.map((m) => [m.name, m.type])).toEqual([
      ["a", "project"], ["b", "feedback"], ["c", "reference"], ["d", null], ["e", "feedback"], ["f", null],
    ]);
    expect(found[5].description).toBe("2026");
  });
});
