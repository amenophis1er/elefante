import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandbox, finished } from "../helpers/cli.js";

let box: ReturnType<typeof createSandbox>;
let remote: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: box.vault, env: box.env, encoding: "utf-8", stdio: "pipe" });
const add = (name: string) => box.run("add", "-n", name, "-t", "user", "-b", "text");
const sent = () => execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], { cwd: remote, env: box.env, encoding: "utf-8" });

function removeIdentity(): void {
  // As on a computer where Git can't guess one from the user and host names
  writeFileSync(join(box.home, ".gitconfig"), "[user]\n\tuseConfigOnly = true\n[init]\n\tdefaultBranch = main\n");
}

beforeEach(() => {
  box = createSandbox();
  delete box.env.EMAIL;
  remote = join(box.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote], { env: box.env });
});

afterEach(() => box.cleanup());

describe("elefante init", () => {
  it("works without a Git identity, and uses one that is set later", async () => {
    removeIdentity();
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(await add("First")).toMatchObject({ code: 0, stderr: "" });
    expect(git("log", "-1", "--format=%an <%ae>").trim()).toBe("Elefante <elefante@localhost>");
    expect(sent()).toMatch(/memories\/user\/mem_/);

    git("config", "--global", "user.name", "Ada");
    await add("Second");
    expect(git("log", "-1", "--format=%an <%ae>").trim()).toBe("Ada <elefante@localhost>");
    git("config", "--global", "user.email", "ada@example.com");
    await add("Third");
    expect(git("log", "-1", "--format=%an <%ae>").trim()).toBe("Ada <ada@example.com>");
  });

  it("completes what an earlier version left unfinished", async () => {
    // v0.1.9 stopped here when there was no Git identity
    execFileSync("git", ["clone", "-q", remote, box.vault], { env: box.env, stdio: "pipe" });
    mkdirSync(join(box.vault, "memories/user"), { recursive: true });
    writeFileSync(join(box.vault, "memories/user/.gitkeep"), "");
    git("add", ".");

    expect(await box.run("init", remote)).toMatchObject({ code: 0, stdout: expect.stringContaining("The vault is ready") });
    expect(sent()).toContain(".elefante/config.yaml");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("can be run again, and adds sync to a local vault", async () => {
    expect(await box.run("init")).toMatchObject({ code: 0, stdout: expect.stringContaining("Vault created") });
    await add("Local");
    rmSync(join(box.vault, "memories/project"), { recursive: true });
    expect(await box.run("init")).toMatchObject({ code: 0, stdout: expect.stringContaining("The vault is ready") });
    expect(existsSync(join(box.vault, "memories/project"))).toBe(true);

    for (const url of [remote, remote, remote.replace(".git", ""), "remote.git"]) {
      expect(await box.run("init", url)).toMatchObject({ code: 0, stderr: "" });
    }
    expect(sent()).toMatch(/memories\/user\/mem_/);
    const other = join(box.root, "other.git");
    expect(await box.run("init", other)).toMatchObject({ code: 1, stderr: expect.stringContaining("already syncs with") });
    expect(git("remote", "get-url", "origin").trim()).toBe(remote);
  });

  it("accepts a relative folder for the vault", async () => {
    mkdirSync(join(box.root, "data"));
    box.env.ELEFANTE_VAULT_DIR = "data/vault";
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(await add("Here")).toMatchObject({ code: 0, stderr: "" });
    expect(readdirSync(join(box.root, "data"))).toEqual(["vault"]);
    expect(sent()).toMatch(/memories\/user\/mem_/);
  });

  it("compares the address with the remote that the vault really syncs with", async () => {
    await box.run("init", remote);
    const backup = join(box.root, "backup.git");
    execFileSync("git", ["init", "-q", "--bare", backup], { env: box.env });
    git("remote", "add", "backup", backup);
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(await box.run("init", backup)).toMatchObject({ code: 1, stderr: expect.stringContaining("already syncs with") });
  });

  it("tells apart two local repositories whose names differ only by .git", async () => {
    await box.run("init", remote);
    const other = remote.endsWith(".git") ? remote.slice(0, -4) : `${remote}.git`;
    expect(await box.run("init", other)).toMatchObject({ code: 0, stderr: "" }); // the same one, while the other doesn't exist
    execFileSync("git", ["init", "-q", "--bare", other], { env: box.env });
    expect(await box.run("init", other)).toMatchObject({ code: 1, stderr: expect.stringContaining("already syncs with") });
  });

  it("understands relative addresses, from the vault and from the terminal", async () => {
    await box.run("init", remote);
    git("remote", "set-url", "origin", relative(realpathSync(box.vault), realpathSync(remote)));
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(await box.run("init", relative(realpathSync(box.root), realpathSync(remote)))).toMatchObject({ code: 0, stderr: "" });
  });

  it("repairs a vault without its settings file, and one whose setup was interrupted", async () => {
    await box.run("init");
    await add("Kept");
    rmSync(join(box.vault, ".elefante"), { recursive: true });
    expect((await box.run("list")).stdout).toContain("Kept");
    expect(await box.run("init")).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(join(box.vault, ".elefante/config.yaml"))).toBe(true);

    rmSync(box.vault, { recursive: true });
    mkdirSync(join(box.vault, "memories/user"), { recursive: true });
    writeFileSync(join(box.vault, "memories/user/.gitkeep"), "");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(sent()).toContain(".elefante/config.yaml");
  });

  it.each([false, true])("leaves a local vault usable when it can't be combined with the repository (used Git: %s)", async (usedGit) => {
    await box.run("init", remote);
    rmSync(box.vault, { recursive: true });
    await box.run("init");
    const config = join(box.vault, ".elefante/config.yaml");
    const changed = readFileSync(config, "utf-8").replace(/poll_interval_s: \d+/, "poll_interval_s: 77");
    writeFileSync(config, changed);
    if (usedGit) git("init", "-q", "--initial-branch=mine");
    await add("Local");

    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringMatching(/not connected.*not the same.*config\.yaml/) });
    expect(readFileSync(config, "utf-8")).toBe(changed);
    expect(existsSync(join(box.vault, ".git"))).toBe(usedGit);
    if (usedGit) expect(git("branch", "--format=%(refname:short)").trim()).toBe("mine");
    expect(await add("Still works")).toMatchObject({ code: 0, stderr: "" });

    if (usedGit) return; // its history has the other settings, so that takes a Git repair
    rmSync(config);
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(sent().match(/user\/mem_/g)).toHaveLength(2);
  });

  it("takes over the repository's settings when a local vault still has the default ones", async () => {
    await box.run("init", remote);
    const config = join(box.vault, ".elefante/config.yaml");
    writeFileSync(config, readFileSync(config, "utf-8").replace(/poll_interval_s: \d+/, "poll_interval_s: 77"));
    await box.run("sync");
    rmSync(box.vault, { recursive: true });
    await box.run("init");
    await add("Local");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(readFileSync(config, "utf-8")).toContain("poll_interval_s: 77");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("shares memories with a repository whose branch has another name", async () => {
    await box.run("init", remote);
    await add("Theirs");
    rmSync(box.vault, { recursive: true });
    await box.run("init");
    git("init", "-q", "--initial-branch=master");
    await add("Ours");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect((await box.run("list")).stdout).toMatch(/Ours[^]*Theirs|Theirs[^]*Ours/);
    expect(git("ls-remote", "--heads", "origin")).toMatch(/^\S+\trefs\/heads\/main\n$/);
    expect(sent().match(/user\/mem_/g)).toHaveLength(2);
  });

  it("starts an empty repository on its own default branch, so other devices find the memories", async () => {
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/trunk"], { cwd: remote, env: box.env });
    await box.run("init");
    await add("Ours");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(git("ls-remote", "--heads", "origin")).toMatch(/^\S+\trefs\/heads\/trunk\n$/);
    rmSync(box.vault, { recursive: true });
    await box.run("init", remote);
    expect((await box.run("list")).stdout).toContain("Ours");
  });

  it("connects a vault that a running server uses, and undoes it when the connection drops", async () => {
    await box.run("init", remote);
    const config = join(box.vault, ".elefante/config.yaml");
    writeFileSync(config, readFileSync(config, "utf-8").replace(/poll_interval_s: \d+/, "poll_interval_s: 77"));
    await box.run("sync");
    rmSync(box.vault, { recursive: true });
    await box.run("init");

    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    const onFetch = (command: string) => on("fetch", command);
    const on = (words: string, command: string) => writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" ${words} "*) ${command};; esac
exec '${real}' "$@"
`, { mode: 0o755 });
    const path = box.env.PATH;
    box.env.PATH = `${bin}:${path}`;

    onFetch(`echo "fatal: Could not resolve host: x" >&2; exit 128`);
    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringContaining("Could not resolve host") });
    expect(existsSync(join(box.vault, ".git"))).toBe(false);

    // Stopped halfway, and killed so that nothing is undone
    onFetch(`touch '${bin}/fetching'; sleep 2`);
    const interrupted = box.start("init", remote);
    while (!existsSync(join(bin, "fetching"))) await new Promise((resolve) => setTimeout(resolve, 20));
    interrupted.kill("SIGKILL");
    await finished(interrupted);
    expect(existsSync(join(box.vault, ".git"))).toBe(true);

    // Slow enough for another process to save halfway
    onFetch(`touch '${bin}/started'; sleep 1`);
    const connecting = box.run("init", remote);
    while (!existsSync(join(bin, "started"))) await new Promise((resolve) => setTimeout(resolve, 20));
    const saving = add("Meanwhile");
    expect(await connecting).toMatchObject({ code: 0, stderr: "" });
    expect(await saving).toMatchObject({ code: 0, stderr: "" });
    expect(readFileSync(config, "utf-8")).toContain("poll_interval_s: 77");
    expect(sent()).toMatch(/user\/mem_/);
  });

  it("keeps Git's data when a merge can't be undone, and repairs that on the next try", async () => {
    // Gives both vaults the same first commit, as when they are made in the same second
    box.env.GIT_AUTHOR_DATE = box.env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
    await box.run("init", remote);
    await add("Shared");
    const [name] = readdirSync(join(box.vault, "memories/user")).filter((n) => n.endsWith(".md"));
    const file = join(box.vault, "memories/user", name);
    const mine = readFileSync(file, "utf-8").replace("name: Shared", "name: Mine");
    rmSync(box.vault, { recursive: true });
    await box.run("init");
    writeFileSync(file, mine);

    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --abort "*) echo "fatal: no abort" >&2; exit 128;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const path = box.env.PATH;
    box.env.PATH = `${bin}:${path}`;
    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringMatching(/not back to what it was: .*no abort[^]*run the same command again/) });
    expect(existsSync(join(box.vault, ".git"))).toBe(true);

    box.env.PATH = path;
    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringContaining(`still works as before. These files are not the same here and there: memories/user/${name}`) });
    expect(readFileSync(file, "utf-8")).toBe(mine);
    expect(existsSync(join(box.vault, ".git"))).toBe(false);
    expect(await add("Works")).toMatchObject({ code: 0, stderr: "" });
  });

  it.each([true, false])("still undoes a connection when the first sync was offline and the next one conflicts (settings file: %s)", async (hasFile) => {
    await box.run("init", remote);
    await add("Shared");
    const [name] = readdirSync(join(box.vault, "memories/user")).filter((n) => n.endsWith(".md"));
    const file = join(box.vault, "memories/user", name);
    const mine = readFileSync(file, "utf-8").replace("name: Shared", "name: Mine");
    const config = join(box.vault, ".elefante/config.yaml");
    writeFileSync(config, readFileSync(config, "utf-8").replace(/poll_interval_s: \d+/, "poll_interval_s: 77"));
    await box.run("sync");
    rmSync(box.vault, { recursive: true });
    await box.run("init");
    const settings = readFileSync(config, "utf-8");
    if (!hasFile) rmSync(config);
    writeFileSync(file, mine);

    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    // Only the first fetch, by the setup itself, gets through
    writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" fetch "*) [ -e '${bin}/used' ] && { echo "fatal: Could not resolve host: x" >&2; exit 128; }; touch '${bin}/used';; esac
exec '${real}' "$@"
`, { mode: 0o755 });
    const path = box.env.PATH;
    box.env.PATH = `${bin}:${path}`;
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: expect.stringContaining("could not sync yet") });
    box.env.PATH = path;

    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringContaining("still works as before") });
    expect(readFileSync(file, "utf-8")).toBe(mine);
    expect(readFileSync(config, "utf-8")).toBe(settings);
    expect(existsSync(join(box.vault, ".git"))).toBe(false);
    expect(await add("Works")).toMatchObject({ code: 0, stderr: "" });
  });

  it("keeps one state folder when the vault's path has a link in it", async () => {
    mkdirSync(join(box.root, "real"));
    symlinkSync(join(box.root, "real"), join(box.root, "link"));
    box.env.ELEFANTE_VAULT_DIR = join(box.root, "link/vault");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(await add("One")).toMatchObject({ code: 0, stderr: "" });
    expect(readdirSync(join(box.root, "state"))).toHaveLength(1);
  });

  it("can no longer undo a connection once a sync has worked", async () => {
    await box.run("init");
    await add("Local");
    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" fetch "*) [ -e '${bin}/used' ] && { echo "fatal: Could not resolve host: x" >&2; exit 128; }; touch '${bin}/used';; esac
exec '${real}' "$@"
`, { mode: 0o755 });
    const path = box.env.PATH;
    box.env.PATH = `${bin}:${path}`;
    await box.run("init", remote);
    box.env.PATH = path;
    const record = join(box.vault, ".git/elefante-connecting.json");
    const contents = readFileSync(record, "utf-8");
    expect(await box.run("sync")).toMatchObject({ code: 0 });
    expect(existsSync(record)).toBe(false);

    // Combined with Git instead, a branch that Elefante doesn't know, or no branch at all
    const head = git("rev-parse", "HEAD");
    for (const change of [["branch", "-m", "work"], ["checkout", "-q", "--detach"]]) {
      writeFileSync(record, contents);
      git(...change);
      await box.run("init", remote);
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(existsSync(record)).toBe(false);
    }
  });

  it("leaves a connected vault alone when the record of its setup is damaged", async () => {
    await box.run("init");
    await box.run("init", remote);
    const head = git("rev-parse", "HEAD");
    for (const damaged of ["", "{", "{}", "null"]) {
      writeFileSync(join(box.vault, ".git/elefante-connecting.json"), damaged);
      expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
      expect(git("rev-parse", "HEAD")).toBe(head);
    }
  });

  it("lets two setups at once take turns", async () => {
    await box.run("init", remote);
    await add("Shared");
    rmSync(box.vault, { recursive: true });
    await box.run("init");
    await add("Local");

    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    // Stays in the second fetch, by the sync, where the vault is not locked
    writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" fetch "*) if [ -e '${bin}/used' ]; then touch '${bin}/syncing'; sleep 1; else touch '${bin}/used'; fi;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
    const path = box.env.PATH;
    box.env.PATH = `${bin}:${path}`;
    const first = box.run("init", remote);
    while (!existsSync(join(bin, "syncing"))) await new Promise((resolve) => setTimeout(resolve, 20));
    box.env.PATH = path;
    writeFileSync(join(box.vault, ".git/first"), "");
    const second = box.run("init", remote);
    expect(await first).toMatchObject({ code: 0, stderr: "" });
    expect(await second).toMatchObject({ code: 0, stderr: "" });
    expect(sent().match(/user\/mem_/g)).toHaveLength(2);
    expect(existsSync(join(box.vault, ".git/first"))).toBe(true);
  });

  it("undoes a connection to an empty repository when nothing can be committed", async () => {
    await box.run("init");
    const bin = join(box.root, "bin");
    mkdirSync(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" commit "*) echo "error: gpg failed to sign the data" >&2; exit 128;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const path = box.env.PATH;
    box.env.PATH = `${bin}:${path}`;
    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringMatching(/still works as before[^]*gpg failed/) });
    expect(existsSync(join(box.vault, ".git"))).toBe(false);
    expect(await add("Works")).toMatchObject({ code: 0, stderr: "" });
  });

  it("keeps the history of a connected vault that is behind", async () => {
    await box.run("init");
    await add("Local");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    const other = join(box.root, "other");
    execFileSync("git", ["clone", "-q", remote, other]);
    writeFileSync(join(other, "note.txt"), "x");
    const inOther = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: other });
    inOther("add", "note.txt");
    inOther("commit", "-qm", "Other");
    inOther("push", "-q");
    git("fetch", "-q");
    // As if the record had been left behind
    writeFileSync(join(box.vault, ".git/elefante-connecting.json"), JSON.stringify({ hadGit: false, renamed: null, settings: null, newSettings: null }));
    const first = git("rev-list", "--max-parents=0", "HEAD");
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(git("rev-list", "--max-parents=0", "HEAD")).toBe(first);
    expect(existsSync(join(box.vault, ".git/elefante-connecting.json"))).toBe(false);
  });

  it("uses an empty folder as it is: a link, or in a folder that can't be changed", async () => {
    rmSync(box.vault, { recursive: true, force: true });
    mkdirSync(join(box.root, "real"));
    symlinkSync(join(box.root, "real"), box.vault);
    expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    expect(lstatSync(box.vault).isSymbolicLink()).toBe(true);
    expect(git("log", "--format=%s").trim()).toBe("Initialize elefante vault");

    const parent = join(box.root, "fixed");
    mkdirSync(join(parent, "vault"), { recursive: true });
    chmodSync(parent, 0o555);
    box.env.ELEFANTE_VAULT_DIR = join(parent, "vault");
    try {
      expect(await box.run("init", remote)).toMatchObject({ code: 0, stderr: "" });
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it("accepts the address without the sign-in details that the vault has", async () => {
    await box.run("init", remote);
    git("remote", "set-url", "origin", "http://bob:SECRET@127.0.0.1:1/x.git");
    const { stderr, stdout } = await box.run("init", "http://127.0.0.1:1/x");
    expect(stderr).toContain("could not sync yet");
    expect(stderr + stdout).not.toContain("SECRET");
  });

  it("joins the branch that the repository uses", async () => {
    const work = join(box.root, "work");
    execFileSync("git", ["clone", "-q", remote, work], { env: box.env, stdio: "pipe" });
    const inWork = (...args: string[]) => execFileSync("git", args, { cwd: work, env: box.env, stdio: "pipe" });
    inWork("checkout", "-q", "-b", "trunk");
    inWork("commit", "-q", "--allow-empty", "-m", "start");
    inWork("push", "-q", "origin", "trunk");
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/trunk"], { cwd: remote, env: box.env });

    await box.run("init");
    expect(await box.run("init", remote)).toMatchObject({ code: 0 });
    expect(git("branch", "--show-current").trim()).toBe("trunk");
  });

  it("explains a wrong address and leaves nothing behind", async () => {
    const wrong = join(box.root, "nothing.git");
    for (const vaultExists of [false, true]) {
      if (vaultExists) await box.run("init");
      const result = await box.run("init", wrong);
      expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining("doesn't exist, or you don't have access") });
      expect(result.stderr).not.toMatch(/Command failed|\n\s+at /);
      expect(readdirSync(box.root).filter((name) => /^\.?vault/.test(name))).toEqual(vaultExists ? ["vault"] : []);
      expect(existsSync(join(box.vault, ".git"))).toBe(false);
    }
    expect(await box.run("init", remote)).toMatchObject({ code: 0 });
  });

  it.each([
    ["Host key verification failed.", "has never connected"],
    ["git@example.com: Permission denied (publickey).", "didn't accept your SSH key"],
    ["ssh: Could not resolve hostname example.com: nodename nor servname provided", "can't be reached"],
  ])("explains %j", async (message, advice) => {
    const ssh = join(box.root, "ssh");
    writeFileSync(ssh, `#!/bin/sh\necho '${message}' >&2\nexit 255\n`);
    chmodSync(ssh, 0o755);
    box.env.GIT_SSH = ssh;
    const { code, stderr } = await box.run("init", "git@example.com:me/vault.git");
    expect(code).toBe(1);
    expect(stderr).toContain(advice);
    expect(stderr).toContain(message.split(" (")[0].slice(0, 20));
  });

  it("never shows a password from the address", async () => {
    const { stderr } = await box.run("init", "http://me:hunter2@127.0.0.1:9/vault.git");
    expect(stderr).toContain("can't be reached");
    expect(stderr).not.toContain("hunter2");
  });

  it("explains that Git is missing", async () => {
    box.env.PATH = join(box.root, "empty");
    expect(await box.run("init", remote)).toMatchObject({ code: 1, stderr: expect.stringContaining("Git is not installed") });
    expect(await box.run("init")).toMatchObject({ code: 0 });
  });
});

describe("broken settings", () => {
  const config = (text: string) => writeFileSync(join(box.vault, ".elefante/config.yaml"), text);

  it("are reported with the file's name, and don't stop reading", async () => {
    await box.run("init");
    await add("Kept");
    config("sync: [");
    expect(await add("Lost")).toMatchObject({ code: 1, stderr: expect.stringMatching(/\.elefante\/config\.yaml can't be read: .*Fix it, or delete it/) });
    expect((await box.run("list")).stdout).toMatch(/Kept[^]*\n1 memories/);
    const server = box.start("mcp");
    const result = finished(server);
    server.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    expect(await result).toMatchObject({ code: 0, stdout: expect.stringContaining("Kept") });
  });
});
