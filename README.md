# Chomp — The live map of your codebase

> **Chomp turns your codebase into a live visual map—so you and your AI coding agent can see how everything connects before changing a line, and verify architecture & design-system rules before changes land.**

Writing code by hand used to build the map in your head. When AI writes the code, nobody holds the map. Chomp builds it deterministically from your AST on `127.0.0.1`—zero guessing, zero source code uploaded, and line-level source evidence for every node and connection.

- **Website & Docs:** [getchomp.dev](https://getchomp.dev) · [getchomp.dev/docs](https://getchomp.dev/docs)
- **Interactive Live Map of This Repo:** [app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction](https://app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction)

---

## Quickstart (No Login · Zero Code Uploaded)

Run Chomp locally in any TypeScript or JavaScript workspace:

```bash
# 1. Analyze your repo locally and wire your AI agent (Cursor, Claude Code, Kiro, Windsurf, Antigravity)
npx @getchomp/cli init

# 2. Launch Chomp Map in your browser (local bridge on 127.0.0.1:5555)
npx @getchomp/cli ui
```

Or install globally once:

```bash
npm install -g @getchomp/cli
chomp init
chomp ui
```

---

## How the Map Works

Chomp extracts what static code can prove and organizes it cleanly into everyday building blocks:

- **Packages & Boundaries:** Monorepo packages, classes, namespaces, and startup code blocks.
- **Nodes:** The routes, pages, components, exported functions, public methods, CLI commands, and MCP tools inside your repo.
- **Connections:** Verified calls, React/JSX component renders, route bindings, and inheritance links.
- **External Calls:** Outgoing calls leaving your repo to databases, caches, queues, external HTTP APIs, and third-party npm packages.
- **`? N unresolved` (Incomplete Truth):** Calls too dynamic or custom for static analysis to prove. Chomp marks them honestly instead of guessing—and lets you wire them cleanly via **Bridges**.
- **Guided Flows & `Hide inactive nodes`:** Curated, branch-aware step-by-step tours (`.chomp/stories.json`, git-ignored by default, or opt-in committed `chomp.stories.json` via `chomp_manage_stories`) with an isolated focus mode and shareable `?flow=` links for 60-second PR and system walkthroughs.

<img width="1458" height="698" alt="Screenshot 2026-12-02 at 12 47 25 PM" src="https://github.com/user-attachments/assets/5762b9ec-8544-4131-924a-d04b5f37a4e8" />

---

## AI Coding Agent Integration (MCP)

`@getchomp/mcp` connects **Cursor**, **Claude Code**, **Kiro**, **Windsurf**, and **Antigravity** to the same local map:

| MCP Tool | Purpose |
| :--- | :--- |
| `chomp_get_nodes` | Batch-look up exact node IDs (`search_terms`, `file_paths`, package, or type) in one call before reading files. |
| `chomp_get_edges` | Trace verified callers, callees, and component renders from node IDs. |
| `chomp_get_blast_radius` | Compute upstream callers, downstream side effects, affected entry points, and input/output types before editing. |
| `chomp_get_diff` | Unified post-edit verification gate: compares pending or branch changes (`ADDED`, `MODIFIED`, `REMOVED`) and checks newly introduced boundary violations, redundant wrappers, duplicate flows, and design-system drift in one call. |
| `chomp_create_view` | Open a focused Spotlight view in Chomp Map when answering architectural questions or walkthroughs. |
| `chomp_manage_stories` | Author, update, or validate curated **Guided flows** (`.chomp/stories.json`, git-ignored by default, or opt-in `chomp.stories.json`) with branch-resilient selectors and shareable `?flow=<id>&focus=1` links. |
| `chomp_audit_health` | Surface `? unresolved` calls, unwired entry points, uncalled exports, and missing cross-package links. |
| `chomp_find_redundancies` | Detect pass-through wrapper functions, duplicate call flows, and duplicated symbols. |
| `chomp_check_boundaries` | Analyze package tiers, circular dependencies, and cross-package layer boundaries. |
| `chomp_get_conventions` | Inspect built-in framework patterns and `chomp.config.json#conventions` rules. |

---

## Built-In Map Plugins

| Plugin | HUD Name | MCP Tool(s) | What It Does |
| :--- | :--- | :--- | :--- |
| `design-system` | **Design system** | `chomp_audit_design_system`, `chomp_diff_design_system` | Audits design tokens, WCAG contrast ratios, hardcoded literals, and duplicate UI components before/after frontend edits. |
| `local-shims` | **Bridges** | `chomp_local_shims` | Connects dynamic calls, dependency injection, event buses, and external API specs to unlock more of the map. |
| `enrich-nodes` | **Summaries** | `chomp_enrich_nodes` | Stores plain-English names and summaries per node, automatically flagging them stale when code changes. |

---

## Packages in This Open-Core Workspace

| Package | Version | Role |
| :--- | :--- | :--- |
| [`@getchomp/core`](./packages/core) | `0.2.47` | Deterministic single-pass TypeScript/JavaScript AST extractor, structural differ, framework conventions, and Guided Flow manifest schema (zero DB or network imports). |
| [`@getchomp/db`](./packages/db) | `0.2.47` | Local SQLite storage adapter (`.chomp/graph.db`) and staleness-tracked multi-layer plugin overlays. |
| [`@getchomp/mcp`](./packages/mcp) | `0.2.47` | MCP server giving coding agents batched map-first navigation, blast-radius checks, a unified post-edit structural & design-system gate (`chomp_get_diff`), Bridges, and Guided Flow authoring (`chomp_manage_stories`). |
| [`@getchomp/cli`](./packages/cli) | `0.2.47` | Local CLI (`init`, `ui`, `analyze`, `diff`, `health`, `plugin`, `export`, `connect`, `uninstall`) and `127.0.0.1` loopback server. |

---

## License

MIT — see [`LICENSE`](./LICENSE).
