import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox } from "../helpers/cli.js";

let box: ReturnType<typeof createSandbox>;

/** Adds memories the way Claude Code stores them for a project folder. */
function claudeMemories(projectDir: string, files: Record<string, string>): void {
  const dir = join(box.home, ".claude/projects", projectDir.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "MEMORY.md"), "- [index](x.md)\n");
  for (const [name, type] of Object.entries(files)) {
    writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: About ${name}\nmetadata:\n  type: ${type}\n---\n\nText of ${name}\n`);
  }
}

function project(path: string, remote?: string): string {
  const dir = join(realpathSync(box.root), path);
  mkdirSync(dir, { recursive: true });
  if (remote) {
    execFileSync("git", ["init", "-q"], { cwd: dir, env: box.env });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir, env: box.env });
  }
  return dir;
}

beforeEach(async () => {
  box = createSandbox();
  await box.run("init");
});

afterEach(() => box.cleanup());

const importClaude = (...args: string[]) => box.run("import", "--from", "claude", ...args);

describe("elefante import --from claude", () => {
  it("previews the type and scope of each memory, and imports exactly that", async () => {
    claudeMemories(project("work/my_app.web", "git@github.com:me/app.git"), { goal: "project", style: "feedback" });
    claudeMemories(project("notes"), { plan: "project", link: "reference", coffee: "user" });
    claudeMemories("/gone/for-good", { lost: "project", odd: "idea" });

    const preview = await importClaude("--dry-run");
    expect(preview.code).toBe(0);
    for (const line of [
      /would import\s+\[project\s+\] goal → me\/app/,
      /would import\s+\[feedback\s*\] style → me\/app/,
      /would import\s+\[user\s+\] coffee → global/,
      /no project\s+\[project\s+\] plan \(no Git remote in .*notes\)/,
      /no project\s+\[reference\s*\] link /,
      /no project\s+\[project\s+\] lost \(its project folder was not found, or several fit\)/,
      /no type\s+\[\?\s+\] odd \(.*odd\.md\)/,
      /3 to import, 0 skipped, 4 left out, 0 errors/,
    ]) expect(preview.stdout).toMatch(line);
    expect((await box.run("list")).stdout).toContain("No memories found");

    expect((await importClaude()).stdout).toContain("3 imported, 0 skipped, 4 left out");
    const again = await importClaude("--global", "--type", "user");
    expect(again.stdout).toContain("4 imported, 3 skipped, 0 left out");
    expect((await importClaude("--global", "--type", "user")).stdout).toContain("0 imported, 7 skipped");
    expect((await box.run("list")).stdout).toMatch(/\[reference\] link/);
  });

  it("keeps memories with the same name from different projects, and doesn't repeat mislabeled ones", async () => {
    claudeMemories(project("one", "https://github.com/me/one.git"), { style: "feedback" });
    claudeMemories(project("two", "https://github.com/me/two.git"), { style: "feedback" });
    const other = join(box.home, ".claude/projects");
    // Same name, other text
    writeFileSync(join(other, project("two").replace(/[^a-zA-Z0-9]/g, "-"), "memory/style.md"), "---\nname: style\nmetadata:\n  type: feedback\n---\nOther text\n");
    claudeMemories(project("copy", "https://github.com/me/copy.git"), { style: "feedback" });
    expect((await importClaude()).stdout).toContain("3 imported, 0 skipped");
    expect((await importClaude()).stdout).toContain("0 imported, 3 skipped");

    claudeMemories(project("one"), { style: "feedback" });
    writeFileSync(join(other, project("one").replace(/[^a-zA-Z0-9]/g, "-"), "memory/style.md"), "---\nname: style\nmetadata:\n  type: feedback\n---\nNewer text\n");
    expect((await importClaude("--dry-run")).stdout).toMatch(/style \(already in the vault, with another text: .*style\.md\)/);

    claudeMemories(project("three", "https://github.com/me/three.git"), { goal: "project" });
    await box.run("add", "-n", "goal", "-t", "user", "-b", "Text of goal"); // as v0.1.9 imported it
    expect((await importClaude()).stdout).toContain("already in the vault as user, but Claude has it as project");
  });

  it("still imports a memory after one with the same name that could not be saved", async () => {
    const dir = project("notes", "https://github.com/me/notes.git");
    claudeMemories(dir, { a: "user", b: "user" });
    const memory = (text: string) => `---\nname: same\nmetadata:\n  type: user\n---\n${text}\n`;
    const folder = join(box.home, ".claude/projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
    writeFileSync(join(folder, "a.md"), memory("x".repeat(10_001)));
    writeFileSync(join(folder, "b.md"), memory("Short"));
    for (const [args, done] of [[["--dry-run"], "to import"], [[], "imported"]] as const) {
      expect(await importClaude(...args)).toMatchObject({
        code: 1,
        stdout: expect.stringContaining(`1 ${done}, 0 skipped, 0 left out, 1 errors`),
        stderr: expect.stringContaining("exceeds max length"),
      });
    }
  });

  it("finds a project folder whose case changed, where the disk ignores case", async () => {
    const dir = project("work/my-app", "https://github.com/me/app.git");
    claudeMemories(dir, { goal: "project" });
    renameSync(dir, join(dir, "../My-App"));
    const { stdout } = await importClaude("--dry-run");
    if (existsSync(dir)) expect(stdout).toMatch(/would import .*goal → me\/app/);
    else expect(stdout).toMatch(/no project .*goal \(its project folder was not found, or several fit\)/);
  });

  it("doesn't import a memory again after its project was moved", async () => {
    const dir = project("app", "https://github.com/me/app.git");
    claudeMemories(dir, { style: "feedback", goal: "project" });
    expect((await importClaude()).stdout).toContain("2 imported");
    renameSync(dir, `${dir}-moved`);
    expect((await importClaude("--global")).stdout).toContain("0 imported, 2 skipped, 0 left out");
  });

  it("isn't stopped by links that go round in circles, or a memory folder that isn't one", async () => {
    const dir = project("loop");
    symlinkSync(".", join(dir, "a"));
    symlinkSync(".", join(dir, "a-a"));
    claudeMemories(`${dir}${"/a".repeat(40)}/gone`, { lost: "project" });
    claudeMemories(project("fine"), { good: "user" });
    mkdirSync(join(box.home, ".claude/projects/-odd"));
    writeFileSync(join(box.home, ".claude/projects/-odd/memory"), "");
    const started = Date.now();
    expect(await importClaude()).toMatchObject({
      code: 1, stdout: expect.stringContaining("1 imported, 0 skipped, 1 left out, 1 errors"), stderr: expect.stringContaining("-odd/memory: ENOTDIR"),
    });
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it("reports files it can't read", async () => {
    claudeMemories(project("notes"), { good: "user" });
    const dir = join(box.home, ".claude/projects", project("notes").replace(/[^a-zA-Z0-9]/g, "-"), "memory");
    writeFileSync(join(dir, "bad.md"), "---\nname: [\n---\nx\n");
    expect(await importClaude()).toMatchObject({
      code: 1, stdout: expect.stringContaining("1 imported"), stderr: expect.stringMatching(/can't read .*bad\.md: /),
    });
  });
});
