import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    cliPath: string;
  }
}

/** Compiles the current source, so tests can run the real program as separate processes. */
export default function setup(project: TestProject): () => void {
  const root = project.config.root;
  const dir = join(root, "node_modules", ".cache", `elefante-cli-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, "package.json"), join(dir, "package.json"));
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--outDir", join(dir, "dist"), "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"], {
    cwd: root,
    stdio: "inherit",
  });
  project.provide("cliPath", join(dir, "dist", "cli.js"));
  return () => rmSync(dir, { recursive: true, force: true });
}
