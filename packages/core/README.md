# `@getchomp/core`

Deterministic, single-pass TypeScript & JavaScript AST substrate for [Chomp](https://getchomp.dev) — the live map of your codebase.

- **Fast syntactic extraction:** Maps packages, routes, pages, components, functions, classes, connections, and external calls with exact `file:line` source evidence and SHA-256 identity.
- **Honest unknowns (`? unresolved`):** Classifies calls too dynamic for static syntax to prove instead of fabricating connections.
- **Structural diffing & framework conventions:** Powers live working-tree and branch comparisons (`compareGraphs`) plus declarative framework convention rules.
- **Browser-safe Guided flows helpers:** Pure `GuidedFlowsManifest` schema, branch-matching, and merge helpers (`@getchomp/core/layout/stories`) with zero database or network calls.

## Links

- **Docs:** [getchomp.dev/docs](https://getchomp.dev/docs)
- **Interactive Live Map:** [app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction](https://app.getchomp.dev/?demo=chomp-cli&flow=layer-0-ast-extraction)
- **Source:** [github.com/getchomp/chomp-cli](https://github.com/getchomp/chomp-cli)
