import { homedir } from "node:os";
import { sep } from "node:path";
import { createInterface } from "node:readline/promises";

export function displayPath(path: string): string {
  return path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path;
}

/** What people type to run Elefante. After `npx elefante-mcp setup` there is no `elefante` command. */
export function commandName(): string {
  return process.env.npm_command === "exec" ? "npx elefante-mcp" : "elefante";
}

export function joinNames(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Thrown when the user stops at a question, with Ctrl+C or Ctrl+D. */
export class StoppedError extends Error {
  constructor() {
    super(`Stopped. What is marked as done stays done. Run the same command again to continue.`);
  }
}

export const isInteractive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

export async function ask(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const stop = new AbortController();
  terminal.once("SIGINT", () => stop.abort());
  terminal.once("close", () => stop.abort());
  try {
    return (await terminal.question(question, { signal: stop.signal })).trim().toLowerCase();
  } catch {
    console.log();
    throw new StoppedError();
  } finally {
    terminal.close();
  }
}

/** Enter means `byDefault`. Asks again after anything else than a yes or a no. */
export async function confirm(question: string, byDefault: boolean): Promise<boolean> {
  for (;;) {
    const answer = await ask(`${question} ${byDefault ? "[Y/n]" : "[y/N]"} `);
    if (!answer) return byDefault;
    if (["y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
  }
}
