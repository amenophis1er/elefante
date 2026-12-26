import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AGENTS, ALLOWED_TOOLS, BACKUPS_DIR, allowTools, areToolsAllowed, claudeSettings, connect, disconnect, hasElefante, isInstalled, isWanted, manualSettings, wantedConnection, type Agent } from "./agents.js";
import { VAULT_DIR } from "./auth.js";
import { checkConnection, checkSharing } from "./check.js";
import { importClaudeMemories } from "./import-claude.js";
import { LAUNCHER, installLocalCopy, runningVersion } from "./local-copy.js";
import { init } from "./setup.js";
import { flushBatch } from "./sync.js";
import { StoppedError, ask, commandName, confirm, displayPath, isInteractive, joinNames } from "./terminal.js";

const exec = promisify(execFile);

export interface SetupOptions {
  /** Connects every agent found, without questions. */
  yes?: boolean;
  /** Undefined asks, or leaves it alone without questions. */
  allowTools?: boolean;
  import?: boolean;
}

const done = (text: string) => console.log(`✓ ${text}`);
const failed = (text: string) => console.error(`✗ ${text}`);
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** From nothing to agents that share a vault. Returns false when something didn't work. */
export async function setup(options: SetupOptions): Promise<boolean> {
  requireAnswers(options);
  const { created } = await init();
  done(`${created ? "Vault created" : "Your vault is ready"} in ${displayPath(VAULT_DIR)}`);
  const { connected, ok } = await connectAgents([], options);
  const isCopied = options.import || connected.some((a) => a.id === "claude") ? await offerImport(options) : true;
  if (connected.length > 0) printNextSteps(connected);
  return ok && isCopied;
}

/** With an empty `chosen`, all that are installed. The vault is created when there is none. */
export async function connectAgents(chosen: Agent[], options: SetupOptions): Promise<{ connected: Agent[]; ok: boolean }> {
  requireAnswers(options);
  const missing = chosen.find((a) => !isInstalled(a));
  if (missing) throw new Error(`${missing.name} can't be connected: the command \`${missing.id}\` was not found.`);
  await init();
  const agents = chosen.length > 0 ? chosen : AGENTS.filter(isInstalled);
  if (agents.length === 0) {
    console.log(`\nNo agent was found that Elefante can connect by itself (${joinNames(AGENTS.map((a) => a.name))}).`);
    await printConnection();
    return { connected: [], ok: true };
  }

  const old: Agent[] = [];
  for (const agent of agents) if (await isConnected(agent)) old.push(agent);
  let fresh = agents.filter((a) => !old.includes(a));
  if (fresh.length > 0) {
    console.log(`\nFound ${joinNames(fresh.map((a) => a.name))}. Connecting adds Elefante to ${fresh.length === 1 ? "this file" : "these files"}:`);
    for (const agent of fresh) {
      const isThere = await agent.read().catch(() => null); // connecting it says why
      console.log(`  ${agent.name.padEnd(12)} ${displayPath(agent.settingsFile())}${isThere ? " (replaces the entry that is there)" : ""}`);
    }
    console.log(`They will start it from ${displayPath(LAUNCHER)}. Copies of the files as they are now go to ${displayPath(BACKUPS_DIR)}.\n`);
    if (!options.yes) fresh = await choose(fresh, "Connect");
  }
  if (old.length + fresh.length === 0) {
    console.log(`\nNothing was connected. Later, run \`${commandName()} connect\`.`);
    return { connected: [], ok: true };
  }
  return connectAll(agents.filter((a) => old.includes(a) || fresh.includes(a)), options);
}

export async function disconnectAgents(chosen: Agent[], options: { yes?: boolean }): Promise<boolean> {
  requireAnswers(options);
  let ok = true;
  const agents: Agent[] = [];
  for (const agent of chosen.length > 0 ? chosen : AGENTS.filter(isInstalled)) {
    if (!isInstalled(agent)) throw new Error(`${agent.name} was not found on this computer.`);
    try {
      if (chosen.length > 0 || (await hasElefante(agent))) agents.push(agent);
    } catch (err) {
      failed(`${agent.name}: ${reason(err)}`);
      ok = false;
    }
  }
  if (agents.length === 0) {
    if (ok) console.log("No agent is connected.");
    return ok;
  }
  const accepted = options.yes ? agents : await choose(agents, "Disconnect");
  for (const agent of accepted) {
    try {
      done((await disconnect(agent)) ? `${agent.name} disconnected` : `${agent.name} was not connected`);
    } catch (err) {
      failed(`${agent.name}: ${reason(err)}`);
      ok = false;
    }
  }
  if (accepted.length === 0) console.log("Nothing was changed.");
  else console.log(`\nYour memories are still in ${displayPath(VAULT_DIR)}. Sessions that are open keep Elefante until you close them.`);
  return ok;
}

export async function printConnection(): Promise<void> {
  if (process.platform !== "win32") await installCopy();
  printManualSettings();
}

function requireAnswers(options: { yes?: boolean }): void {
  if (!options.yes && !isInteractive()) throw new Error("There is nobody to answer questions here. Add --yes to go ahead without them.");
}

async function isConnected(agent: Agent): Promise<boolean> {
  try {
    const current = await agent.read();
    return current !== null && isWanted(current);
  } catch {
    return false; // connecting it says why
  }
}

async function choose(agents: Agent[], verb: string): Promise<Agent[]> {
  if (agents.length === 1) return (await confirm(`${verb} ${agents[0].name}?`, true)) ? agents : [];
  for (;;) {
    const answer = await ask(`${verb} ${joinNames(agents.map((a) => a.name))}? [Y/n/choose] `);
    if (["", "y", "yes"].includes(answer)) return agents;
    if (["n", "no"].includes(answer)) return [];
    if (["c", "choose"].includes(answer)) break;
  }
  const chosen: Agent[] = [];
  for (const agent of agents) if (await confirm(`  ${agent.name}?`, true)) chosen.push(agent);
  return chosen;
}

