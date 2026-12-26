import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { AGENTS, isInstalled, isWanted, vaultOf, type Agent } from "./agents.js";
import { VAULT_DIR } from "./auth.js";
import { checkConnection } from "./check.js";
import { countMemories, listSkippedFiles } from "./indexer.js";
import { installedVersion, runningVersion } from "./local-copy.js";
import { commandName, displayPath } from "./terminal.js";
import { explainGitError, findRemote, getConfig, getGitStatus, getStatus, git, hideCredentials, isInitialized } from "./vault.js";

interface Finding {
  /** Something that is wrong has a way to fix it. Something that is only good to know has not. */
  sign: "✓" | "-" | "✗";
  text: string;
  fix?: string;
}

const good = (text: string): Finding => ({ sign: "✓", text });
const note = (text: string): Finding => ({ sign: "-", text });
const bad = (text: string, fix: string): Finding => ({ sign: "✗", text, fix });
const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Checks everything that `setup` sets up, and changes nothing. Returns false when something is wrong. */
export async function doctor(): Promise<boolean> {
  const hasVault = isInitialized();
  const agents = AGENTS.filter(isInstalled);
  const findings = (
    await Promise.all([
      hasVault ? checkVault() : [bad(`There is no vault in ${displayPath(VAULT_DIR)}`, `Run \`${commandName()} setup\`.`)],
      hasVault ? checkSync() : [],
      ...agents.map((agent) => checkAgent(agent, hasVault)),
      checkVersion(),
    ])
  ).flat();
  if (agents.length === 0) findings.push(note(`No agent was found that Elefante can connect by itself. For others, see \`${commandName()} connect --print\`.`));

  for (const { sign, text, fix } of findings) console.log(`${sign} ${text}${fix ? `\n  ${fix}` : ""}`);
  const problems = findings.filter((f) => f.sign === "✗").length;
  console.log(problems === 0 ? "\nNo problems found." : `\n${problems} ${problems === 1 ? "problem" : "problems"} found.`);
  return problems === 0;
}

function checkVault(): Finding[] {
  try {
    for (const folder of ["", "memories/user", "memories/feedback", "memories/project", "memories/reference"]) {
      accessSync(join(VAULT_DIR, folder), constants.R_OK | constants.W_OK);
    }
    getConfig();
    const count = countMemories();
    const findings = [good(`Vault in ${displayPath(VAULT_DIR)}, with ${count} ${count === 1 ? "memory" : "memories"}`)];
    const skipped = listSkippedFiles().length;
    if (skipped > 0) findings.push(note(`${skipped} ${skipped === 1 ? "file is" : "files are"} not used as memories. \`${commandName()} status\` says which, and why.`));
    return findings;
  } catch (err) {
    return [bad(`The vault can't be used: ${reason(err)}`, `Correct this, or run \`${commandName()} init\` to add what is missing.`)];
  }
}

async function checkSync(): Promise<Finding[]> {
  try {
    const status = await getStatus();
    if (status.problem) return [bad(`Sync: ${status.problem}`, `Run \`${commandName()} sync\` to repair it or see what to do.`)];
    const remote = status.sync === "git" ? await findRemote((await getGitStatus()).branch ?? "") : null;
    if (!remote) return [note(`The vault stays on this computer. To sync it, run \`${commandName()} init <repo-url>\` with a private Git repository.`)];
    const url = hideCredentials((await git(["remote", "get-url", remote])).trim());
    try {
      await git(["ls-remote", "-q", remote, "HEAD"], 15_000);
      return [good(`Syncs with ${url}`)];
    } catch (err) {
      return [bad(`Can't reach ${url}: ${explainGitError(err)}`, "Your agents can still save. It syncs when the repository answers again.")];
    }
  } catch (err) {
    return [bad(`Sync can't be checked: ${reason(err)}`, `Run \`${commandName()} sync\`.`)];
  }
}

async function checkAgent(agent: Agent, hasVault: boolean): Promise<Finding[]> {
  const fix = `Run \`${commandName()} connect ${agent.id}\`.`;
  try {
    const connection = await agent.read();
    if (!connection) return [note(`${agent.name} is not connected. ${fix}`)];
    if (vaultOf(connection) !== VAULT_DIR) {
      return [bad(`${agent.name} uses another vault: ${displayPath(vaultOf(connection))}`, `To change that, run \`${commandName()} disconnect ${agent.id}\`, then \`${commandName()} connect ${agent.id}\`.`)];
    }
    if (connection.isOff) return [bad(`Elefante is switched off in ${agent.name}`, `Switch it on there, or run \`${commandName()} connect ${agent.id}\`.`)];
    const start = Date.now();
    if (hasVault) await checkConnection(connection);
    const seconds = ((Date.now() - start) / 1000).toFixed(1);
    const findings = [good(`${agent.name} is connected${hasVault ? `. Elefante answers it in ${seconds} seconds` : ""}`)];
    if (!isWanted(connection)) {
      findings.push(note(`${agent.name} doesn't start Elefante the way \`setup\` does, but with \`${[connection.command, ...connection.args].join(" ")}\`. ${fix}`));
    }
    return findings;
  } catch (err) {
    return [bad(`${agent.name} can't use Elefante: ${reason(err)}`, fix)];
  }
}

function checkVersion(): Finding[] {
  const version = installedVersion();
  if (!version || version === "source" || version === runningVersion()) return [];
  return [note(`Your agents use version ${version}, and this is ${runningVersion()}. To give them the newest, run \`npx elefante-mcp@latest setup\`.`)];
}
