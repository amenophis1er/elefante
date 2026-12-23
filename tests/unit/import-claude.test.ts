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
});
