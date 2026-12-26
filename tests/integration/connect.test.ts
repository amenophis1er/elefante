import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installAgents } from "../helpers/agents.js";
import { createSandbox } from "../helpers/cli.js";

let box: ReturnType<typeof createSandbox>;

const home = (...path: string[]) => join(box.home, ...path);
const json = (...path: string[]) => JSON.parse(readFileSync(home(...path), "utf-8"));
const launcher = () => home(".elefante", "app", "elefante.mjs");
const settings = () => home(".claude", "settings.json");
const connected = () => ({
  claude: existsSync(home(".claude.json")) ? json(".claude.json").mcpServers.elefante : undefined,
  codex: existsSync(home(".codex", "config.toml")) ? json(".codex", "config.toml").servers.elefante : undefined,
  pi: existsSync(home(".pi", "agent", "mcp.json")) ? json(".pi", "agent", "mcp.json").mcpServers.elefante : undefined,
});

function writeSettings(value: unknown, indent: number | string = 2): string {
  mkdirSync(home(".claude"), { recursive: true });
  const text = `${JSON.stringify(value, null, indent)}\n`;
  writeFileSync(settings(), text);
  return text;
}

beforeEach(() => {
  box = createSandbox();
});

afterEach(() => box.cleanup());

describe("elefante connect and disconnect", () => {
  it("handles only the agents that are named", async () => {
    installAgents(box, "claude", "codex", "pi");
    expect(await box.run("connect", "codex", "--yes")).toMatchObject({ code: 0, stderr: "" });
    expect(Object.values(connected()).filter(Boolean)).toHaveLength(1);
    await box.run("connect", "pi", "--yes");
    expect(await box.run("disconnect", "codex", "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Codex disconnected") });
    expect(connected().codex).toBeUndefined();
    expect(connected().pi).toBeDefined();
    expect(existsSync(box.vault)).toBe(true);
  });

  it("explains names it doesn't know, and agents that aren't here", async () => {
    installAgents(box, "claude");
    expect(await box.run("connect", "cursor", "--yes")).toMatchObject({ code: 1, stderr: expect.stringContaining("--print") });
    expect(await box.run("connect", "codex", "--yes")).toMatchObject({ code: 1, stderr: expect.stringContaining("`codex` was not found") });
    expect(existsSync(box.vault)).toBe(false);
  });

  it("replaces an older entry, and keeps a private copy of the file", async () => {
    installAgents(box, "claude");
    delete box.env.ELEFANTE_VAULT_DIR;
    const old = { type: "stdio", command: "npx", args: ["-y", "elefante-mcp", "mcp"], env: { ELEFANTE_GITHUB_TOKEN: "mine" } };
    const text = JSON.stringify({ token: "secret", mcpServers: { elefante: old, other: { command: "x" } } });
    writeFileSync(home(".claude.json"), text);
    expect(await box.run("connect", "--yes")).toMatchObject({ code: 0, stderr: "", stdout: expect.stringContaining("replaces the entry") });
    expect(connected().claude).toMatchObject({ args: [launcher(), "mcp"], env: { ELEFANTE_GITHUB_TOKEN: "mine" } });
    expect(json(".claude.json")).toMatchObject({ token: "secret", mcpServers: { other: { command: "x" } } });
    const backups = home(".elefante", "backups");
    const [copy] = readdirSync(backups);
    expect(readFileSync(join(backups, copy), "utf-8")).toBe(text);
    expect(statSync(join(backups, copy)).mode & 0o077).toBe(0);
    expect(statSync(backups).mode & 0o077).toBe(0);
  });

  it("saves full paths, because agents start in other folders", async () => {
    installAgents(box, "claude");
    box.env.ELEFANTE_VAULT_DIR = "vault";
    box.env.ELEFANTE_STATE_DIR = "state";
    await box.run("setup", "--yes");
    const root = realpathSync(box.root);
    expect(connected().claude.env).toEqual({ ELEFANTE_VAULT_DIR: join(root, "vault"), ELEFANTE_STATE_DIR: join(root, "state") });
  });

  it("doesn't show the user's own variables when an agent's command fails", async () => {
    installAgents(box, "codex");
    delete box.env.ELEFANTE_VAULT_DIR;
    mkdirSync(home(".codex"));
    writeFileSync(home(".codex", "config.toml"), JSON.stringify({ servers: { elefante: { command: "npx", args: [], env: { TOKEN: "tok_secret" } } } }));
    box.env.SILENT = "codex";
    const result = await box.run("connect", "--yes");
    expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining("ended with 3") });
    expect(result.stdout + result.stderr).not.toContain("tok_secret");
  });

  it("doesn't move an agent to another vault", async () => {
    installAgents(box, "claude");
    await box.run("setup", "--yes");
    const before = readFileSync(home(".claude.json"), "utf-8");
    box.env.ELEFANTE_VAULT_DIR = join(box.root, "other");
    expect(await box.run("setup", "--yes")).toMatchObject({ code: 1, stderr: expect.stringContaining(`already uses another vault, ${box.vault}`) });
    expect(readFileSync(home(".claude.json"), "utf-8")).toBe(before);
    expect(await box.run("doctor")).toMatchObject({ code: 1, stdout: expect.stringMatching(/uses another vault[\s\S]+disconnect claude/) });
  });

  it("forgets a state folder that is no longer set", async () => {
    installAgents(box, "claude");
    await box.run("setup", "--yes");
    expect(connected().claude.env).toHaveProperty("ELEFANTE_STATE_DIR");
    delete box.env.ELEFANTE_STATE_DIR;
    expect(await box.run("setup", "--yes")).toMatchObject({ code: 0, stderr: "" });
    expect(connected().claude.env).toEqual({ ELEFANTE_VAULT_DIR: box.vault });
  });

  it("takes the default vault for the same, named or not", async () => {
    installAgents(box, "claude");
    box.env.ELEFANTE_VAULT_DIR = home(".elefante", "vault");
    await box.run("setup", "--yes");
    expect(connected().claude.env).not.toHaveProperty("ELEFANTE_VAULT_DIR");
    delete box.env.ELEFANTE_VAULT_DIR;
    expect(await box.run("doctor")).toMatchObject({ code: 0, stdout: expect.not.stringContaining("another") });
  });

  it("cleans up after an agent that was disconnected by hand", async () => {
    installAgents(box, "claude");
    await box.run("setup", "--yes", "--allow-tools");
    writeFileSync(home(".claude.json"), "{}");
    expect(await box.run("disconnect", "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Claude Code disconnected") });
    expect(json(".claude", "settings.json")).toEqual({});
  });
});

