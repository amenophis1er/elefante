# Elefante

An open, local-first memory protocol for MCP agents: portable, inspectable, and human-editable.

```
Your agent's memory is a folder you own.
Every memory is a Markdown file you can read.
Every change is logged. Add Git to sync devices and keep a full history.
Any MCP agent can connect to it.
```

---

## Why

Every AI agent has its own memory system. Claude's works only with Claude. ChatGPT's works only with ChatGPT. They're all opaque, vendor-locked, and non-portable.

Elefante takes a different approach. Instead of optimizing for retrieval quality, it optimizes for **ownership**, **auditability**, and **portability** — the things that matter when memory is a first-class asset, not a hidden implementation detail.

| Question | Answer |
|---|---|
| Who owns my agent's memory? | You do. It's a folder of files. |
| What does my agent know about me? | `cat memories/user/*.md` |
| What changed? | `elefante log`, or `git log` if you sync with Git |
| How do I use it across Claude, Codex, and Cursor? | Point them at the same MCP server. |
| How do I back it up? | Copy the folder, or sync it with a private Git repo. |
| How do I undo a bad memory? | `elefante delete`, or `git revert` |

## Quick Start

```bash
# Install (needs Node.js 22.13 or later)
npm install -g elefante-mcp

# Create a vault on this computer
elefante init

# To sync it between devices, now or later, use an empty private Git repo
# elefante init git@github.com:yourname/my-memory.git

# Add your first memory
elefante add \
  --name "TypeScript strict mode" \
  --type user \
  --body "Always enable strict: true in tsconfig.json"

# Search
elefante search "typescript"

# Check status
elefante status
```

## Connect to Your Agent

**From the terminal** (before starting Claude Code):

```bash
claude mcp add --scope user elefante -- npx -y elefante-mcp mcp
```

**From inside Claude Code** (during a session):

```
/mcp add --scope user elefante -- npx -y elefante-mcp mcp
```

**Or manually** — add to your MCP config (`~/.claude.json`, `.cursor/mcp.json`, etc.):

```json
{
  "mcpServers": {
    "elefante": {
      "command": "npx",
      "args": ["-y", "elefante-mcp", "mcp"]
    }
  }
}
```

**Cursor / VS Code / Codex** — same config. Any agent that speaks MCP can read and write to the same vault.

Once connected, your agent gets 7 tools: `memory_write`, `memory_read`, `memory_search`, `memory_list`, `memory_update`, `memory_delete`, `memory_sync`.

### Auto-Discovery

Elefante injects your top memories directly into the agent's system prompt at startup via MCP `instructions`. The agent sees your preferences, feedback, and project context **without needing to search first**.

No `CLAUDE.md` hacks. No "search my elefante memory" prompts. It just works.

## Project-Aware Memory

Elefante auto-detects which project you're in and scopes memories accordingly. No configuration needed.

### How It Works

When the MCP server starts, it reads the git remote from your working directory:

```
~/Projects/acme-api/   →  git remote = github.com:you/acme-api.git
                       →  profile = "you/acme-api"
                       →  memories scoped to this project

~/Projects/my-cli/     →  git remote = github.com:you/my-cli.git
                       →  profile = "you/my-cli"
                       →  different project, different memories
```

### What Gets Scoped

| You say | What happens |
|---|---|
| "Remember this project uses Postgres 16" | Stored with `profile: you/acme-api` (project-scoped) |
| "Remember I prefer Bun over npm" | Agent stores with `profile: global` → `null` (applies everywhere) |
| "Remember the staging URL is staging.acme.io" | Stored with `profile: you/acme-api` (project-scoped) |

The agent decides based on context. User preferences and behavioral feedback are typically global. Project details and references are typically scoped.

### What You See When You Search

```
Working in acme-api:
  ✓ "Uses Postgres 16"              (profile: you/acme-api)
  ✓ "Prefers Bun over npm"          (profile: null — global)
  ✗ "Uses SQLite"                   (profile: you/my-cli — different project)

Working in my-cli:
  ✓ "Uses SQLite"                   (profile: you/my-cli)
  ✓ "Prefers Bun over npm"          (profile: null — global)
  ✗ "Uses Postgres 16"             (profile: you/acme-api — different project)
```

