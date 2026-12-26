import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_VAULT_DIR, VAULT_DIR } from "./auth.js";
import { LAUNCHER, nodePath } from "./local-copy.js";

const exec = promisify(execFile);

const SERVER = "elefante";
export const BACKUPS_DIR = join(homedir(), ".elefante", "backups");
const BACKUPS_KEPT = 5;

/** How an agent starts Elefante. */
export interface Connection {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Switched off by the user, so the agent doesn't start it. */
  isOff?: boolean;
}

export interface Agent {
  /** Also the name of its command. */
  id: string;
  name: string;
  /** Where the agent keeps its MCP servers. */
  settingsFile: () => string;
  /** Null when it isn't connected. Throws when its settings can't be read. */
  read: () => Promise<Connection | null>;
  add: (connection: Connection) => Promise<void>;
  remove: () => Promise<void>;
  /** A reason why it can't be connected, although it is installed. */
  problem?: () => Promise<string | null>;
}

export const claudeSettings = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");

/** The agents that `setup` connects. Each one's own command changes its settings, so the format is always right. */
export const AGENTS: Agent[] = [
  {
    id: "claude",
    name: "Claude Code",
    settingsFile: () => join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json"),
    async read() {
      return toConnection(readJson(this.settingsFile())?.mcpServers?.[SERVER]);
    },
    async add({ command, args, env }) {
      const before = readJson(this.settingsFile())?.mcpServers?.[SERVER];
      if (before) await this.remove(); // it refuses to replace one
      try {
        // Otherwise the model only sees the names of the tools until it searches for them
        const server = { type: "stdio", command, args, env, alwaysLoad: true };
        await run("claude", ["mcp", "add-json", "--scope", "user", SERVER, JSON.stringify(server)]);
      } catch (err) {
        if (before) await run("claude", ["mcp", "add-json", "--scope", "user", SERVER, JSON.stringify(before)]).catch(() => {});
        throw err;
      }
    },
    async remove() {
      await run("claude", ["mcp", "remove", "--scope", "user", SERVER]);
    },
  },
  {
    id: "codex",
    name: "Codex",
    settingsFile: () => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"),
    async read() {
      const servers = JSON.parse(await run("codex", ["mcp", "list", "--json"])) as { name: string; enabled?: boolean; transport: object }[];
      const server = servers.find(({ name }) => name === SERVER);
      return toConnection(server && { ...server.transport, enabled: server.enabled });
    },
    async add({ command, args, env }) {
      const options = Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
      await run("codex", ["mcp", "add", SERVER, ...options, "--", command, ...args]);
    },
    async remove() {
      await run("codex", ["mcp", "remove", SERVER]);
    },
  },
  {
    id: "pi",
    name: "Pi",
    settingsFile: () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "mcp.json"),
    async read() {
      return toConnection(readJson(this.settingsFile())?.mcpServers?.[SERVER]);
    },
    async add({ command, args, env }) {
      const options = Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
      // Otherwise its model doesn't know the tools until it searches for them
      options.push("--exposure", "direct", "--description", "The user's memories, shared by all their agents");
      await run("pi", ["mcp", "add", SERVER, ...options, "--", command, ...args]);
    },
    async remove() {
      await run("pi", ["mcp", "remove", SERVER]);
    },
    async problem() {
      const help = await run("pi", ["mcp", "--help"]).catch(() => "");
      return help.includes("pi mcp add") ? null : "this version of Pi has no MCP support. Update it with `pi update`";
    },
  },
];

