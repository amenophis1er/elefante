import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installAgents, installPackage } from "../helpers/agents.js";
import { createSandbox, finished } from "../helpers/cli.js";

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

beforeEach(() => {
  box = createSandbox();
});

afterEach(() => box.cleanup());

describe("elefante setup", () => {
  it("creates a vault, connects every agent and checks that they share it", async () => {
    installAgents(box, "claude", "codex", "pi");
    const result = await box.run("setup", "--yes");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("Vault created");
    expect(result.stdout).toContain("found by all 3");
    expect(result.stdout).toContain('Tell Claude Code: "Remember');
    expect(result.stdout).toContain("ask Codex");

    const { claude, codex, pi } = connected();
    for (const entry of [claude, codex, pi]) {
      expect(entry).toMatchObject({ command: join(box.root, "bin", "node"), args: [launcher(), "mcp"], env: { ELEFANTE_VAULT_DIR: box.vault } });
    }
    expect(pi.exposure).toBe("direct");
    expect(claude.alwaysLoad).toBe(true);
    // The test memory leaves no trace, and nothing was allowed or copied without asking
    expect((await box.run("log")).stdout).toContain("No changes recorded");
    expect(existsSync(settings())).toBe(false);
  });

  it("needs answers, or --yes", async () => {
    installAgents(box, "claude");
    expect(await box.run("setup")).toMatchObject({ code: 1, stderr: expect.stringContaining("--yes") });
    expect(existsSync(box.vault)).toBe(false);
    expect(connected().claude).toBeUndefined();
  });

  it("changes nothing the second time", async () => {
    installAgents(box, "claude", "codex", "pi");
    await box.run("setup", "--yes", "--allow-tools");
    const files = [home(".claude.json"), home(".codex", "config.toml"), home(".pi", "agent", "mcp.json"), settings()];
    const before = files.map((file) => [readFileSync(file, "utf-8"), statSync(file).mtimeMs]);
    const result = await box.run("setup", "--yes", "--allow-tools");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).not.toContain("Connecting adds");
    expect(files.map((file) => [readFileSync(file, "utf-8"), statSync(file).mtimeMs])).toEqual(before);
  });

  it("connects the others when one agent fails", async () => {
    installAgents(box, "claude", "codex", "pi");
    box.env.FAILING = "codex";
    const result = await box.run("setup", "--yes");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Codex is not connected");
    expect(result.stderr).toContain("codex is broken");
    expect(result.stdout).toContain("found by both");
    expect(connected().claude).toBeDefined();
    expect(connected().pi).toBeDefined();
  });

  it("says when Pi is too old for MCP", async () => {
    installAgents(box, "pi");
    box.env.OLD_PI = "1";
    expect(await box.run("setup", "--yes")).toMatchObject({ code: 1, stderr: expect.stringContaining("pi update") });
    expect(connected().pi).toBeUndefined();
  });

  it("shows the settings to paste when it knows none of the agents", async () => {
    installAgents(box);
    const result = await box.run("setup", "--yes");
    expect(result.code).toBe(0);
    const pasted = JSON.parse(/^\{[\s\S]+?^\}/m.exec(result.stdout)![0]).mcpServers.elefante;
    expect(pasted).toMatchObject({ args: [launcher(), "mcp"], env: { ELEFANTE_VAULT_DIR: box.vault } });
    expect(existsSync(launcher())).toBe(true);
  });

  it("copies Claude's memories only with --import", async () => {
    installAgents(box, "claude");
    const folder = home(".claude", "projects", "-nowhere", "memory");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.md"), "---\nname: Short emails\nmetadata:\n  type: user\n---\nKeep them short.\n");
    writeFileSync(join(folder, "b.md"), "---\nname: Untyped\n---\nSomething.\n");
    await box.run("setup", "--yes");
    expect((await box.run("list")).stdout).toContain("No memories");
    const result = await box.run("setup", "--yes", "--import");
    expect(result.stdout).toContain("1 memory copied from Claude Code");
    expect(result.stdout).toContain("1 left out");
    expect((await box.run("list")).stdout).toContain("Short emails");
  });
});

describe("the copy that agents start", () => {
  const setup = async (cli: string, ...args: string[]) => {
    const child = box.startNode(cli, "setup", "--yes", ...args);
    child.stdin.end();
    return finished(child);
  };
  const started = async () => {
    const child = box.startNode(launcher(), "--version");
    return (await finished(child)).stdout.trim();
  };
  const npmRuns = () => readFileSync(join(box.root, "npm.log"), "utf-8").trim().split("\n");
  const versions = () => readdirSync(home(".elefante", "app", "versions")).sort();

  it("is installed once, and updated without touching the agents' settings", async () => {
    installAgents(box, "claude", "codex");
    const [first, second, third] = ["7.0.0", "7.1.0", "7.2.0"].map((version) => installPackage(box, version));
    expect(await setup(first)).toMatchObject({ code: 0, stderr: "" });
    expect(await started()).toBe("7.0.0");
    const before = readFileSync(home(".claude.json"), "utf-8");
    await setup(first);
    expect(npmRuns()).toHaveLength(1);
    expect(npmRuns()[0]).toMatch(/--ignore-scripts.* elefante-mcp@7\.0\.0$/);

    rmSync(join(box.root, "npx-7.0.0"), { recursive: true }); // npx cleans up after itself
    expect(await setup(second)).toMatchObject({ code: 0, stderr: "" });
    expect(await started()).toBe("7.1.0");
    expect(readFileSync(home(".claude.json"), "utf-8")).toBe(before);
    expect(versions()).toEqual(["7.0.0", "7.1.0"]); // open sessions still use the old one

    await setup(third);
    expect(versions()).toEqual(["7.1.0", "7.2.0"]);
    // An old version that npx still had
    const result = await setup(second);
    expect(result.stdout).toContain("elefante-mcp@latest");
    expect(await started()).toBe("7.2.0");
  });

  it("stays as it was when an update fails", async () => {
    installAgents(box, "claude");
    await setup(installPackage(box, "7.0.0"));
    const next = installPackage(box, "7.1.0");
    box.env.FAILING = "npm";
    expect(await setup(next)).toMatchObject({ code: 1, stderr: expect.stringContaining("npm error network") });
    expect(await started()).toBe("7.0.0");
    expect(versions()).toEqual(["7.0.0"]);
  });
});
