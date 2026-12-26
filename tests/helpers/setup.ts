import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// A Git hook sets these, and the tests' Git commands would then change that repository
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY"]) {
  delete process.env[name];
}

// Keep the index and counters of test vaults out of the real ~/.elefante
const dir = mkdtempSync(join(tmpdir(), "elefante-state-"));
process.env.ELEFANTE_STATE_DIR = dir;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