export function isInstalled(agent: Agent): boolean {
  if (process.platform === "win32") return false; // not supported yet, see `manualSettings`
  return (process.env.PATH ?? "").split(delimiter).some((folder) => {
    try {
      const path = join(folder, agent.id);
      accessSync(path, constants.X_OK);
      return folder !== "" && statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

export function findAgent(id: string): Agent {
  const agent = AGENTS.find((a) => a.id === id.toLowerCase());
  if (agent) return agent;
  throw new Error(`Elefante doesn't know how to connect ${id}. It knows ${AGENTS.map((a) => a.id).join(", ")}. For others, see \`connect --print\`.`);
}

/** The settings that decide where the vault is have to be the same for every agent. */
export function wantedConnection(): Connection {
  const env: Record<string, string> = {};
  if (VAULT_DIR !== DEFAULT_VAULT_DIR) env.ELEFANTE_VAULT_DIR = VAULT_DIR; // the full path
  if (process.env.ELEFANTE_STATE_DIR) env.ELEFANTE_STATE_DIR = resolve(process.env.ELEFANTE_STATE_DIR);
  return { command: nodePath(), args: [LAUNCHER, "mcp"], env };
}

export const vaultOf = ({ env }: Connection) => env.ELEFANTE_VAULT_DIR || DEFAULT_VAULT_DIR;

/** Whether it is what `setup` makes. Other variables in it are the user's own. */
export function isWanted(connection: Connection): boolean {
  if (connection.isOff) return false;
  const wanted = wantedConnection();
  const key = (c: Connection) => JSON.stringify([c.command, c.args, vaultOf(c), c.env.ELEFANTE_STATE_DIR ?? null]);
  return key(connection) === key(wanted);
}

/** For agents that people connect themselves. */
export function manualSettings(): string {
  const { command, args, env } = { ...wantedConnection(), ...(process.platform === "win32" ? { command: "npx", args: ["-y", "elefante-mcp", "mcp"] } : {}) };
  return JSON.stringify({ mcpServers: { [SERVER]: { command, args, ...(Object.keys(env).length > 0 ? { env } : {}) } } }, null, 2);
}

/** Returns false when the agent was connected already. */
export async function connect(agent: Agent): Promise<boolean> {
  const current = await agent.read();
  if (current && isWanted(current)) return false;
  if (current && vaultOf(current) !== VAULT_DIR) {
    throw new Error(`it already uses another vault, ${vaultOf(current)}. To change that, disconnect it first`);
  }
  const wanted = wantedConnection();
  backUp(agent.settingsFile());
  const { ELEFANTE_VAULT_DIR, ELEFANTE_STATE_DIR, ...own } = current?.env ?? {};
  await agent.add({ ...wanted, env: { ...own, ...wanted.env } });
  const now = await agent.read();
  if (!now || !isWanted(now)) throw new Error(`its settings didn't change as expected. See ${agent.settingsFile()}`);
  return true;
}

/** Connected, or with something left of a connection. */
export async function hasElefante(agent: Agent): Promise<boolean> {
  if ((await agent.read()) !== null) return true;
  const rules = agent.id === "claude" && readJson(claudeSettings())?.permissions?.allow;
  return Array.isArray(rules) && rules.some((rule) => ALLOWED_TOOLS.includes(rule));
}

/** Returns false when there was nothing to remove. */
export async function disconnect(agent: Agent): Promise<boolean> {
  const isConnected = (await agent.read()) !== null;
  if (isConnected) {
    backUp(agent.settingsFile());
    await agent.remove();
  }
  const hadRules = agent.id === "claude" && changeRules((rules) => rules.filter((rule) => !ALLOWED_TOOLS.includes(rule)));
  return isConnected || hadRules;
}

/** Everything but deleting. */
export const ALLOWED_TOOLS = ["search", "read", "list", "write", "update", "sync"].map((tool) => `mcp__${SERVER}__memory_${tool}`);

export function areToolsAllowed(): boolean {
  const rules = readJson(claudeSettings())?.permissions?.allow;
  return Array.isArray(rules) && ALLOWED_TOOLS.every((rule) => rules.includes(rule));
}

/** Lets Claude Code use Elefante without asking each time. */
export function allowTools(): void {
  changeRules((rules) => [...rules, ...ALLOWED_TOOLS.filter((rule) => !rules.includes(rule))]);
}

/** Returns false when nothing had to change. */
function changeRules(change: (rules: string[]) => string[]): boolean {
  const file = claudeSettings();
  const settings = readJson(file) ?? {};
  const rules = settings.permissions?.allow ?? [];
  if (!Array.isArray(rules)) throw new Error(`${file} has something else than a list in permissions.allow`);
  const changed = change(rules);
  if (changed.length === rules.length) return false;
  backUp(file);
  settings.permissions = { ...settings.permissions, allow: changed };
  if (changed.length === 0) delete settings.permissions.allow;
  if (Object.keys(settings.permissions).length === 0) delete settings.permissions;
  writeJson(file, settings);
  return true;
}

function readJson(file: string): Record<string, any> | null {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (!text.trim()) return null;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Without the parser's message, which can quote a secret
  }
  throw new Error(`${file} is not valid JSON. Correct it, then try again`);
}

/** Keeps the indentation, and a link to a file elsewhere (as people with dotfiles have). */
function writeJson(file: string, value: unknown): void {
  let target = file;
  let indent: string | number = 2;
  let mode = 0o600;
  if (existsSync(file)) {
    target = realpathSync(file);
    indent = /^[ \t]+(?=")/m.exec(readFileSync(target, "utf-8"))?.[0] ?? 2;
    mode = statSync(target).mode & 0o777;
  } else {
    mkdirSync(dirname(file), { recursive: true });
  }
  const temporary = `${target}.elefante-${process.pid}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, indent)}\n`, { mode });
    chmodSync(temporary, mode);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** These files can hold passwords, so only their owner can read the copies. */
function backUp(file: string): void {
  if (!existsSync(file)) return;
  mkdirSync(BACKUPS_DIR, { recursive: true, mode: 0o700 });
  const name = basename(file).replace(/^\./, "");
  const isCopy = (other: string) => other.endsWith(`-${name}`) && /^\d{4}-/.test(other);
  const copy = join(BACKUPS_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}`);
  copyFileSync(file, copy);
  chmodSync(copy, 0o600);
  for (const old of readdirSync(BACKUPS_DIR).filter(isCopy).sort().slice(0, -BACKUPS_KEPT)) rmSync(join(BACKUPS_DIR, old), { force: true });
}

function toConnection(value: unknown): Connection | null {
  if (!value || typeof value !== "object") return null;
  const { command, args, env, enabled } = value as Partial<Connection> & { enabled?: boolean };
  // One with a URL is a connection too, but never the wanted one
  return { command: command ?? "", args: args ?? [], env: env ?? {}, isOff: enabled === false };
}

/** From the home folder, because a project can have settings of its own. */
async function run(command: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec(command, args, { cwd: homedir(), timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const { stderr, code, killed } = err as { stderr?: string; code?: string | number; killed?: boolean };
    const name = `\`${command} ${args.slice(0, 2).join(" ")}\``;
    if (killed) throw new Error(`${name} didn't finish within a minute`);
    // Node's own message has the whole command, with the values of the user's variables
    throw new Error(`${name} failed: ${stderr?.trim() || `it ended with ${code} and said nothing`}`);
  }
}
