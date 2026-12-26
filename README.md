# Elefante

**Teach one agent, and they all know.** Tell Claude Code how you like your emails, and Codex and Pi know it too.

Your agents' memory is a folder of Markdown files on your computer. You can read it, edit it and take it with you. No account, no server, no database to run.

## Quick start

You need [Node.js](https://nodejs.org) 22.13 or later, on macOS or Linux ([Windows](#other-agents-and-windows) takes one more step).

```bash
npx -y elefante-mcp@latest setup
```

```
✓ Vault created in ~/.elefante/vault

Found Claude Code, Codex and Pi. Connecting adds Elefante to these files:
  Claude Code  ~/.claude.json
  Codex        ~/.codex/config.toml
  Pi           ~/.pi/agent/mcp.json

Connect Claude Code, Codex and Pi? [Y/n/choose]
✓ Claude Code connected
✓ Codex connected
✓ Pi connected
✓ Checked: a test memory saved for one is found by all 3
```

This is shortened: setup also explains what it changes, and has two more offers for Claude Code ([see below](#what-setup-does)).

Start a new session in your agents and try it:

1. Tell Claude Code: *"Remember that I prefer short emails."*
2. Ask Codex: *"How do I like my emails?"*

That's all. If something doesn't work, `npx elefante-mcp@latest doctor` says what and how to fix it.

## What setup does

- **Creates your vault** in `~/.elefante/vault`, or uses the one that is there.
- **Connects the agents it finds,** after you agree. It keeps a copy of each settings file in `~/.elefante/backups` first.
- **Offers to let Claude Code use Elefante without asking each time.** Deleting a memory still asks.
- **Offers to copy the memories Claude Code already has,** so your other agents get them too. The originals stay.
- **Installs a copy for your agents** in `~/.elefante/app`, so they start fast, also without internet.

Run the same command again to **update**, or to connect an agent you installed later. In a script, use `setup --yes`, with `--allow-tools` and `--import` for the two offers.

To **remove** Elefante from your agents, run `npx elefante-mcp@latest disconnect`. Your memories stay. To delete everything, delete `~/.elefante` after that.

## Everyday use

You mostly just talk to your agents. They see your most important memories when a session starts, search for the rest, and save what you ask them to remember.

| You want to | Do this |
|---|---|
| See and edit your memories in the browser | `npx elefante-mcp@latest serve` |
| Read them as files | Open `~/.elefante/vault/memories` in any editor |
| Find one | `npx elefante-mcp@latest search "emails"` |
| See what changed | `npx elefante-mcp@latest log` |
| Copy Claude Code's own memories | `npx elefante-mcp@latest import --from claude` (add `--dry-run` to look first) |

If you use the terminal often, `npm install -g elefante-mcp` gives you the shorter command `elefante`.

## Agents

| Agent | How to connect it |
|---|---|
| Claude Code | `npx elefante-mcp@latest connect claude` |
| Codex (terminal, desktop app and editor extension share their settings) | `npx elefante-mcp@latest connect codex` |
| Pi | `npx elefante-mcp@latest connect pi` |
| Any other agent that supports MCP | `npx elefante-mcp@latest connect --print`, then paste |

`setup` does the first three for you. It needs each agent's own command (`claude`, `codex`, `pi`) in your terminal.

### Other agents, and Windows

Agents such as Cursor, VS Code, OpenCode and Claude Desktop can use Elefante through MCP too, though we haven't tried each of them. `connect --print` shows what to add to their MCP settings. The names around it can differ: VS Code, for example, has `servers` in place of `mcpServers`.

On Windows, `setup` creates the vault and shows these settings, but doesn't connect agents yet. Windows has not been tested.

## Memories know their project

Elefante sees which project you are in, and keeps its memories apart from those of others. There is nothing to configure.

### How it works

When a session starts, Elefante reads the Git remote of the folder you are in:

```
~/Projects/acme-api/   →  git remote = github.com:you/acme-api.git
                       →  profile = "you/acme-api"
                       →  memories scoped to this project

~/Projects/my-cli/     →  git remote = github.com:you/my-cli.git
                       →  profile = "you/my-cli"
                       →  different project, different memories
```

### What belongs to a project

| You say | What happens |
|---|---|
| "Remember this project uses Postgres 16" | Stored with `profile: you/acme-api` (project-scoped) |
| "Remember I prefer Bun over npm" | Stored with `profile: global` (applies everywhere) |
| "Remember the staging URL is staging.acme.io" | Stored with `profile: you/acme-api` (project-scoped) |

The agent decides based on context. User preferences and behavioral feedback are typically global. Project details and references are typically scoped.

### What a search finds

```
Working in acme-api:
  ✓ "Uses Postgres 16"              (profile: you/acme-api)
  ✓ "Prefers Bun over npm"          (global)
  ✗ "Uses SQLite"                   (profile: you/my-cli — different project)

Working in my-cli:
  ✓ "Uses SQLite"                   (profile: you/my-cli)
  ✓ "Prefers Bun over npm"          (global)
  ✗ "Uses Postgres 16"             (profile: you/acme-api — different project)
```

Global memories always show up. Project memories only show up in their project.

### Choosing another project

| Profile value | Meaning |
|---|---|
| *(omitted)* | Auto-scope to detected project |
| `"global"` | Explicitly global — no project scope |
| `"all"` | Search/list across every project |
| `"owner/other-repo"` | Explicitly target a different project |

## What a memory looks like

Every memory is a Markdown file with YAML frontmatter. You can open it in any editor.

```markdown
---
id: mem_a1b2c3d4e5f6
type: feedback
name: No database mocking in tests
description: Integration tests must use real database connections
profile: you/acme-api
importance: 3
tags: [testing, database]
created_at: "2026-04-14T10:30:00Z"
updated_at: "2026-04-14T14:22:00Z"
---

Do not mock the database in integration tests — use a real connection
to a test database.

**Why:** Mocked tests passed but the production migration failed because
the mock didn't reflect actual schema constraints.

**How to apply:** Use the test database helper (`createTestDb()`)
instead of jest mocks.
```

### Types

Four types. Intentionally constrained — a small taxonomy forces good classification.

| Type | What to store | Typically scoped to |
|---|---|---|
| `user` | Facts about you — role, preferences, expertise | Global |
| `feedback` | Agent behavior guidance — corrections, confirmations | Global |
| `project` | Active work context — goals, deadlines, decisions | Project |
| `reference` | External pointers — URLs, dashboards, tools | Project |

## Sync between devices

This is optional. Elefante syncs through a private Git repository of yours:

1. Create an empty **private** repository, on GitHub for example.
2. On each device, run `setup` if you haven't yet, then give it the address of the repository:

```bash
npx -y elefante-mcp@latest setup
npx elefante-mcp@latest init https://github.com/you/my-memory.git
```

The memories you already have are kept, and sent there. From then on, every change is saved and sent by itself.

Elefante uses the Git credentials you already have: SSH keys, macOS Keychain or a credential helper. If `git clone` works with that address, Elefante does too. With the GitHub CLI, `gh auth login` followed by `gh auth setup-git` is enough for `https` addresses. If you use SSH keys, take the `git@github.com:…` address.

Devices that share a vault should use the same version, so update them together.

### Your history

With sync, every change is a commit:

```
$ cd ~/.elefante/vault
$ git log --oneline
f4a2c1e remember: No database mocking in tests
b3d8e7a remember: TypeScript strict mode preference
a1c9f2b update: REST to GraphQL migration deadline
9e7d4c3 forget: Outdated staging URL
2f8a6b1 Initialize elefante vault
```

Every write is `remember:`. Every update is `update:`. Every delete is `forget:`. Memories from before you turned sync on arrive together, in one commit.

## Where everything is

```
~/.elefante/vault/
├── .elefante/
│   └── config.yaml              # Vault settings
├── memories/
│   ├── user/                    # Who the user is
│   │   └── mem_*.md
│   ├── feedback/                # How the agent should behave
│   │   └── mem_*.md
│   ├── project/                 # Active work context
│   │   └── mem_*.md
│   └── reference/               # External resource pointers
│       └── mem_*.md
└── profiles/
    └── *.yaml                   # Optional, not used yet
```

The search index, access counts and change log stay on each computer, in `~/.elefante/state/`. They are never synced. The copy that agents start is in `~/.elefante/app/`. The index is rebuilt from your files if you delete it. The change log isn't, so back it up with `elefante log --json > backup.jsonl`. It also holds the text of deleted memories.

### Upgrading from v0.1

Update Elefante on **every device** that shares the vault, then run `elefante sync` on each. The first sync removes the old `index/` files from the vault. If v0.1 left the vault stuck after a conflict in those files, it repairs that too.

## All commands

```
elefante setup                 Create a vault and connect your agents. Run it again to update
elefante connect [agent...]    Connect agents, or show the settings for others with --print
elefante disconnect [agent...] Remove Elefante from agents. Your memories stay
elefante doctor                Check the vault, sync and your agents
elefante init [repo-url]       Create a vault, or sync it with a Git repo. Safe to run again
elefante status                Vault status, sync state, memory count
elefante list [--type TYPE]    List memories with filters
elefante search <query>        Search by keyword
elefante read <id>             Read a specific memory
elefante add --name N --type T --body B
                               Create a memory
elefante delete <id>           Delete a memory
elefante sync                  Pull and push changes
elefante reindex               Rebuild the local search index
elefante log [id] [--json]     Show or back up the changes made on this computer
elefante import --from claude  Import the memories that Claude Code keeps itself
elefante serve                 Open the web dashboard
elefante mcp                   Start MCP stdio server
```

## How it compares

Elefante doesn't try to have the smartest search. It makes memory something you own, that every agent can use.

| | Elefante | Built into one agent (Claude Code, ChatGPT) | Memory platforms (Mem0, Graphiti) |
|---|---|---|---|
| **Works across agents** | Any that supports MCP | No, each has its own | Those you connect to it |
| **Where it is** | Markdown files on your computer | Claude Code: Markdown files on your computer. ChatGPT: their servers | A database, yours or theirs |
| **What you run** | Nothing. Agents start it | Nothing | A database and usually a language model, or their cloud |
| **History of changes** | Yes, and Git if you want it | Not by itself | Depends on the product |
| **Knows your project** | Yes, from its Git remote | Yes, each in its own way | You set it up |
| **Search by meaning** | Not yet, by words only | Depends on the product | Yes |

[Basic Memory](https://github.com/basicmachines-co/basic-memory) also keeps Markdown files that agents reach through MCP. It is made for growing a knowledge base of linked notes, and searches by meaning. Elefante is made for short facts about you and your projects, which agents get when they start.

*Last checked in December 2026.*

## Protocol

The full specification is in [`PROTOCOL.md`](PROTOCOL.md): memory model, vault structure, MCP tools, sync, indexing and security.

## License

MIT
