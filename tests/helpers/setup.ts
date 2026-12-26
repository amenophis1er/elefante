import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Keep the index and counters of test vaults out of the real ~/.elefante
const dir = mkdtempSync(join(tmpdir(), "elefante-state-"));
process.env.ELEFANTE_STATE_DIR = dir;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