Global memories always show up. Project memories only show up in their project.

### Escape Hatches

| Profile value | Meaning |
|---|---|
| *(omitted)* | Auto-scope to detected project |
| `"global"` | Explicitly global — no project scope |
| `"all"` | Search/list across every project |
| `"owner/other-repo"` | Explicitly target a different project |

## What a Memory Looks Like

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

## What a Git Log Looks Like

If you sync with Git, every change is a commit:

```
$ git log --oneline
f4a2c1e remember: No database mocking in tests
b3d8e7a remember: TypeScript strict mode preference
a1c9f2b update: REST to GraphQL migration deadline
9e7d4c3 forget: Outdated staging URL
2f8a6b1 Initialize elefante vault
```

Every write is `remember:`. Every update is `update:`. Every delete is `forget:`. Your memory has a clean, auditable history.

## Vault Structure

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
    └── *.yaml                   # Named scopes for partitioning
```

The search index, access counts and change log stay on each computer, in `~/.elefante/state/`. They are never synced. The index is rebuilt from your files if you delete it. The change log isn't, so back it up with `elefante log --json > backup.jsonl`. It also holds the text of deleted memories.

### Upgrading from v0.1

Update Elefante on **every device** that shares the vault, then run `elefante sync` on each. The first sync removes the old `index/` files from the vault. If v0.1 left the vault stuck after a conflict in those files, it repairs that too.

## Memory Types

Four types. Intentionally constrained — a small taxonomy forces good classification.

| Type | What to store | Typically scoped to |
|---|---|---|
| `user` | Facts about you — role, preferences, expertise | Global |
| `feedback` | Agent behavior guidance — corrections, confirmations | Global |
| `project` | Active work context — goals, deadlines, decisions | Project |
| `reference` | External pointers — URLs, dashboards, tools | Project |

## Authentication

A local vault needs no account. For sync, Elefante doesn't reinvent auth. It uses whatever Git credentials you already have: SSH keys, macOS Keychain or a credential helper.

If `git clone` works for your repository, Elefante does too. With the GitHub CLI, `gh auth login` followed by `gh auth setup-git` is enough.

## CLI Reference

```
elefante init [repo-url]       Create a vault, or sync it with a Git repo. Safe to run again
elefante status                Vault status, sync state, memory count
elefante list [--type TYPE]    List memories with filters
elefante search <query>        Search by keyword
elefante read <id>             Read a specific memory
elefante add                   Create a memory
elefante delete <id>           Delete a memory
elefante sync                  Pull and push changes
elefante reindex               Rebuild the local search index
elefante log [id] [--json]     Show or back up the changes made on this computer
elefante import --from claude  Import the memories that Claude Code keeps itself
elefante serve                 Open the web dashboard
elefante mcp                   Start MCP stdio server
```

## How It Compares

Elefante doesn't compete on retrieval quality. It competes on ownership.

| | Elefante | Claude/ChatGPT Memory | Mem0 / Zep |
|---|---|---|---|
| **You own the data** | Files on your computer | Vendor-controlled | Self-hosted or SaaS |
| **Human-readable** | Markdown files | No | No |
| **Version history** | Local change log, plus Git if you want it | No | No |
| **Agent-agnostic** | Any MCP agent | Single vendor | Yes |
| **Zero infrastructure** | A folder + local process | N/A (managed) | Server + database |
| **Offline access** | Always | No | No |
| **Auto project scoping** | Detects git remote | Per-conversation | Manual |
| **Semantic search** | Not yet (planned) | Yes | Yes |

> **"Why not Obsidian + MCP plugin?"** — Obsidian is a tool for humans that agents can access. Elefante is a tool for agents that humans can access. Same data format (Markdown), different design center.

## Protocol

The full protocol specification — memory model, vault structure, MCP interface, concurrency model, indexing, security considerations — is in [`PROTOCOL.md`](PROTOCOL.md).

## License

MIT
