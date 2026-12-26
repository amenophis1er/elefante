import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createSandbox } from "../helpers/cli.js";

it.each(["README.md", "PROTOCOL.md"])("%s only installs our own npm package", (file) => {
  const text = readFileSync(file, "utf-8");
  const named = [...text.matchAll(/(?:npm (?:install|i)(?: -g)?|npx(?: -y)?) +([\w@/-]+)/g)].map((m) => m[1]);
  const inJson = [...text.matchAll(/"-y", *"([^"]+)"/g)].map((m) => m[1]);
  expect(named.length + inJson.length).toBeGreaterThan(1);
  for (const name of [...named, ...inJson]) expect(name).toMatch(/^elefante-mcp(@latest)?$/);
});

it("PROTOCOL.md and README.md list the commands that exist", async () => {
  const [real, planned] = readFileSync("PROTOCOL.md", "utf-8").split("## 10. CLI Interface")[1].split("\n---\n")[0].split("**Planned.**");
  const box = createSandbox();
  try {
    const help = (await box.run("--help")).stdout.split("Commands:")[1];
    const existing = [...help.matchAll(/^ {2}([a-z]+)/gm)].map((m) => m[1]).filter((name) => name !== "help");
    const listed = (text: string) => [...text.matchAll(/^elefante ([a-z]+)/gm)].map((m) => m[1]);
    expect(listed(real).sort()).toEqual(existing.sort());
    expect(listed(planned).length).toBeGreaterThan(0);
    const readme = readFileSync("README.md", "utf-8");
    expect(listed(readme.split("## All commands")[1]).sort()).toEqual(existing.sort());
    for (const [, name] of readme.matchAll(/npx(?: -y)? elefante-mcp(?:@latest)? ([a-z]+)/g)) expect(existing).toContain(name);
  } finally {
    await box.cleanup();
  }
});
