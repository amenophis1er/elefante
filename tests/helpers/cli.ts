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

const results = new WeakMap<ChildProcessWithoutNullStreams, Promise<CliResult>>();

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
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.npm_command; // set when npx runs the tests
  const running = new Set<ChildProcessWithoutNullStreams>();

  function start(...args: string[]): ChildProcessWithoutNullStreams {
    return startNode(inject("cliPath"), ...args);
  }

  function startNode(...args: string[]): ChildProcessWithoutNullStreams {
    const child = spawn(process.execPath, args, { cwd: root, env });
    results.set(child, collect(child));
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
    startNode,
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

/** Everything the program printed, and how it ended. Works after it has ended too. */
export function finished(child: ChildProcessWithoutNullStreams): Promise<CliResult> {
  return results.get(child)!;
}

function collect(child: ChildProcessWithoutNullStreams): Promise<CliResult> {
  const result = new Promise<CliResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8"); // a character can be split over two chunks
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  result.catch(() => {}); // only a problem for those who ask for it
  return result;
}