async function installCopy(): Promise<void> {
  const version = await installLocalCopy();
  if (version === "source") return done("Your agents use this copy of the source code");
  done(`Elefante ${version} is installed for your agents`);
  if (version !== runningVersion()) {
    console.log(`  This is version ${runningVersion()}, which is older. For the newest one, run \`npx elefante-mcp@latest setup\`.`);
  }
}

async function connectAll(agents: Agent[], options: SetupOptions): Promise<{ connected: Agent[]; ok: boolean }> {
  await installCopy();
  const connected: Agent[] = [];
  for (const agent of agents) {
    let isNew: boolean;
    try {
      const problem = await agent.problem?.();
      if (problem) throw new Error(problem);
      isNew = await connect(agent);
    } catch (err) {
      failed(`${agent.name} was not connected: ${reason(err)}`);
      continue;
    }
    try {
      await checkConnection((await agent.read())!);
      done(`${agent.name} ${isNew ? "connected" : "works"}`);
      connected.push(agent);
    } catch (err) {
      failed(`${agent.name} is connected, but can't use Elefante: ${reason(err)}`);
    }
  }
  if (connected.length === 0) return { connected, ok: false };

  let ok = connected.length === agents.length;
  try {
    const connections = await Promise.all(connected.map(async (agent) => (await agent.read())!));
    await checkSharing(connections, async (env) => {
      const { command, args } = wantedConnection();
      await exec(command, [args[0], "init"], { env: { ...process.env, ...env } });
    });
    done(connected.length > 1 ? `Checked: a test memory saved for one is found by ${connected.length === 2 ? "both" : `all ${connected.length}`}` : "Checked: a test memory was saved and found");
  } catch (err) {
    failed(`The test memory was not saved and found: ${reason(err)}`);
    ok = false;
  }

  if (connected.some((a) => a.id === "claude")) {
    try {
      await offerToAllowTools(options);
    } catch (err) {
      if (err instanceof StoppedError) throw err;
      failed(`Claude Code will still ask before it uses Elefante: ${reason(err)}`);
      ok = false;
    }
  }
  return { connected, ok };
}

async function offerToAllowTools(options: SetupOptions): Promise<void> {
  if (options.allowTools === false) return;
  if (options.yes && !options.allowTools) {
    let isAllowed = false;
    try {
      isAllowed = areToolsAllowed();
    } catch {
      // only a hint depends on it
    }
    if (!isAllowed) console.log("  Claude Code can ask before it uses a tool. To allow all but deleting, add --allow-tools.");
    return;
  }
  if (areToolsAllowed()) return;
  if (!options.allowTools) {
    console.log(`\nClaude Code asks before it uses a new tool. Elefante can add these to the allowed ones in ${displayPath(claudeSettings())}:`);
    for (const tool of ALLOWED_TOOLS) console.log(`  ${tool}`);
    console.log("It would still ask before it deletes a memory.\n");
    if (!(await confirm("Allow them?", true))) return;
  }
  allowTools();
  done(`Claude Code can save and find memories without asking. ${displayPath(claudeSettings())} now allows it`);
}

/** Returns false when memories that people asked for could not be copied. */
async function offerImport(options: SetupOptions): Promise<boolean> {
  if (options.import === false || (options.yes && !options.import)) return true;
  const why = `To see why, run \`${commandName()} import --from claude --dry-run\`.`;
  try {
    const found = await importClaudeMemories({ dryRun: true, quiet: true });
    if (found.imported === 0) {
      const left = found.flagged + found.errors;
      if (options.import) console.log(left > 0 ? `- No memories were copied from Claude Code, and ${left} left out. ${why}` : "- Claude Code has no memories that are not in your vault yet");
      return !options.import || reportUnreadable(found.errors);
    }
    if (!options.import) {
      const count = found.imported;
      console.log(`\nClaude Code keeps memories of its own. ${count} of them can be copied to your vault, for all your agents. The originals stay.`);
      if (!(await confirm(`Copy ${count === 1 ? "it" : "them"}?`, false))) {
        console.log(`To look at them first, run \`${commandName()} import --from claude --dry-run\`.`);
        return true;
      }
    }
    const result = await importClaudeMemories({ quiet: true });
    await flushBatch();
    done(`${result.imported} ${result.imported === 1 ? "memory" : "memories"} copied from Claude Code`);
    const left = result.flagged + result.errors;
    if (left > 0) console.log(`  ${left} left out. ${why}`);
    return reportUnreadable(result.errors);
  } catch (err) {
    if (err instanceof StoppedError) throw err;
    failed(`The memories of Claude Code were not all copied: ${reason(err)}`);
    return false;
  }
}

function reportUnreadable(count: number): boolean {
  if (count > 0) failed(`${count} of the memories left out ${count === 1 ? "has an error" : "have errors"}`);
  return count === 0;
}

function printNextSteps(connected: Agent[]): void {
  const [first, second = first] = connected;
  console.log(`\nStart a new session, then try it:`);
  console.log(`  Tell ${first.name}: "Remember that I prefer short emails."`);
  console.log(`  Then ask ${second.name}${second === first ? " in another session" : ""}: "How do I like my emails?"`);
  console.log(`\nTo see your memories, run \`${commandName()} serve\`. If something doesn't work, run \`${commandName()} doctor\`.`);
}

function printManualSettings(): void {
  console.log(`\nTo connect any other agent, add this to its MCP settings:\n\n${manualSettings()}\n`);
  console.log("The names around it can differ: VS Code, for example, has `servers` in place of `mcpServers`.");
}
