import { homedir } from "node:os";
import { sep } from "node:path";
import { createInterface, type Interface } from "node:readline";

export function displayPath(path: string): string {
  return path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path;
}

/**
 * What people type to run Elefante. After `npx elefante-mcp@latest setup` there is no `elefante`
 * command. Without `@latest`, npx would install a second copy, and keep using it when it is old.
 */
export function commandName(): string {
  return process.env.npm_command === "exec" ? "npx elefante-mcp@latest" : "elefante";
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

let terminal: Interface | null = null;
let isClosed = false;
let waiting: ((line: string | null) => void) | null = null;
/** Answers typed ahead. */
const early: string[] = [];

/** One reader for all questions, so answers typed ahead aren't lost. */
function open(): void {
  if (terminal) return;
  terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (line: string | null) => {
    const resolve = waiting;
    waiting = null;
    resolve?.(line);
  };
  terminal.on("line", (line) => {
    if (waiting) answer(line);
    else if (line.trim()) early.push(line); // Enter alone was not meant for a question that comes later
  });
  terminal.on("close", () => {
    isClosed = true;
    answer(null);
  });
  terminal.on("SIGINT", () => {
    if (waiting) return terminal?.close();
    console.error(`\n${new StoppedError().message}`);
    process.exit(130);
  });
}

/** Call it when there are no more questions. The program doesn't end before that. */
export function closeTerminal(): void {
  if (!terminal) return;
  terminal.close();
  (process.stdin as { unref?: () => void }).unref?.(); // when it is a pipe that stays open
}

export async function ask(question: string): Promise<string> {
  open();
  let line: string | null | undefined = early.shift();
  if (line !== undefined) console.log(question + line);
  else if (isClosed) line = null;
  else {
    terminal!.setPrompt(question);
    line = await new Promise<string | null>((resolve) => {
      waiting = resolve;
      terminal!.prompt();
    });
  }
  if (line !== null) return line.trim().toLowerCase();
  console.log();
  throw new StoppedError();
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
