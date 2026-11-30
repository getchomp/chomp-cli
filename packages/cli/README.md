# `@getchomp/cli`

**Chomp CLI** — The live structural map of your TypeScript & JavaScript codebase for humans and AI coding agents.

- **Global CLI, Per-Project Context:** Install `@getchomp/cli` once globally (`npm install -g @getchomp/cli`) and initialize per-project maps (`.chomp/graph.db`) in any repository without touching `package.json`.
- **100% Local Source Privacy:** AST parsing, SQLite storage, and MCP agent queries run locally on `127.0.0.1` — customer source code, file paths, and symbol names never leave your machine.

## Quick Start

```bash
# Install globally once
npm install -g @getchomp/cli

# Set up Chomp in any repository (creates .chomp/graph.db & connects your AI agent)
chomp init

# Launch Chomp Map in your browser
chomp ui
```

Or run directly with `npx`:

```bash
npx @getchomp/cli init && npx @getchomp/cli ui
```

## Core Commands

- `chomp init [--stealth]` — Analyze your repo, wire MCP & Map-First rules into Cursor, Claude Code, Kiro, Windsurf, or Antigravity, and configure background Git sync hooks.
- `chomp ui [--port 5555]` — Start the local `127.0.0.1` loopback bridge and open Chomp Map (`https://app.getchomp.dev`), automatically loading any Guided flows in `.chomp/stories.json` (or optional committed `chomp.stories.json`).
- `chomp analyze [path]` — Refresh `.chomp/graph.db` and seed branch comparison caches.
- `chomp diff [path]` — Compare uncommitted changes against `HEAD` for added, modified, and removed nodes and connections.
- `chomp connect [target]` — Switch the active repository for global MCP and Chomp Map.
- `chomp health [path]` — Run structural completeness and connectivity diagnostics.
- `chomp plugin run <name>` — Run built-in or workspace plugins (`design-system`, `local-shims`, `enrich-nodes`).
- `chomp export [path]` — Export a self-contained static map snapshot with Guided flows (`.chomp/stories.json` / `chomp.stories.json`) bundled automatically.
- `chomp uninstall [path]` — Cleanly remove `.chomp/`, agent harness blocks, MCP entries, and Git hooks with zero residue.

## Links

- **Docs & Quickstart:** [getchomp.dev/docs](https://getchomp.dev/docs)
- **Interactive Live Map (this repo):** [app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction](https://app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction)
- **Source:** [github.com/getchomp/chomp-cli](https://github.com/getchomp/chomp-cli)
