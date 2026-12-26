import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installAgents, installPackage, pretendTerminal } from "../helpers/agents.js";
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
    expect(result.stderr).toContain("Codex was not connected");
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
    await box.run("setup", "--yes");
    expect((await box.run("list")).stdout).toContain("No memories");
    writeFileSync(join(folder, "b.md"), "---\nname: Untyped\n---\nSomething.\n");
    const result = await box.run("setup", "--yes", "--import");
    expect(result.stdout).toContain("1 memory copied from Claude Code");
    expect(result.stdout).toContain("1 left out");
    expect((await box.run("list")).stdout).toContain("Short emails");
    // Nothing left to copy, but not everything is there
    expect(await box.run("setup", "--yes", "--import")).toMatchObject({ code: 0, stdout: expect.stringContaining("and 1 left out") });
    writeFileSync(join(folder, "c.md"), "---\nname: [\n---\nBroken.\n");
    expect(await box.run("setup", "--yes", "--import")).toMatchObject({ code: 1, stdout: expect.stringContaining("and 2 left out"), stderr: expect.stringContaining("1 of the memories left out has an error") });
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
  const versions = () => readdirSync(home(".elefante", "app", "versions")).sort();

  it("is installed once, and updated without touching the agents' settings", async () => {
    installAgents(box, "claude", "codex");
    const [first, second] = ["7.0.0", "7.1.0"].map((version) => installPackage(box, version));
    expect(await setup(first)).toMatchObject({ code: 0, stderr: "" });
    expect(await started()).toBe("7.0.0");
    const before = readFileSync(home(".claude.json"), "utf-8");
    const installed = statSync(home(".elefante", "app", "versions", "7.0.0")).mtimeMs;
    await setup(first);
    expect(statSync(home(".elefante", "app", "versions", "7.0.0")).mtimeMs).toBe(installed);

    rmSync(join(box.root, "npx-7.0.0"), { recursive: true }); // npx cleans up after itself
    expect(await setup(second)).toMatchObject({ code: 0, stderr: "" });
    expect(await started()).toBe("7.1.0");
    expect(readFileSync(home(".claude.json"), "utf-8")).toBe(before);
    expect(versions()).toEqual(["7.0.0", "7.1.0"]); // open sessions still use the old one
  });

  it("is kept with the one before, and never replaced by an older one", async () => {
    installAgents(box, "claude");
    const [first, second, third] = ["7.0.0", "7.1.0", "7.2.0"].map((version) => installPackage(box, version));
    // Installs too, without connecting agents
    for (const cli of [first, second, third]) expect(await finished(box.startNode(cli, "connect", "--print"))).toMatchObject({ code: 0 });
    expect(versions()).toEqual(["7.1.0", "7.2.0"]);
    // An old version that npx still had
    const result = await setup(second);
    expect(result.stdout).toContain("elefante-mcp@latest");
    expect(await started()).toBe("7.2.0");
  });

  it("needs nothing from where it was copied", async () => {
    installAgents(box, "claude");
    const cli = installPackage(box, "7.0.0");
    // Something in a second version, needed by only one package
    const modules = join(box.root, "npx-7.0.0", "node_modules");
    const add = (path: string, manifest: object, code: string) => {
      mkdirSync(join(modules, path), { recursive: true });
      writeFileSync(join(modules, path, "package.json"), JSON.stringify({ main: "index.js", ...manifest }));
      writeFileSync(join(modules, path, "index.js"), code);
    };
    add("shared", { version: "2.0.0" }, "module.exports = 'shared 2'");
    add("other", { version: "2.0.0" }, "module.exports = 'other 2'");
    // Inside `user`, `other` has to get the `shared` that is there too. It also needs `user` again
    add("user", { version: "1.0.0", dependencies: { other: "1", shared: "1" } }, "exports.all = [require('other'), require('shared')]");
    add("user/node_modules/other", { version: "1.0.0", dependencies: { shared: "1", user: "1" } }, "module.exports = 'other 1 with ' + require('shared')");
    add("user/node_modules/shared", { version: "1.0.0" }, "module.exports = 'shared 1'");
    const manifest = join(modules, "elefante-mcp", "package.json");
    const content = JSON.parse(readFileSync(manifest, "utf-8"));
    writeFileSync(manifest, JSON.stringify({ ...content, dependencies: { ...content.dependencies, other: "2", shared: "2", user: "1" } }));

    expect(await setup(cli)).toMatchObject({ code: 0, stderr: "" });
    rmSync(join(box.root, "npx-7.0.0"), { recursive: true });
    const copy = home(".elefante", "app", "versions", "7.0.0", "node_modules");
    const child = box.startNode("-p", `[require(${JSON.stringify(join(copy, "shared"))}), ...require(${JSON.stringify(join(copy, "user"))}).all].join()`);
    expect((await finished(child)).stdout.trim()).toBe("shared 2,other 1 with shared 1,shared 1");
    const doctor = await finished(box.startNode(launcher(), "doctor"));
    expect(doctor).toMatchObject({ code: 0, stdout: expect.stringContaining("Claude Code is connected") });
    // Only what it needs, not what else is there
    expect(existsSync(join(copy, "commander"))).toBe(true);
    expect(existsSync(join(copy, "vitest"))).toBe(false);
  });

  it("stays as it was when an update fails", async () => {
    installAgents(box, "claude");
    await setup(installPackage(box, "7.0.0"));
    const next = installPackage(box, "7.1.0");
    const manifest = join(box.root, "npx-7.1.0", "node_modules", "elefante-mcp", "package.json");
    const content = JSON.parse(readFileSync(manifest, "utf-8"));
    writeFileSync(manifest, JSON.stringify({ ...content, dependencies: { ...content.dependencies, "not-there": "1" } }));
    expect(await setup(next)).toMatchObject({ code: 1, stderr: expect.stringContaining("not-there is missing") });
    expect(await started()).toBe("7.0.0");
    expect(versions()).toEqual(["7.0.0"]);
  });

  it("can be installed by several setups at once, for different vaults", async () => {
    installAgents(box);
    const cli = installPackage(box, "7.0.0");
    const results = await Promise.all(["one", "two", "three"].map((name) => {
      box.env.ELEFANTE_VAULT_DIR = join(box.root, name); // each program gets its own copy of these
      return setup(cli);
    }));
    for (const result of results) expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(await started()).toBe("7.0.0");
    expect(versions()).toEqual(["7.0.0"]);
  });
});

