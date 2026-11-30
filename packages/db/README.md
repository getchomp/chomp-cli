# `@getchomp/db`

Local SQLite storage adapter and multi-layer plugin overlay persistence for [Chomp](https://getchomp.dev) codebase maps.

- **Local graph persistence:** Stores your repository's structural map in `.chomp/graph.db` on `127.0.0.1` with zero source code uploaded.
- **Staleness-tracked plugin overlays:** Persists per-node overlays for input/output types, **Summaries**, **Design system** audits, and **Bridges** with `bodyHash` and file-hash staleness detection so outdated metadata flags itself automatically when code changes.

## Links

- **Docs:** [getchomp.dev/docs](https://getchomp.dev/docs)
- **Interactive Live Map:** [app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction](https://app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction)
- **Source:** [github.com/getchomp/chomp-cli](https://github.com/getchomp/chomp-cli)
