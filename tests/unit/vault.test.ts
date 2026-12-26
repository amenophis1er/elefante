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
  writeVaultFile,
  readVaultFile,
  deleteVaultFile,
  vaultFileExists,
  isInitialized,
  getConfig,
  commit,
  getHeadCommit,
  getStatus,
} from "../../src/vault.js";
import { init } from "../../src/setup.js";

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

describe("vault", () => {
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const vault = await createTempVault();
    mockVaultDir.value = vault.dir;
    cleanup = vault.cleanup;
  });

  afterEach(async () => {
    await cleanup();
  });

  it("writeVaultFile + readVaultFile round-trip", () => {
    const content = "hello world\nline two";
    writeVaultFile("test.txt", content);
    expect(readVaultFile("test.txt")).toBe(content);
  });

  it("writeVaultFile creates intermediate directories", () => {
    writeVaultFile("a/b/c/deep.txt", "nested");
    expect(readVaultFile("a/b/c/deep.txt")).toBe("nested");
  });

  it("deleteVaultFile removes the file", () => {
    writeVaultFile("to-delete.txt", "bye");
    expect(vaultFileExists("to-delete.txt")).toBe(true);
    deleteVaultFile("to-delete.txt");
    expect(vaultFileExists("to-delete.txt")).toBe(false);
  });

  it("deleteVaultFile on non-existent file is a no-op", () => {
    expect(() => deleteVaultFile("does-not-exist.txt")).not.toThrow();
  });

  it("vaultFileExists returns true for existing file, false for non-existent", () => {
    writeVaultFile("exists.txt", "yes");
    expect(vaultFileExists("exists.txt")).toBe(true);
    expect(vaultFileExists("nope.txt")).toBe(false);
  });

  it("readVaultFile throws on path traversal", () => {
    expect(() => readVaultFile("../../../etc/passwd")).toThrow("traversal");
  });

  it("writeVaultFile throws on path traversal", () => {
    expect(() => writeVaultFile("../outside", "data")).toThrow("traversal");
  });

  it("rejects a sibling directory that shares the vault's name as a prefix", () => {
    const sibling = `../${basename(mockVaultDir.value)}-other/secret.md`;
    expect(() => readVaultFile(sibling)).toThrow("traversal");
    expect(() => writeVaultFile(sibling, "data")).toThrow("traversal");
    expect(() => deleteVaultFile(sibling)).toThrow("traversal");
    expect(() => vaultFileExists(sibling)).toThrow("traversal");
  });

  it("allows file names that merely start with two dots", () => {
    writeVaultFile("..notes.txt", "fine");
    expect(readVaultFile("..notes.txt")).toBe("fine");
  });

  describe("symlinks", () => {
    let outside: string;

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), "elefante-outside-"));
      writeFileSync(join(outside, "secret.md"), "secret");
    });

    afterEach(() => {
      rmSync(outside, { recursive: true, force: true });
    });

    it("refuses a linked file, and leaves its target alone", () => {
      symlinkSync(join(outside, "secret.md"), join(mockVaultDir.value, "link.md"));
      expect(vaultFileExists("link.md")).toBe(false);
      expect(() => readVaultFile("link.md")).toThrow("Symlinks");
      expect(() => writeVaultFile("link.md", "changed")).toThrow("Symlinks");
      expect(() => deleteVaultFile("link.md")).toThrow("Symlinks");
      expect(readFileSync(join(outside, "secret.md"), "utf-8")).toBe("secret");
    });

    it("refuses a linked directory", () => {
      symlinkSync(outside, join(mockVaultDir.value, "linked"));
      expect(vaultFileExists("linked/secret.md")).toBe(false);
      expect(() => readVaultFile("linked/secret.md")).toThrow("Symlinks");
      expect(() => writeVaultFile("linked/new/file.md", "x")).toThrow("Symlinks");
      expect(existsSync(join(outside, "new"))).toBe(false);
    });

    it("doesn't create the target of a dangling link", () => {
      symlinkSync(join(outside, "new.md"), join(mockVaultDir.value, "dangling.md"));
      expect(() => writeVaultFile("dangling.md", "x")).toThrow("Symlinks");
      expect(existsSync(join(outside, "new.md"))).toBe(false);
    });

    it("treats unreachable paths as missing", () => {
      writeVaultFile("afile", "x");
      expect(vaultFileExists("afile/x.md")).toBe(false);
      expect(vaultFileExists(`${"a".repeat(300)}.md`)).toBe(false);
    });

    it("ignores a linked config file", () => {
      writeFileSync(join(outside, "config.yaml"), "memory:\n  max_body_length: 1\n");
      const config = join(mockVaultDir.value, ".elefante", "config.yaml");
      rmSync(config);
      symlinkSync(join(outside, "config.yaml"), config);
      expect(getConfig().memory.max_body_length).toBe(10000);
    });

    it("still works when the vault itself is reached through a link", () => {
      const link = join(outside, "vault");
      symlinkSync(mockVaultDir.value, link);
      mockVaultDir.value = link;
      writeVaultFile("a/b.md", "fine");
      expect(readVaultFile("a/b.md")).toBe("fine");
    });

    it.each([
      ["a linked folder", "memories", "."],
      ["a linked config file", ".elefante/config.yaml", "config.yaml"],
    ])("init refuses to write through %s in the cloned repo", async (_name, link, to) => {
      const source = join(outside, "source");
      const target = join(outside, "target");
      mkdirSync(source);
      mkdirSync(target);
      mkdirSync(dirname(join(source, link)), { recursive: true });
      symlinkSync(join(target, to), join(source, link));
      execSync(
        "git init -q && git add . && git -c user.name=t -c user.email=t@example.com commit -qm x",
        { cwd: source, stdio: "pipe" }
      );
      mockVaultDir.value = join(outside, "clone");
      await expect(init(source)).rejects.toThrow("Symlinks");
      expect(readdirSync(target)).toEqual([]);
    });
  });

  it("isInitialized returns true for temp vault with .git", () => {
    expect(isInitialized()).toBe(true);
  });

  it("getConfig returns config with correct defaults merged", () => {
    const config = getConfig();
    expect(config.version).toBe("0.1");
    expect(config.memory.max_body_length).toBe(10000);
    expect(config.sync.commit_strategy).toBe("immediate");
    expect(config.sync.batch_window_ms).toBe(5000);
    expect(config.sync.push_strategy).toBe("async");
  });

  it("commit creates a git commit", async () => {
    writeVaultFile("committed.txt", "data");
    await commit("test commit message", ["committed.txt"]);

    const log = execSync("git log --oneline -1", {
      cwd: mockVaultDir.value,
      encoding: "utf-8",
    });
    expect(log).toContain("test commit message");
  });

  it("getHeadCommit returns a commit hash", async () => {
    const hash = await getHeadCommit();
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
  });

  it("getStatus returns initialized status with correct shape", async () => {
    const status = await getStatus();
    expect(status.initialized).toBe(true);
    expect(status.clean).toBe(true);
    expect(status.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(status.memoriesCount).toBe(0);
  });

  it("commits a file that was added and deleted before it was ever committed as nothing", async () => {
    const before = await getHeadCommit();
    await commit("nothing", ["memories/user/mem_gone.md"]);
    expect(await getHeadCommit()).toBe(before);
  });

  describe("without Git", () => {
    beforeEach(async () => {
      mockVaultDir.value = join(mockVaultDir.value, "local");
      await init();
    });

    it("init creates a vault that is only a folder", async () => {
      expect(isInitialized()).toBe(true);
      expect(existsSync(join(mockVaultDir.value, ".git"))).toBe(false);
      expect(await getStatus()).toEqual({
        initialized: true, clean: true, commit: null, memoriesCount: 0, sync: "none", problem: null,
      });
      expect(await init()).toEqual({ created: false, sync: null });
    });

    it("init leaves a folder with other files alone", async () => {
      mockVaultDir.value = join(mockVaultDir.value, "memories");
      await expect(init()).rejects.toThrow("already contains files");
    });
  });

  it("getStatus detects dirty vault", async () => {
    // Modify an already-tracked file so git diff detects it
    writeVaultFile(".elefante/config.yaml", "modified: true\n");
    const status = await getStatus();
    expect(status.initialized).toBe(true);
    expect(status.clean).toBe(false);
  });

  it("getStatus counts memory files", async () => {
    writeVaultFile("memories/user/mem_test1234.md", "test");
    writeVaultFile("memories/feedback/mem_test5678.md", "test");
    const status = await getStatus();
    expect(status.memoriesCount).toBe(2);
  });

  it("getConfig uses the default for a number that isn't one", () => {
    writeVaultFile(".elefante/config.yaml", "sync:\n  poll_interval_s: often\n  batch_window_ms:\nmemory: 5\n");
    expect(getConfig()).toMatchObject({ sync: { poll_interval_s: 60, batch_window_ms: 5000 }, memory: { max_body_length: 10000 } });
  });

  it("getConfig merges partial config with defaults", () => {
    // Write a partial config that only overrides one field
    writeVaultFile(".elefante/config.yaml", 'version: "0.2"\n');
    const config = getConfig();
    expect(config.version).toBe("0.2");
    // Defaults should still be present
    expect(config.memory.max_body_length).toBe(10000);
  });
});
