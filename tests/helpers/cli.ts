import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject } from "vitest";

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** A separate home folder, vault and state, for running the real program. */
export function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "elefante-cli-"));
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(
    join(home, ".gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n"
  );
  const vault = join(root, "vault");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ELEFANTE_VAULT_DIR: vault,
    ELEFANTE_STATE_DIR: join(root, "state"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const running = new Set<ChildProcessWithoutNullStreams>();

  function start(...args: string[]): ChildProcessWithoutNullStreams {
    const child = spawn(process.execPath, [inject("cliPath"), ...args], { cwd: root, env });
    running.add(child);
    child.on("close", () => running.delete(child));
    child.stdin.on("error", () => {}); // the program may end first
    return child;
  }

  return {
    root,
    home,
    vault,
    env,
    start,
    run(...args: string[]): Promise<CliResult> {
      const child = start(...args);
      child.stdin.end();
      return finished(child);
    },
    async cleanup(): Promise<void> {
      await Promise.all([...running].map((child) => {
        const done = new Promise((resolve) => child.once("close", resolve));
        child.kill("SIGKILL");
        return done;
      }));
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export function finished(child: ChildProcessWithoutNullStreams): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
