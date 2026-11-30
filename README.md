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