describe("the questions", () => {
  const answer = async (text: string, ...args: string[]) => {
    const child = box.start(...args);
    child.stdin.end(text);
    return finished(child);
  };

  beforeEach(() => {
    installAgents(box, "claude", "codex", "pi");
    pretendTerminal(box);
    const folder = home(".claude", "projects", "-nowhere", "memory");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.md"), "---\nname: Tea\nmetadata:\n  type: user\n---\nLikes tea.\n");
  });

  it("let people choose, also when they type ahead", async () => {
    // Connect? choose: Claude yes, Codex no, Pi yes. Allow? yes. Copy? yes
    expect(await answer("choose\ny\nn\ny\ny\ny\n", "setup")).toMatchObject({ code: 0, stderr: "" });
    const { claude, codex, pi } = connected();
    expect([claude, codex, pi].map(Boolean)).toEqual([true, false, true]);
    expect(json(".claude", "settings.json").permissions.allow).toHaveLength(6);
    expect((await box.run("list")).stdout).toContain("Tea");
  });

  it("change nothing after a no", async () => {
    expect(await answer("n\n", "setup")).toMatchObject({ code: 0, stdout: expect.stringContaining("Nothing was connected") });
    expect(Object.values(connected()).filter(Boolean)).toEqual([]);
    // Neither allowed nor copied
    expect(await answer("y\nn\nn\n", "setup")).toMatchObject({ code: 0 });
    expect(existsSync(settings())).toBe(false);
    expect((await box.run("list")).stdout).toContain("No memories");
    expect(await answer("n\n", "disconnect")).toMatchObject({ code: 0, stdout: expect.stringContaining("Nothing was changed") });
    expect(Object.values(connected()).filter(Boolean)).toHaveLength(3);
  });

  it("don't take an Enter from before for a yes", async () => {
    expect(await answer("y\n\n\n\n", "setup")).toMatchObject({ code: 1, stderr: expect.stringContaining("Stopped") });
    expect(existsSync(settings())).toBe(false);
  });

  it("take Enter for a yes, and stop at Ctrl+C", async () => {
    const child = box.start("setup");
    let shown = "";
    const until = (text: string) => vi.waitFor(() => expect(shown).toContain(text), { timeout: 10_000 });
    child.stdout.on("data", (data) => (shown += data));
    await until("[Y/n/choose]");
    child.stdin.write("\n");
    await until("Allow them?");
    child.stdin.write("\x03");
    expect(await finished(child)).toMatchObject({ code: 1, stderr: expect.stringMatching(/^Error: Stopped/) });
    expect(Object.values(connected()).filter(Boolean)).toHaveLength(3);
    expect(existsSync(settings())).toBe(false);
  });

  it.each([["the first", "", 0], ["allowing the tools", "y\n", 3], ["copying memories", "y\nn\n", 3]])("stop when people stop at %s", async (_, text, count) => {
    const result = await answer(text, "setup"); // the end of the input, as with Ctrl+D
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^Error: Stopped[^\n]*\n$/);
    expect(result.stdout).not.toContain("try it");
    expect(Object.values(connected()).filter(Boolean)).toHaveLength(count);
  });
});
