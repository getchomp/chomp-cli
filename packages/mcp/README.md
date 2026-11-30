# `@getchomp/mcp`

Model Context Protocol (`MCP`) server for [Chomp](https://getchomp.dev) — giving AI coding agents (Cursor, Claude Code, Kiro, Windsurf, and Antigravity) the same deterministic codebase map you see in Chomp Map.

- **Batched map-first discovery:** Locate symbols in one round-trip (`chomp_get_nodes` with `search_terms` / `file_paths`), trace verified connections (`chomp_get_edges`), and check upstream/downstream impact before editing (`chomp_get_blast_radius`).
- **Unified post-edit verification gate:** Run `chomp_get_diff` once before finishing to verify structural changes alongside newly introduced boundary violations, redundant wrappers, duplicate flows, and design-system drift.
- **Map plugins & Guided flows:** Connect dynamic calls via **Bridges** (`chomp_local_shims`), maintain hash-locked **Summaries** (`chomp_enrich_nodes`), audit tokens and contrast (`chomp_audit_design_system`), and author branch-resilient **Guided flows** (`chomp_manage_stories`).

## Quick Start

```bash
npx @getchomp/cli init
npx @getchomp/cli ui
```

## Links

- **MCP Tool Reference:** [getchomp.dev/docs/mcp-tools](https://getchomp.dev/docs/mcp-tools)
- **Interactive Live Map:** [app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction](https://app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction)
- **Source:** [github.com/getchomp/chomp-cli](https://github.com/getchomp/chomp-cli)
