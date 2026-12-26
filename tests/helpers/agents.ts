import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { inject } from "vitest";
import type { createSandbox } from "./cli.js";

type Box = ReturnType<typeof createSandbox>;

/** Stand-ins for the agents' own commands. They keep their settings where the real ones do. */
const PROGRAMS: Record<string, string> = {
  claude: `
    const file = join(process.env.HOME, ".claude.json");
    const all = load(file);
    const [, action, ...rest] = args;
    all.mcpServers ??= {};
    if (action === "add-json") {
      const [name, json] = rest.slice(2);
      if (all.mcpServers[name]) fail("MCP server " + name + " already exists");
      all.mcpServers[name] = JSON.parse(json);
    } else if (action === "remove") {
      const name = rest[2];
      if (!all.mcpServers[name]) fail("No such server");
      delete all.mcpServers[name];
    } else fail("unknown");
    save(file, all);`,
  // The real one uses TOML, which only itself has to read
  codex: `
    const file = join(process.env.HOME, ".codex", "config.toml");
    const all = load(file);
    const [, action, name, ...rest] = args;
    all.servers ??= {};
    if (action === "list") {
      console.log(JSON.stringify(Object.entries(all.servers).map(([name, transport]) => ({ name, transport }))));
      process.exit();
    } else if (action === "add") all.servers[name] = { type: "stdio", ...parse(rest) };
    else if (action === "remove") delete all.servers[name];
    else fail("unknown");
    save(file, all);`,
  pi: `
    const file = join(process.env.HOME, ".pi", "agent", "mcp.json");
    if (args.includes("--help")) { console.log(process.env.OLD_PI ? "Usage: pi [options]" : "  pi mcp add <server>"); process.exit(); }
    const all = load(file);
    const [, action, name, ...rest] = args;
    all.mcpServers ??= {};
    if (action === "add") all.mcpServers[name] = parse(rest);
    else if (action === "remove") delete all.mcpServers[name];
    else fail("unknown");
    save(file, all);`,
};

const COMMON = `
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
  const { dirname, join } = require("node:path");
  const args = process.argv.slice(2);
  const load = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : {});
  const save = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value)); };
  const fail = (text) => { console.error(text); process.exit(1); };
  const parse = (rest) => {
    const end = rest.indexOf("--");
    const [command, ...args] = rest.slice(end + 1);
    const result = { command, args };
    for (let i = 0; i < end; i += 2) {
      if (rest[i] === "--env") {
        const [, key, value] = /^([^=]+)=(.*)$/.exec(rest[i + 1]);
        (result.env ??= {})[key] = value;
      } else result[rest[i].slice(2)] = rest[i + 1];
    }
    return result;
  };
  if (process.env.FAILING === "NAME") fail("NAME is broken");
`;

/** Only these agents are on the PATH, whatever this computer has. */
export function installAgents(box: Box, ...names: string[]): void {
  const bin = join(box.root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const tool of ["git", "find", "sh"]) {
    if (!existsSync(join(bin, tool))) symlinkSync(execFileSync("which", [tool], { encoding: "utf-8" }).trim(), join(bin, tool));
  }
  if (!existsSync(join(bin, "node"))) symlinkSync(process.execPath, join(bin, "node"));
  for (const name of names) writeProgram(join(bin, name), COMMON.replaceAll("NAME", name) + PROGRAMS[name]);
  box.env.PATH = bin;
}

function writeProgram(path: string, code: string): void {
  writeFileSync(path, `#!${process.execPath}\n${code}`);
  chmodSync(path, 0o755);
}

/**
 * Puts the program where npx puts it, and a stand-in for npm on the PATH that installs the same
 * files. Returns the path of the program.
 */
export function installPackage(box: Box, version: string): string {
  const source = dirname(dirname(inject("cliPath")));
  const folder = join(box.root, `npx-${version}`, "node_modules");
  const dependencies = join(process.cwd(), "node_modules");
  mkdirSync(folder, { recursive: true });
  for (const name of readdirSync(dependencies)) if (!name.startsWith(".")) symlinkSync(join(dependencies, name), join(folder, name));
  cpSync(source, join(folder, "elefante-mcp"), { recursive: true });
  const manifest = join(folder, "elefante-mcp", "package.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf-8")), version }));
  writeProgram(
    join(box.root, "bin", "npm"),
    `
    const { appendFileSync, cpSync } = require("node:fs");
    const { join } = require("node:path");
    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(join(box.root, "npm.log"))}, args.join(" ") + "\\n");
    if (process.env.FAILING === "npm") { console.error("npm error network"); process.exit(1); }
    const version = args.at(-1).split("@")[1];
    cpSync(join(${JSON.stringify(box.root)}, "npx-" + version, "node_modules"), join(args[args.indexOf("--prefix") + 1], "node_modules"), { recursive: true, verbatimSymlinks: true });`
  );
  return join(folder, "elefante-mcp", "dist", "cli.js");
}