describe("allowing Claude Code to use the tools", () => {
  it("adds everything but deleting, and takes it away again", async () => {
    installAgents(box, "claude");
    const before = writeSettings({ theme: "dark", permissions: { allow: ["Bash(ls)"], deny: ["Read(.env)"] } }, 4);
    await box.run("setup", "--yes", "--allow-tools");
    const { allow, deny } = json(".claude", "settings.json").permissions;
    expect(allow).toHaveLength(7);
    expect(allow).toContain("mcp__elefante__memory_write");
    expect(allow).not.toContain("mcp__elefante__memory_delete");
    expect(deny).toEqual(["Read(.env)"]);
    await box.run("disconnect", "--yes");
    expect(readFileSync(settings(), "utf-8")).toBe(before);
  });

  it("follows a link to the settings, and keeps their permissions", async () => {
    installAgents(box, "claude");
    const real = home("dotfiles.json");
    writeFileSync(real, "{}\n");
    chmodSync(real, 0o640);
    mkdirSync(home(".claude"));
    symlinkSync(real, settings());
    await box.run("setup", "--yes", "--allow-tools");
    expect(lstatSync(settings()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf-8")).permissions.allow).toHaveLength(6);
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  it("leaves settings alone that it can't read", async () => {
    installAgents(box, "claude");
    mkdirSync(home(".claude"));
    writeFileSync(settings(), '{ "key": "secret", // comment\n}');
    expect(await box.run("setup", "--yes")).toMatchObject({ code: 0, stderr: "" }); // it had no reason to look
    const result = await box.run("setup", "--yes", "--allow-tools");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not valid JSON");
    expect(result.stderr).not.toContain("secret");
    expect(readFileSync(settings(), "utf-8")).toBe('{ "key": "secret", // comment\n}');
    expect(connected().claude).toBeDefined();
  });
});

describe("elefante doctor", () => {
  it("finds nothing wrong after setup, and changes nothing", async () => {
    installAgents(box, "claude", "codex");
    await box.run("setup", "--yes");
    const result = await box.run("doctor");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toMatch(/✓ Claude Code is connected[\s\S]+✓ Codex is connected[\s\S]+No problems found/);
    expect((await box.run("log")).stdout).toContain("No changes recorded");
  });

  it.each([["codex", ".codex/config.toml", "servers"], ["pi", ".pi/agent/mcp.json", "mcpServers"]])("notices when Elefante is switched off in %s", async (id, file, key) => {
    installAgents(box, id);
    await box.run("setup", "--yes");
    const settings = json(file);
    settings[key].elefante.enabled = false;
    writeFileSync(home(file), JSON.stringify(settings));
    expect(await box.run("doctor")).toMatchObject({ code: 1, stdout: expect.stringContaining("switched off") });
    expect(await box.run("connect", id, "--yes")).toMatchObject({ code: 0, stderr: "" });
    expect(await box.run("doctor")).toMatchObject({ code: 0 });
  });

  it("doesn't sync the vault", async () => {
    installAgents(box, "claude");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: box.root, env: box.env, encoding: "utf-8", stdio: "pipe" });
    git("init", "-q", "--bare", "remote.git");
    await box.run("init", join(box.root, "remote.git"));
    await box.run("connect", "--yes");
    writeFileSync(join(box.vault, "memories/user/mem_byhand.md"), "---\nname: By hand\n---\nText\n");
    const state = () => git("-C", box.vault, "log", "--all", "--format=%H") + git("-C", box.vault, "status", "--porcelain", "-uall");
    const before = state();
    expect(before).toContain("mem_byhand.md");
    expect(await box.run("doctor")).toMatchObject({ code: 0, stdout: expect.stringContaining("Syncs with") });
    expect(state()).toBe(before);
  });

  it("says what is wrong and how to fix it", async () => {
    installAgents(box, "claude", "codex", "pi");
    expect(await box.run("doctor")).toMatchObject({ code: 1, stdout: expect.stringMatching(/no vault[\s\S]+setup/) });
    expect(existsSync(box.vault)).toBe(false);
    await box.run("connect", "claude", "codex", "--yes");
    rmSync(launcher());
    const result = await box.run("doctor");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("✗ Claude Code can't use Elefante");
    expect(result.stdout).toContain("elefante connect claude");
    expect(result.stdout).toContain("- Pi is not connected");
    expect(result.stdout).toContain("2 problems found");
    expect(await box.run("connect", "--yes")).toMatchObject({ code: 0 });
    expect(await box.run("doctor")).toMatchObject({ code: 0 });
  });
});
