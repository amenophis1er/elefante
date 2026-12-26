import { homedir } from "node:os";
import { sep } from "node:path";
import { createInterface, type Interface } from "node:readline";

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

let terminal: Interface | null = null;
let answers: AsyncIterator<string>;
let isAsking = false;
let isClosed = false;

/** One reader for all questions, so answers typed ahead aren't lost. */
function open(): Interface {
  if (terminal) return terminal;
  terminal = createInterface({ input: process.stdin, output: process.stdout });
  answers = terminal[Symbol.asyncIterator]();
  terminal.on("close", () => (isClosed = true));
  terminal.on("SIGINT", () => {
    if (!isAsking) process.exit(130); // as without a reader
    terminal?.close();
  });
  return terminal;
}

/** Call it when there are no more questions. The program doesn't end before that. */
export function closeTerminal(): void {
  terminal?.close();
}

export async function ask(question: string): Promise<string> {
  const reader = open();
  isAsking = true;
  reader.setPrompt(question);
  if (isClosed) process.stdout.write(question); // answers typed ahead can still be there
  else reader.prompt();
  const { value, done } = await answers.next();
  isAsking = false;
  if (!done) return value.trim().toLowerCase();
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
