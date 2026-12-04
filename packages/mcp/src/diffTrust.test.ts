import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CORE_EXTRACTOR_VERSION, analyzeTarget } from "@getchomp/core";
import { createSQLiteStorage } from "@getchomp/db";
import {
  auditDesignSystem,
  computeArchitecturalDiffGate,
  computeGitRefDeltaWithShims,
  computeGraphDeltaWithShims,
  diffDesignSystem,
  formatCompactConventionsReference,
  formatCompactMcpDiff,
  formatCompactMcpEdges,
  formatCompactMcpNodes,
  getConventionsReference,
  invalidateMcpGraphCache,
  parseInlineWaiversFromText,
  resolveActiveMcpRepo,
  resolveLiveAndBaseGraphsForMcp,
} from "./index.js";
import { formatCompactDesignSystemAudit } from "./designSystemPlugin.js";
import { filterNodesForMcp } from "./intelligence.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FIXTURE_DIR = resolve(REPO_ROOT, "fixtures/test-repos/diff-export-removal");

const SCRATCH = mkdtempSync(join(tmpdir(), "chomp-diff-trust-"));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_CEILING_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  return env;
}

function runGit(repoDir: string, args: string[]): string {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: cleanGitEnv(),
  }).trim();
}

function setupGitFixtureCopy(subName: string): { repoDir: string; commitSha: string; dbPath: string; repoId: string } {
  const holder = join(SCRATCH, subName);
  const repoDir = join(holder, "diff-export-removal");
  mkdirSync(holder, { recursive: true });
  cpSync(FIXTURE_DIR, repoDir, { recursive: true });
  writeFileSync(join(repoDir, ".gitignore"), ".chomp/\n", "utf8");
  runGit(repoDir, ["init", "-q"]);
  runGit(repoDir, ["config", "user.email", "test@chomp.local"]);
  runGit(repoDir, ["config", "user.name", "Chomp Test"]);
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-q", "-m", "initial fixture"]);
  const commitSha = runGit(repoDir, ["rev-parse", "HEAD"]);
  const dbPath = join(repoDir, ".chomp", "graph.db");
  return { repoDir, commitSha, dbPath, repoId: "diff-export-removal" };
}

function summarizeStatuses(record: Record<string, { status: string }>) {
  const counts: Record<string, number> = {
    ADDED: 0,
    MODIFIED: 0,
    REMOVED: 0,
    LEXICAL_SHIFT: 0,
    UNCHANGED: 0,
  };
  for (const entry of Object.values(record)) {
    counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  }
  return counts;
}

describe("computeGraphDeltaWithShims trust & staleness ([PAT-MCP-02], [PAT-DB-03])", () => {
  it("reports exact 1 REMOVED and 0 false MODIFIED when deleting a single unused exported function", async () => {
    const { repoDir, commitSha, dbPath, repoId } = setupGitFixtureCopy("fresh-removal");
    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION, commitSha);
    const storage = createSQLiteStorage(dbPath);
    try {
      await storage.saveRepresentationGraph(
        { id: repoId, name: "diff-export-removal", path: repoDir, extractorVersion: CORE_EXTRACTOR_VERSION, commitSha },
        baseGraph
      );
    } finally {
      await storage.close();
    }

    writeFileSync(
      join(repoDir, ".chomp", "base_snapshot.json"),
      JSON.stringify({
        commitSha,
        analyzedAt: baseGraph.analyzedAt,
        extractorVersion: baseGraph.extractorVersion,
        workingTreeDirty: false,
        dirtyFiles: [],
      }),
      "utf8"
    );

    // Delete only `markdownRoutes` from src/content/registry.ts
    const registryPath = join(repoDir, "src/content/registry.ts");
    const updatedRegistry = readFileSync(registryPath, "utf8").replace(
      /\nexport function markdownRoutes\(\): string\[\] \{[\s\S]*?\}\n/,
      "\n"
    );
    writeFileSync(registryPath, updatedRegistry, "utf8");

    const delta = await computeGraphDeltaWithShims(repoDir, dbPath, repoId);
    assert.equal(delta.baseStatus, "FRESH");
    assert.deepEqual(summarizeStatuses(delta.nodes), {
      ADDED: 0,
      MODIFIED: 0,
      REMOVED: 1,
      LEXICAL_SHIFT: 0,
      UNCHANGED: baseGraph.nodes.length - 1,
    });
    assert.deepEqual(summarizeStatuses(delta.edges), {
      ADDED: 0,
      MODIFIED: 0,
      REMOVED: 0,
      LEXICAL_SHIFT: 0,
      UNCHANGED: summarizeStatuses(delta.edges).UNCHANGED,
    });

    const removedNodes = Object.values(delta.nodes).filter((n) => n.status === "REMOVED");
    assert.equal(removedNodes.length, 1);
    assert.equal(removedNodes[0]?.base?.name, "Exported Function: markdownRoutes");

    const modifiedNodes = Object.values(delta.nodes).filter((n) => n.status === "MODIFIED");
    assert.deepEqual(modifiedNodes, []);
  });

  it("ignores excluded workspaces and *.test.ts files instead of surfacing them as diff noise", async () => {
    const { repoDir, commitSha, dbPath, repoId } = setupGitFixtureCopy("excluded-and-tests");
    writeFileSync(
      join(repoDir, "chomp.config.json"),
      JSON.stringify({ excludeWorkspaces: ["packages/ignored-pkg"] }, null, 2),
      "utf8"
    );
    mkdirSync(join(repoDir, "packages/ignored-pkg/src"), { recursive: true });
    writeFileSync(
      join(repoDir, "packages/ignored-pkg/package.json"),
      JSON.stringify({ name: "@acme/ignored-pkg", version: "1.0.0" }, null, 2),
      "utf8"
    );
    writeFileSync(
      join(repoDir, "packages/ignored-pkg/src/helper.ts"),
      `export function ignoredHelper() { return 1; }\n`,
      "utf8"
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-q", "-m", "add config and excluded workspace"]);
    const nextSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION, nextSha, ["packages/ignored-pkg"]);
    const storage = createSQLiteStorage(dbPath);
    try {
      await storage.saveRepresentationGraph(
        { id: repoId, name: "diff-export-removal", path: repoDir, extractorVersion: CORE_EXTRACTOR_VERSION, commitSha: nextSha },
        baseGraph
      );
    } finally {
      await storage.close();
    }

    // Mutate excluded workspace and add a test file
    writeFileSync(
      join(repoDir, "packages/ignored-pkg/src/helper.ts"),
      `export function ignoredHelper() { return 2; }\nexport function extraIgnored() { return 3; }\n`,
      "utf8"
    );
    writeFileSync(
      join(repoDir, "src/content/registry.test.ts"),
      `export function fakeTestHelper() { return 42; }\n`,
      "utf8"
    );

    const delta = await computeGraphDeltaWithShims(repoDir, dbPath, repoId);
    assert.equal(delta.baseStatus, "FRESH");
    const nodeCounts = summarizeStatuses(delta.nodes);
    const edgeCounts = summarizeStatuses(delta.edges);
    assert.equal(nodeCounts.ADDED, 0);
    assert.equal(nodeCounts.MODIFIED, 0);
    assert.equal(nodeCounts.REMOVED, 0);
    assert.equal(edgeCounts.ADDED, 0);
    assert.equal(edgeCounts.MODIFIED, 0);
    assert.equal(edgeCounts.REMOVED, 0);
  });

  it("reports STALE base when HEAD advances past baseCommitSha", async () => {
    const { repoDir, commitSha, dbPath, repoId } = setupGitFixtureCopy("stale-commit");
    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION, commitSha);
    const storage = createSQLiteStorage(dbPath);
    try {
      await storage.saveRepresentationGraph(
        { id: repoId, name: "diff-export-removal", path: repoDir, extractorVersion: CORE_EXTRACTOR_VERSION, commitSha },
        baseGraph
      );
    } finally {
      await storage.close();
    }

    writeFileSync(join(repoDir, "README.md"), "# updated\n", "utf8");
    runGit(repoDir, ["add", "README.md"]);
    runGit(repoDir, ["commit", "-q", "-m", "advance HEAD"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    assert.notEqual(headSha, commitSha);

    invalidateMcpGraphCache(dbPath);
    const delta = await computeGraphDeltaWithShims(repoDir, dbPath, repoId);
    assert.equal(delta.baseStatus, "STALE");
    assert.ok(delta.stalenessReasons?.some((r) => r.code === "BASE_COMMIT_BEHIND_HEAD"));
    assert.deepEqual(delta.nodes, {});
    assert.deepEqual(delta.edges, {});
  });

  it("reports STALE base when base extractorVersion differs from live CORE_EXTRACTOR_VERSION", async () => {
    const { repoDir, commitSha, dbPath, repoId } = setupGitFixtureCopy("stale-version");
    const baseGraph = analyzeTarget(repoDir, "1.0.0", commitSha);
    const storage = createSQLiteStorage(dbPath);
    try {
      await storage.saveRepresentationGraph(
        { id: repoId, name: "diff-export-removal", path: repoDir, extractorVersion: "1.0.0", commitSha },
        baseGraph
      );
    } finally {
      await storage.close();
    }

    const delta = await computeGraphDeltaWithShims(repoDir, dbPath, repoId);
    assert.equal(delta.baseStatus, "STALE");
    assert.ok(delta.stalenessReasons?.some((r) => r.code === "EXTRACTOR_VERSION_MISMATCH"));
    assert.deepEqual(delta.nodes, {});
    assert.deepEqual(delta.edges, {});
  });

  it("reports STALE base when base_snapshot.json records workingTreeDirty: true", async () => {
    const { repoDir, commitSha, dbPath, repoId } = setupGitFixtureCopy("stale-dirty-base");
    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION, commitSha);
    const storage = createSQLiteStorage(dbPath);
    try {
      await storage.saveRepresentationGraph(
        { id: repoId, name: "diff-export-removal", path: repoDir, extractorVersion: CORE_EXTRACTOR_VERSION, commitSha },
        baseGraph
      );
    } finally {
      await storage.close();
    }

    writeFileSync(
      join(repoDir, ".chomp", "base_snapshot.json"),
      JSON.stringify({
        commitSha,
        analyzedAt: baseGraph.analyzedAt,
        extractorVersion: baseGraph.extractorVersion,
        workingTreeDirty: true,
        dirtyFiles: ["src/content/registry.ts"],
      }),
      "utf8"
    );

    const delta = await computeGraphDeltaWithShims(repoDir, dbPath, repoId);
    assert.equal(delta.baseStatus, "STALE");
    assert.ok(delta.stalenessReasons?.some((r) => r.code === "DIRTY_BASE_SNAPSHOT"));
    assert.deepEqual(delta.nodes, {});
    assert.deepEqual(delta.edges, {});
  });

  it("computes committed branch-to-branch deltas via computeGitRefDeltaWithShims without requiring a fresh graph.db", async () => {
    const { repoDir, dbPath } = setupGitFixtureCopy("branch-ref-delta");
    runGit(repoDir, ["branch", "-M", "main"]);
    const mainSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    runGit(repoDir, ["checkout", "-q", "-b", "feat/mcp-branch-diff"]);
    const registryPath = join(repoDir, "src/content/registry.ts");
    writeFileSync(
      registryPath,
      `${readFileSync(registryPath, "utf8")}\nexport function mcpAddedContract(): boolean { return true; }\n`,
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-q", "-m", "add mcpAddedContract"]);
    const featSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const delta = await computeGitRefDeltaWithShims(repoDir, {
      baseRef: "main",
      targetRef: "feat/mcp-branch-diff",
      dbPath,
    });
    assert.equal(delta.baseStatus, "FRESH");
    assert.equal(delta.baseRef, "main");
    assert.equal(delta.targetRef, "feat/mcp-branch-diff");
    assert.equal(delta.baseCommitSha, mainSha);
    assert.equal(delta.targetCommitSha, featSha);
    assert.equal(delta.isWorkingTreeSnapshot, false);
    const counts = summarizeStatuses(delta.nodes);
    assert.equal(counts.ADDED, 1);
    assert.equal(counts.REMOVED, 0);
  });

  it("formatCompactMcpDiff strips DEPLOYMENT_UNIT analyzedFiles bloat, external package import noise, and snippets while preserving contract diffs", () => {
    const rawDelta: any = {
      baseStatus: "FRESH",
      baseCommitSha: "aaa111",
      targetCommitSha: "bbb222",
      nodes: {
        du1: {
          status: "MODIFIED",
          base: {
            id: "du1",
            name: "Deployment Unit: web",
            type: "BOUNDARY",
            entityType: "DEPLOYMENT_UNIT",
            evidence: { filePath: "apps/web/package.json", lineNumber: 1 },
            metadata: { analyzedFiles: Array.from({ length: 200 }, (_, i) => `apps/web/src/f${i}.tsx`) },
          },
          target: {
            id: "du1",
            name: "Deployment Unit: web",
            type: "BOUNDARY",
            entityType: "DEPLOYMENT_UNIT",
            evidence: { filePath: "apps/web/package.json", lineNumber: 1 },
            metadata: { analyzedFiles: Array.from({ length: 201 }, (_, i) => `apps/web/src/f${i}.tsx`) },
          },
        },
        extReact: {
          status: "MODIFIED",
          base: {
            id: "extReact",
            name: "Package: react",
            type: "OPEN_CONNECTOR",
            entityType: "EXTERNAL_PACKAGE",
            evidence: Array.from({ length: 50 }, (_, i) => ({ filePath: `f${i}.tsx`, lineNumber: 1, snippet: "import React from 'react';" })),
          },
          target: {
            id: "extReact",
            name: "Package: react",
            type: "OPEN_CONNECTOR",
            entityType: "EXTERNAL_PACKAGE",
            evidence: Array.from({ length: 51 }, (_, i) => ({ filePath: `f${i}.tsx`, lineNumber: 1, snippet: "import React from 'react';" })),
          },
        },
        fnToolbar: {
          status: "ADDED",
          target: {
            id: "fnToolbar",
            name: "Component: FilterSummaryToolbar",
            type: "CONTRACT",
            entityType: "REACT_COMPONENT",
            evidence: { filePath: "packages/ui/src/cars/FilterSummaryToolbar.tsx", lineNumber: 12, snippet: "export function FilterSummaryToolbar() { ... }" },
          },
        },
        fnScreen: {
          status: "MODIFIED",
          base: {
            id: "fnScreen",
            name: "Component: VirtualizedListScreen",
            type: "CONTRACT",
            entityType: "REACT_COMPONENT",
            metadata: { inputTypes: ["void"], outputType: "JSX.Element" },
            evidence: { filePath: "packages/app/features/virtualized-list/screen.tsx", lineNumber: 20, snippet: "old body" },
          },
          target: {
            id: "fnScreen",
            name: "Component: VirtualizedListScreen",
            type: "CONTRACT",
            entityType: "REACT_COMPONENT",
            metadata: { inputTypes: ["FilterProps"], outputType: "JSX.Element" },
            evidence: { filePath: "packages/app/features/virtualized-list/screen.tsx", lineNumber: 22, snippet: "new body" },
          },
        },
      },
      edges: {
        eCrossPkg: {
          status: "ADDED",
          target: {
            id: "eCrossPkg",
            entityType: "RENDERS",
            name: "Renders: FilterSummaryToolbar",
            sourceId: "fnScreen",
            targetId: "fnToolbar",
            evidence: { filePath: "packages/app/features/virtualized-list/screen.tsx", lineNumber: 48, snippet: "<FilterSummaryToolbar />" },
          },
        },
        eHookNoise: {
          status: "ADDED",
          target: {
            id: "eHookNoise",
            entityType: "CALL",
            name: "Call: useState()",
            sourceId: "fnToolbar",
            targetId: "extReact",
            evidence: { filePath: "packages/ui/src/cars/FilterSummaryToolbar.tsx", lineNumber: 15, snippet: "useState('')" },
          },
        },
      },
    };

    const verboseJson = JSON.stringify(formatCompactMcpDiff(rawDelta, { verbose: true }));
    const compact = formatCompactMcpDiff(rawDelta);
    const compactJson = JSON.stringify(compact);

    assert.ok(compactJson.length < verboseJson.length * 0.15, `Expected >85% payload reduction, got ${compactJson.length} vs ${verboseJson.length}`);
    assert.equal(compactJson.includes("analyzedFiles"), false);
    assert.equal(compactJson.includes("snippet"), false);
    assert.equal("du1" in compact.nodes, false);
    assert.equal("extReact" in compact.nodes, false);
    assert.equal(compact.nodes.fnToolbar?.status, "ADDED");
    assert.equal(compact.nodes.fnToolbar?.file, "packages/ui/src/cars/FilterSummaryToolbar.tsx:12");
    assert.deepEqual(compact.nodes.fnScreen?.signatureChange, {
      from: "(void) => JSX.Element",
      to: "(FilterProps) => JSX.Element",
    });
    assert.equal("eCrossPkg" in compact.edges, true);
    assert.equal("eHookNoise" in compact.edges, false);
  });

  it("compacts chomp_get_nodes / chomp_get_edges payloads and avoids EXTERNAL_PACKAGE filePath leakage", () => {
    const sampleNodes = [
      {
        id: "duApp",
        name: "Deployment Unit: @acme/app",
        type: "BOUNDARY",
        entityType: "DEPLOYMENT_UNIT",
        evidence: { filePath: "packages/app" },
        metadata: {
          analyzedFiles: Array.from({ length: 40 }, (_, i) => `packages/app/file_${i}.tsx`),
        },
      },
      {
        id: "extReact",
        name: "Package: react",
        type: "OPEN_CONNECTOR",
        entityType: "EXTERNAL_PACKAGE",
        evidence: Array.from({ length: 25 }, (_, i) => ({
          filePath: `packages/app/comp_${i}.tsx`,
          lineNumber: 1,
          snippet: 'import React from "react";',
        })),
      },
      {
        id: "fnComp",
        name: "Exported Function: BigWidget",
        type: "CONTRACT",
        entityType: "EXPORTED_FUNCTION",
        parentBoundaryId: "duApp",
        evidence: {
          filePath: "packages/app/comp_0.tsx",
          lineNumber: 12,
          snippet: "export function BigWidget(props: BigWidgetProps) { ... }",
        },
        metadata: {
          bodyHash: "deadbeef",
          portValves: {
            tier: "syntactic",
            inputs: [
              {
                name: "props",
                type: "BigWidgetProps",
                fields: Array.from({ length: 30 }, (_, i) => ({
                  name: `prop_${i}`,
                  type: "string",
                  optional: true,
                })),
              },
            ],
            output: { type: "JSX.Element" },
          },
        },
      },
    ];

    const filteredByFile = filterNodesForMcp(
      { extractorVersion: "0.2.45", analyzedAt: "2026-11-28T00:00:00Z", nodes: sampleNodes as any, edges: [] },
      { filePath: "comp_0.tsx" },
    );
    assert.deepEqual(filteredByFile.map((n) => n.id), ["fnComp"]);

    const compactNodes = formatCompactMcpNodes(sampleNodes);
    const compactJson = JSON.stringify(compactNodes);
    const rawJson = JSON.stringify(sampleNodes);
    assert.ok(compactJson.length < rawJson.length * 0.25);
    assert.equal(compactJson.includes("analyzedFiles"), false);
    assert.equal(compactJson.includes("snippet"), false);
    assert.equal(compactJson.includes("prop_15"), false);
    assert.equal(compactNodes[0]?.metadata?.analyzedFileCount, 40);
    assert.equal(compactNodes[1]?.evidenceCount, 25);
    assert.equal(compactNodes[1]?.evidence?.length, 3);
    assert.deepEqual(compactNodes[2]?.metadata?.signature, {
      inputs: ["props: BigWidgetProps"],
      output: "JSX.Element",
    });

    const compactEdges = formatCompactMcpEdges([
      {
        id: "eBuiltin",
        name: "Call: items.map()",
        entityType: "DYNAMIC_OR_INFERRED",
        sourceId: "fnComp",
        evidence: { filePath: "packages/app/comp_0.tsx", lineNumber: 20, snippet: "items.map(...)" },
        metadata: { resolutionClass: "BUILTIN_OR_PLATFORM" },
      },
      {
        id: "eGap",
        name: "Call: unknownHelper()",
        entityType: "DYNAMIC_OR_INFERRED",
        sourceId: "fnComp",
        evidence: { filePath: "packages/app/comp_0.tsx", lineNumber: 22, snippet: "unknownHelper()" },
        metadata: { resolutionClass: "KNOWABLE_GAP", targetSymbol: "unknownHelper" },
      },
    ]);
    assert.equal(compactEdges.length, 1);
    assert.equal(compactEdges[0]?.id, "eGap");
    assert.equal("snippet" in (compactEdges[0]?.evidence ?? {}), false);

    // limit prioritizes executable CONTRACT and BOUNDARY over EXPORTED_TYPE and EXTERNAL_PACKAGE
    const mixedForLimit = [
      { id: "t1", name: "Type: Foo", type: "CONTRACT", entityType: "EXPORTED_TYPE" },
      { id: "ext1", name: "Package: zod", type: "OPEN_CONNECTOR", entityType: "EXTERNAL_PACKAGE" },
      { id: "fn1", name: "Exported Function: runApp", type: "CONTRACT", entityType: "EXPORTED_FUNCTION" },
      { id: "du1", name: "Deployment Unit: app", type: "BOUNDARY", entityType: "DEPLOYMENT_UNIT" },
    ];
    const limited = formatCompactMcpNodes(mixedForLimit, { limit: 2 });
    assert.deepEqual(limited.map((n) => n.id), ["fn1", "du1"]);
  });

  it("evaluates live dirty working tree and reports only newly introduced middlemen in architecturalGate", async () => {
    const repoDir = join(SCRATCH, "live-arch-gate");
    cpSync(FIXTURE_DIR, repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.email", "test@chomp.dev"]);
    runGit(repoDir, ["config", "user.name", "Chomp Test"]);

    // Seed a pre-existing pass-through wrapper in the committed base repo
    const srcDir = join(repoDir, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "legacyRelay.ts"),
      [
        'import { helper } from "./helper";',
        "export function legacyRelay(x: string) { return helper(x); }",
        "export function entryCaller() { return legacyRelay('hi'); }",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(srcDir, "helper.ts"),
      "export function helper(x: string) { return x.toUpperCase(); }\n",
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "chore: seed pre-existing wrapper"]);

    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    const dbDir = join(repoDir, ".chomp");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, "graph.db");
    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION, headSha);
    const storage = createSQLiteStorage(dbPath);
    try {
      await storage.saveRepresentationGraph(
        {
          id: "live-arch-gate",
          name: "live-arch-gate",
          path: repoDir,
          extractorVersion: CORE_EXTRACTOR_VERSION,
          commitSha: headSha,
        },
        baseGraph,
      );
    } finally {
      await storage.close();
    }

    // Dirty the working tree with a NEW pass-through wrapper
    writeFileSync(
      join(srcDir, "newWrapper.ts"),
      [
        'import { helper } from "./helper";',
        "export function newWrapper(x: string) { return helper(x); }",
        "export function secondCaller() { return newWrapper('yo'); }",
      ].join("\n"),
      "utf8",
    );

    const resolved = await resolveLiveAndBaseGraphsForMcp(repoDir, dbPath, "live-arch-gate", {
      needBaseGraph: true,
    });
    assert.equal(resolved.evaluatedSource, "WORKING_TREE");
    assert.ok(resolved.baseGraph);

    const gate = computeArchitecturalDiffGate(resolved.baseGraph!, resolved.targetGraph, {
      repoPath: repoDir,
    });
    assert.equal(gate.gateStatus, "WARN");
    assert.equal(gate.summary.newPassThroughWrapperCount, 1);
    assert.equal(gate.newPassThroughWrappers[0]?.middleman.label, "newWrapper");

    const delta = await computeGraphDeltaWithShims(repoDir, dbPath, "live-arch-gate");
    const compact = formatCompactMcpDiff(delta);
    assert.equal((compact as any).architecturalGate?.gateStatus, "WARN");
    assert.equal((compact as any).architecturalGate?.summary.newPassThroughWrapperCount, 1);
  });

  it("compacts chomp_audit_design_system by >85% while preserving pavedRoadBlueprint, semanticTokens, and verbose opt-in", () => {
    const tokenNames = Array.from({ length: 80 }, (_, i) => `--surface-${i}`);
    const syntheticReport: any = {
      plugin: { name: "design-system", version: "2.1.0", layer: "L1_DESIGN_SYSTEM", runId: "r1", overlaysPersisted: 25, durationMs: 42 },
      system: { mode: "adhere", modeReason: "tokens found", configPath: null, configWarnings: [], packages: [{ dir: "apps/web", name: "@acme/web", frontend: true, reason: "react" }], atomCatalog: ["Button", "Input"], tokenSources: ["globals.css"], tierSources: { config: 0, derived: 80, scoped: 0, "theme-bridge": 10 }, themesObserved: ["root", "dark"], primaryTokenFiles: ["globals.css"] },
      coverage: { unsupportedFiles: [], contrastUnresolved: [], tokensOutsideSystem: [], notes: [] },
      baseline: { exists: true, path: ".chomp/plugins/design-system/baseline.json" },
      summary: { bypassedAtomCount: 2, siblingAtomOverlapCount: 0, nestedInteractiveCount: 0, unextractedShapeCount: 0, parallelTwinGroupCount: 0, callSiteOverrideCount: 0, invariantViolationCount: 0, composabilityIssueCount: 0, structuralJsxCloneCount: 0, undefinedTokenCount: 1, undefinedCssClassCount: 0, unbackedSemanticTokenCount: 0, themeSymmetryIssueCount: 0, contrastFailureCount: 0 },
      routeComposition: Array.from({ length: 15 }, (_, i) => ({ routeId: `r${i}`, routeLabel: `/page-${i}`, tree: { children: Array.from({ length: 20 }, (_, j) => ({ id: `c_${i}_${j}`, filePath: "apps/web/comp.tsx" })) } })),
      atomicHierarchy: { tierCounts: { ATOM: 10 }, byTier: { ATOM: Array.from({ length: 25 }, (_, i) => ({ entityId: `a${i}`, label: `Atom${i}`, filePath: "apps/web/Atoms.tsx" })) } },
      alignmentAudit: {
        bypassedAtoms: [
          { atomTarget: "Button", bypassingComponent: "Toolbar", bypassingTier: "MOLECULE", filePath: "apps/web/Toolbar.tsx", lineNumber: 14, snippet: "<button className='raw'>Click</button>", recommendation: "Use <Button>" },
          { atomTarget: "Input", bypassingComponent: "Toolbar", bypassingTier: "MOLECULE", filePath: "apps/web/Toolbar.tsx", lineNumber: 19, snippet: "<input className='raw' />", recommendation: "Use <Input>" },
        ],
        siblingAtomOverlaps: [],
        nestedInteractive: [],
        unextractedShapes: [],
        parallelTwins: [],
        callSiteOverrides: [],
        propApiDrift: [],
        invariantViolations: [],
        composabilityIssues: [],
      },
      dryAudit: { structuralJsxClones: [], atomicConsolidation: [], duplicateCssTokens: [] },
      derivedTokens: [],
      agentExtendability: {
        overallScore: 92,
        grade: "A",
        evidenceNotes: [],
        measures: { tokenAdherence: 96, atomAdoption: 90, dryness: 92, encapsulation: 90 },
        pavedRoadBlueprint: {
          canonicalTokensByRole: { surfaces: ["--surface-0"], text: ["--text-primary"], borders: ["--border-default"], accents: ["--accent"], states: [] },
          reusableBuildingBlocks: [{ entityId: "btn1", label: "Button", atomicTier: "ATOM", filePath: "apps/web/Atoms.tsx", rendersInDegree: 18, propSignature: "ButtonProps" }],
          missingPrimitivesToExtract: [],
          extensionRules: ["Reuse <Button> and <Input> from Atoms.tsx"],
        },
      },
      tokenCatalog: {
        primitive: Array.from({ length: 120 }, (_, i) => `--gray-${i}`),
        semantic: tokenNames,
        component: Array.from({ length: 50 }, (_, i) => `--btn-slot-${i}`),
        themeBridge: ["--color-surface"],
      },
      tokenRegistry: [
        ...tokenNames.map((name, i) => ({
          name,
          tier: "semantic",
          declarations: [{ filePath: "globals.css", lineNumber: i + 1, selector: ":root", themeContext: "root", value: `#1122${String(i % 99).padStart(2, "0")}` }],
          valuesByTheme: {},
          usages: Array.from({ length: 15 }, (_, u) => ({ filePath: `comp_${u}.tsx`, lineNumber: u + 1, snippet: "color: var(--surface)" })),
          contrastPairs: Array.from({ length: 8 }, (_, p) => ({ pairId: `p${p}`, darkRatio: 7.2, passesAll: true })),
        })),
        {
          name: "--color-surface",
          tier: "semantic",
          declarations: [{ filePath: "globals.css", lineNumber: 200, selector: "@theme", themeContext: "theme-bridge", value: "var(--surface-0)" }],
          valuesByTheme: {},
          usages: [],
          contrastPairs: [],
        },
      ],
      atomicConsolidation: [
        {
          atomName: "Button",
          description: "Interactive button primitive",
          instanceCount: 20,
          adopterCount: 18,
          adoptionRate: 90,
          distinctFiles: ["Toolbar.tsx"],
          existingSharedComponent: { name: "Button", filePath: "apps/web/Atoms.tsx", lineNumber: 40 },
          instances: Array.from({ length: 20 }, (_, i) => ({ componentName: `Comp${i}`, filePath: `Comp${i}.tsx`, lineNumber: i + 1, snippet: "<button>...</button>" })),
          consolidationGuidance: "Import Button from Atoms.tsx",
        },
      ],
      diagnostics: {
        undefinedTokens: [{ name: "--missing-tok", occurrenceCount: 1, occurrences: [{ filePath: "Toolbar.tsx", lineNumber: 9, snippet: "var(--missing-tok)" }] }],
        undefinedCssClasses: [],
        duplicateTokens: [],
        unusedTokens: [],
        unbackedSemanticTokens: [],
        themeSymmetryIssues: [],
        typographyTuples: [],
        typographyRoleClusters: [],
        contextualStyleOverrides: [],
        contrastFailures: [],
        contrastAudits: Array.from({ length: 25 }, (_, i) => ({ pairId: `audit_${i}`, passesAll: true, dark: { fgHex: "#fff", bgHex: "#000", ratio: 21, passes: true } })),
        dynamicClassPrefixes: [],
        unusedCssSelectors: [],
        hardcodedCssLiteralCount: 0,
      },
      components: Array.from({ length: 25 }, (_, i) => ({
        entityId: `comp_${i}`,
        label: `Component${i}`,
        filePath: `apps/web/Component${i}.tsx`,
        atomicTier: "MOLECULE",
        uiKind: "interactive-control",
        stylingConventions: ["tailwind"],
        styleVector: { background: "var(--surface-0)", paddingX: "12px" },
        inboundCallSites: Array.from({ length: 12 }, (_, k) => ({ caller: `Parent${k}`, filePath: `Parent${k}.tsx`, lineNumber: k })),
        jsxCallSites: Array.from({ length: 12 }, (_, k) => ({ targetComponent: "Button", filePath: `Component${i}.tsx`, lineNumber: k, snippet: "<Button />" })),
        propContract: [{ name: "title", type: "string", required: true }],
        tokensConsumed: ["--surface-0"],
        renderedComponents: ["Button"],
        variantAxes: {},
        arbitraryTailwind: [],
        rawDomPrimitives: [],
        inlineStyleLiterals: [],
        health: { score: 95, status: "healthy" },
      })),
      recommendedHighlightNodeIds: ["comp_0"],
      agentGuidance: ["Reuse <Button>"],
    };

    const fullJson = JSON.stringify(formatCompactDesignSystemAudit(syntheticReport, { verbose: true }));
    const compact: any = formatCompactDesignSystemAudit(syntheticReport);
    const compactJson = JSON.stringify(compact);

    assert.ok(
      compactJson.length < fullJson.length * 0.15,
      `Expected >85% compaction, got ${compactJson.length} vs ${fullJson.length}`,
    );
    assert.equal("tokenRegistry" in compact, false);
    assert.equal("routeComposition" in compact, false);
    assert.equal("atomicHierarchy" in compact, false);
    assert.equal(compactJson.includes("contrastAudits"), false);
    assert.equal(compact.semanticTokens.length, 60);
    assert.equal(compact.semanticTokens[0]?.name, "--surface-0");
    assert.equal(compact.semanticTokens[0]?.value, "#112200");
    assert.equal(compact.agentExtendability.score, 92);
    assert.equal(
      compact.agentExtendability.pavedRoadBlueprint.reusableBuildingBlocks[0]?.label,
      "Button",
    );
    assert.equal(compact.components.length, 25);
    assert.equal("jsxCallSites" in (compact.components[0] ?? {}), false);
    assert.equal(compact.topIssuesSummary.bypassedAtoms?.count, 2);
    assert.equal(compact.topIssuesSummary.undefinedTokens?.count, 1);
    assert.equal("contrastFailures" in compact.topIssuesSummary, false);
  });

  it("does NOT flag argument-specializing helpers, multi-statement guards, test helpers, or cross-package facades as newPassThroughWrappers (0.2.46)", () => {
    const repoDir = join(SCRATCH, "middleman-specialization-gate");
    const utilsSrc = join(repoDir, "packages/utils/src");
    const uiSrc = join(repoDir, "packages/ui/src");
    mkdirSync(utilsSrc, { recursive: true });
    mkdirSync(uiSrc, { recursive: true });

    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(repoDir, "packages/utils/package.json"),
      JSON.stringify({ name: "@acme/utils", version: "1.0.0" }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(repoDir, "packages/ui/package.json"),
      JSON.stringify(
        { name: "@acme/ui", version: "1.0.0", dependencies: { "@acme/utils": "workspace:*" } },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(utilsSrc, "number.ts"),
      [
        "export function formatCurrency(value: number, opts?: { currency?: string; decimals?: number }) {",
        "  return `${opts?.currency ?? '$'}${value.toFixed(opts?.decimals ?? 2)}`;",
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(uiSrc, "number.ts"),
      [
        "export function formatNumber(n: number) {",
        "  return String(n);",
        "}",
        "export function renderPriceCard(n: number) {",
        "  return formatNumber(n);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION);

    // Add: (a) option-specializing helper, (b) null-guard helper, (c) unit test helper,
    // and (d) refactor existing @acme/ui#formatNumber into a backward-compatible cross-package facade
    writeFileSync(
      join(utilsSrc, "number.ts"),
      [
        "export function formatCurrency(value: number, opts?: { currency?: string; decimals?: number }) {",
        "  return `${opts?.currency ?? '$'}${value.toFixed(opts?.decimals ?? 2)}`;",
        "}",
        "export function formatCarPrice(price: number) {",
        "  return formatCurrency(price, { currency: 'USD', decimals: 0 });",
        "}",
        "export function formatSafePrice(price?: number | null) {",
        "  if (price == null) return '—';",
        "  return formatCurrency(price);",
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(utilsSrc, "number.test.ts"),
      [
        'import { formatCarPrice, formatSafePrice } from "./number";',
        "export function callCarPriceForTest(n: number) { return formatCarPrice(n); }",
        "export function runSuite() { return callCarPriceForTest(100) + formatSafePrice(null); }",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(uiSrc, "number.ts"),
      [
        'import { formatCarPrice } from "../../utils/src/number";',
        "export function formatNumber(n: number) {",
        "  return formatCarPrice(n);",
        "}",
        "export function renderPriceCard(n: number) {",
        "  return formatNumber(n);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const targetGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION);
    const gate = computeArchitecturalDiffGate(baseGraph, targetGraph, {
      repoPath: repoDir,
      isTargetOnDisk: true,
    });

    assert.equal(gate.summary.newPassThroughWrapperCount, 0);
    assert.equal(gate.summary.newBoundaryViolationCount, 0);
    assert.equal(gate.gateStatus, "PASS");
  });

  it("supports batched searchTerms[] and filePaths[] in filterNodesForMcp and excludes NODE_BUILTIN leakage (0.2.46)", () => {
    const syntheticGraph: any = {
      extractorVersion: CORE_EXTRACTOR_VERSION,
      analyzedAt: new Date().toISOString(),
      nodes: [
        {
          id: "n-pull",
          name: "Exported Function: pullSyncBatch",
          type: "CONTRACT",
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          evidence: { filePath: "packages/client/src/pull.ts", lineNumber: 10 },
        },
        {
          id: "n-push",
          name: "Exported Function: pushSyncBatch",
          type: "CONTRACT",
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          evidence: { filePath: "packages/client/src/push.ts", lineNumber: 20 },
        },
        {
          id: "n-builtin",
          name: "Package: node:child_process",
          type: "OPEN_CONNECTOR",
          entityType: "NODE_BUILTIN",
          patternId: "boundary.external-import",
          evidence: [{ filePath: "packages/client/src/pull.ts", lineNumber: 1 }],
        },
      ],
      edges: [],
    };

    const byBatchTerms = filterNodesForMcp(syntheticGraph, {
      searchTerms: ["pullSyncBatch", "pushSyncBatch"],
    });
    assert.deepEqual(
      byBatchTerms.map((n) => n.id),
      ["n-pull", "n-push"],
    );

    const byBatchPaths = filterNodesForMcp(syntheticGraph, {
      filePaths: ["src/pull.ts", "src/push.ts"],
    });
    assert.deepEqual(
      byBatchPaths.map((n) => n.id),
      ["n-pull", "n-push"],
      "NODE_BUILTIN connectors must not leak into filePath/filePaths contract queries",
    );
  });

  it("strips *.test.ts diff noise and emits top-level gateStatus in formatCompactMcpDiff (0.2.46)", () => {
    const rawDelta: any = {
      baseStatus: "FRESH",
      baseCommitSha: "aaa1111",
      headCommitSha: "aaa1111",
      gateStatus: "PASS",
      architecturalGate: {
        gateStatus: "PASS",
        summary: {
          newPassThroughWrapperCount: 0,
          newDuplicateFlowCount: 0,
          newDuplicateSymbolCount: 0,
          newBoundaryViolationCount: 0,
          newCycleCount: 0,
        },
        newPassThroughWrappers: [],
        newDuplicateFlows: [],
        newDuplicateSymbols: [],
        newBoundaryViolations: [],
        newCycles: { packageCycles: [], contractCycles: [] },
      },
      nodes: {
        prodFn: {
          status: "ADDED",
          target: {
            id: "prodFn",
            name: "Exported Function: formatPrice",
            type: "CONTRACT",
            entityType: "EXPORTED_FUNCTION",
            evidence: { filePath: "packages/utils/src/number.ts", lineNumber: 5 },
          },
        },
        testCall: {
          status: "ADDED",
          target: {
            id: "testCall",
            name: "Call: x.toLocaleString()",
            type: "OPEN_CONNECTOR",
            entityType: "EXTERNAL_CALL",
            evidence: { filePath: "packages/utils/src/number.test.ts", lineNumber: 18 },
          },
        },
      },
      edges: {
        testEdge: {
          status: "ADDED",
          target: {
            id: "testEdge",
            name: "Call: formatPrice()",
            entityType: "CALL",
            sourceId: "testSuite",
            targetId: "prodFn",
            evidence: { filePath: "packages/utils/src/number.test.ts", lineNumber: 12 },
          },
        },
      },
    };

    const compact: any = formatCompactMcpDiff(rawDelta);
    assert.equal(compact.gateStatus, "PASS");
    assert.ok("prodFn" in compact.nodes);
    assert.equal("testCall" in compact.nodes, false);
    assert.equal("testEdge" in compact.edges, false);
    assert.equal(compact.summary.omittedNoise.testFileNodes, 1);
    assert.equal(compact.summary.omittedNoise.testFileEdges, 1);
  });

  it("flags shared UI -> backend API upward imports as BOUNDARY-UPWARD-LAYER-CALL while allowing shared foundation @acme/utils (0.2.46)", () => {
    const mkNode = (
      id: string,
      name: string,
      type: "BOUNDARY" | "CONTRACT",
      entityType: string,
      filePath: string,
      parentBoundaryId?: string,
    ): any => ({
      id,
      name,
      type,
      entityType,
      patternId: "test",
      scope: "USER",
      ...(parentBoundaryId ? { parentBoundaryId } : {}),
      evidence: { filePath, lineNumber: 1 },
    });

    const baseGraph: any = {
      extractorVersion: CORE_EXTRACTOR_VERSION,
      analyzedAt: new Date().toISOString(),
      nodes: [
        mkNode("du-api", "Deployment Unit: @acme/api", "BOUNDARY", "DEPLOYMENT_UNIT", "packages/api"),
        mkNode("du-ui", "Deployment Unit: @acme/ui", "BOUNDARY", "DEPLOYMENT_UNIT", "packages/ui"),
        mkNode("ep-cars", "API Endpoint: cars.list", "CONTRACT", "API_ENDPOINT", "packages/api/src/routes/cars.ts", "du-api"),
        mkNode("ui-card", "Exported Function: CarListItem", "CONTRACT", "EXPORTED_FUNCTION", "packages/ui/src/CarListItem.tsx", "du-ui"),
      ],
      edges: [],
    };

    // Case 1: Bad — @acme/ui imports formatPrice upward from backend @acme/api
    const badTargetGraph: any = {
      ...baseGraph,
      nodes: [
        ...baseGraph.nodes,
        mkNode("api-fmt", "Exported Function: formatPrice", "CONTRACT", "EXPORTED_FUNCTION", "packages/api/src/index.ts", "du-api"),
      ],
      edges: [
        {
          id: "e-ui-api",
          name: "Call: formatPrice()",
          type: "RELATIONSHIP",
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "ui-card",
          targetId: "api-fmt",
          status: "DETERMINISTIC",
          confidence: "HIGH",
          scope: "USER",
          evidence: { filePath: "packages/ui/src/CarListItem.tsx", lineNumber: 8 },
        },
      ],
    };

    const badGate = computeArchitecturalDiffGate(baseGraph, badTargetGraph);
    assert.equal(badGate.gateStatus, "WARN");
    assert.equal(badGate.summary.newBoundaryViolationCount, 1);
    assert.equal(badGate.newBoundaryViolations[0]?.ruleId, "BOUNDARY-UPWARD-LAYER-CALL");

    // Case 2: Clean — extract @acme/utils foundation package and have both @acme/api and @acme/ui depend downward on it
    const cleanTargetGraph: any = {
      ...baseGraph,
      nodes: [
        ...baseGraph.nodes,
        mkNode("du-utils", "Deployment Unit: @acme/utils", "BOUNDARY", "DEPLOYMENT_UNIT", "packages/utils"),
        mkNode("utils-fmt", "Exported Function: formatPrice", "CONTRACT", "EXPORTED_FUNCTION", "packages/utils/src/index.ts", "du-utils"),
      ],
      edges: [
        {
          id: "e-ui-utils",
          name: "Call: formatPrice()",
          type: "RELATIONSHIP",
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "ui-card",
          targetId: "utils-fmt",
          status: "DETERMINISTIC",
          confidence: "HIGH",
          scope: "USER",
          evidence: { filePath: "packages/ui/src/CarListItem.tsx", lineNumber: 8 },
        },
        {
          id: "e-api-utils",
          name: "Call: formatPrice()",
          type: "RELATIONSHIP",
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "ep-cars",
          targetId: "utils-fmt",
          status: "DETERMINISTIC",
          confidence: "HIGH",
          scope: "USER",
          evidence: { filePath: "packages/api/src/routes/cars.ts", lineNumber: 12 },
        },
      ],
    };

    const cleanGate = computeArchitecturalDiffGate(baseGraph, cleanTargetGraph);
    assert.equal(cleanGate.summary.newBoundaryViolationCount, 0);
    assert.equal(cleanGate.gateStatus, "PASS");
  });

  it("pins resolveActiveMcpRepo strictly to explicit launch repoPath and workspace CWD without cross-session hijack (Bug 4)", () => {
    const repoA = join(SCRATCH, "session-repo-a");
    const repoB = join(SCRATCH, "session-repo-b");
    mkdirSync(join(repoA, ".chomp"), { recursive: true });
    mkdirSync(join(repoB, ".chomp"), { recursive: true });

    const resolvedA = resolveActiveMcpRepo(repoA, { pinned: true });
    const resolvedB = resolveActiveMcpRepo(repoB, { pinned: true });
    const resolvedImplicitWorkspace = resolveActiveMcpRepo(repoA);

    assert.equal(resolvedA.repoPath, resolve(repoA));
    assert.equal(resolvedB.repoPath, resolve(repoB));
    assert.equal(resolvedImplicitWorkspace.repoPath, resolve(repoA));
    assert.notEqual(resolvedA.repoPath, resolvedB.repoPath);
  });

  it("caps default chomp_get_diff and chomp_get_conventions payloads under 15,000 chars with gateStatus first (Bug 5)", () => {
    const hugeNodes: Record<string, any> = {};
    const hugeEdges: Record<string, any> = {};
    for (let i = 0; i < 120; i++) {
      const nid = `fn_${i}`;
      hugeNodes[nid] = {
        status: "ADDED",
        target: {
          id: nid,
          name: `Exported Function: processSpecimenPipelineStage_${i}`,
          type: "CONTRACT",
          entityType: "EXPORTED_FUNCTION",
          metadata: {
            inputTypes: ["SpecimenInputPayload", "StageOptionsConfig"],
            outputType: "Promise<StageResultEnvelope>",
          },
          evidence: {
            filePath: `packages/pipeline/src/stages/stage_${i}.ts`,
            lineNumber: 24,
          },
        },
      };
      hugeEdges[`edge_${i}`] = {
        status: "ADDED",
        target: {
          id: `edge_${i}`,
          entityType: "CALL",
          name: `Call: processSpecimenPipelineStage_${i}()`,
          sourceId: "fn_0",
          targetId: nid,
          evidence: {
            filePath: `packages/pipeline/src/orchestrator_${i}.ts`,
            lineNumber: 42,
          },
        },
      };
    }

    const hugeDelta: any = {
      baseStatus: "FRESH",
      baseRef: "main",
      targetRef: "WORKING_TREE",
      baseCommitSha: "111111111111",
      headCommitSha: "222222222222",
      gateStatus: "WARN",
      architecturalGate: {
        gateStatus: "WARN",
        summary: {
          newPassThroughWrapperCount: 0,
          newDuplicateFlowCount: 15,
          newDuplicateSymbolCount: 12,
          newBoundaryViolationCount: 1,
          newCycleCount: 0,
        },
        newPassThroughWrappers: [],
        newDuplicateFlows: [],
        newDuplicateSymbols: Array.from({ length: 12 }, (_, i) => ({
          symbolName: `helper_${i}`,
          instanceCount: 20,
          crossPackage: true,
          instances: Array.from({ length: 20 }, (__, j) => ({
            id: `dup_${i}_${j}`,
            label: `helper_${i}`,
            packageName: `pkg_${j}`,
            filePath: `packages/pkg_${j}/src/helper.ts`,
          })),
          consolidationGuidance: "Consolidate into shared package.",
        })),
        newBoundaryViolations: [
          {
            ruleId: "BOUNDARY-UPWARD-LAYER-CALL",
            severity: "VIOLATION",
            sourcePackage: "ui",
            targetPackage: "api",
            description: "ui imports api",
            evidence: [],
          },
        ],
        newCycles: { packageCycles: [], contractCycles: [] },
      },
      nodes: hugeNodes,
      edges: hugeEdges,
    };

    const compactDiff = formatCompactMcpDiff(hugeDelta);
    const compactDiffJson = JSON.stringify(compactDiff, null, 2);
    assert.ok(
      compactDiffJson.length < 15_000,
      `Expected compact diff < 15,000 chars, got ${compactDiffJson.length}`,
    );
    const topKeys = Object.keys(compactDiff);
    assert.equal(topKeys[0], "gateStatus", "gateStatus must be the very first key");
    assert.equal(topKeys[1], "architecturalGate", "architecturalGate must immediately follow gateStatus");
    assert.ok("omittedNoise" in compactDiff.summary);
    assert.ok(compactDiff.summary.omittedNoise.truncatedNodes > 0);
    assert.ok(compactDiff.summary.omittedNoise.truncatedEdges > 0);

    // Conventions payload on full-stack monorepo stays < 15,000 chars by default
    const rawConv = getConventionsReference({
      repoPath: REPO_ROOT,
      includeSchema: false,
    });
    const compactConv = formatCompactConventionsReference(rawConv, {
      hasExplicitFilter: false,
      includeSchema: false,
    });
    const compactConvJson = JSON.stringify(compactConv, null, 2);
    assert.ok(
      compactConvJson.length < 15_000,
      `Expected compact chomp_get_conventions < 15,000 chars, got ${compactConvJson.length}`,
    );
    const verboseConv = formatCompactConventionsReference(rawConv, { verbose: true });
    assert.ok(JSON.stringify(verboseConv, null, 2).length > compactConvJson.length);
  });

  it("enforces categorical gate precision: excludes SVG/<g role='button'>, semantic <dl>, role='status', test-support/, multi-statement fileToSpecimen, and honors auditable @chomp-allow waivers (Bug 7)", async () => {
    // Reason-less waivers are rejected so agents cannot silently suppress checks without explanation
    assert.equal(parseInlineWaiversFromText("// @chomp-allow raw-primitive:   ").length, 0);
    assert.equal(
      parseInlineWaiversFromText("// @chomp-allow raw-primitive: Native canvas focus handle").length,
      1,
    );

    const repoDir = join(SCRATCH, "kiroween-gate-precision");
    const uiSrc = join(repoDir, "packages/ui/src");
    const webSrc = join(repoDir, "apps/web/src");
    mkdirSync(join(uiSrc, "test-support"), { recursive: true });
    mkdirSync(join(webSrc, "test-support"), { recursive: true });

    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "rv-mono", private: true, workspaces: ["packages/*", "apps/*"] }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(repoDir, "chomp.config.json"),
      JSON.stringify(
        {
          allow: [
            {
              rule: "duplicate-symbol",
              symbol: "createThemeFixture",
              reason: "Intentional per-app fixture factory",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(repoDir, "packages/ui/package.json"),
      JSON.stringify({ name: "@rv/ui", version: "0.1.0", dependencies: { react: "^19.0.0" } }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(repoDir, "apps/web/package.json"),
      JSON.stringify(
        {
          name: "@rv/web",
          version: "0.1.0",
          dependencies: { react: "^19.0.0", "@rv/ui": "workspace:*" },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(uiSrc, "tokens.css"),
      ":root { --bg-canvas: #0d1017; --fg-primary: #f3f5f8; }\n.rv-panel { background: var(--bg-canvas); color: var(--fg-primary); }\n",
      "utf8",
    );
    writeFileSync(
      join(uiSrc, "Button.tsx"),
      [
        'import * as React from "react";',
        "export function Button(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {",
        '  return <button className="rv-panel" {...props} />;',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(uiSrc, "palette.ts"),
      "export function extractPaletteFromPixels(bytes: Uint8Array): string[] { return bytes.length ? ['#ffffff'] : []; }\n",
      "utf8",
    );

    // Pin initial base graph & design-system baseline
    const baseGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION);
    const baselinePath = join(repoDir, ".chomp/plugins/design-system/baseline.json");
    const initAudit = await auditDesignSystem({
      repoPath: repoDir,
      graph: baseGraph,
      persistOverlays: false,
      setBaseline: true,
      baselinePath,
    });
    assert.equal(initAudit.baseline.written, true);

    // Now add all the Kiroween false-positive triggers + auditable @chomp-allow waivers:
    // 1. SVG `<g role="button">` + `<circle>` + `<dl>` (no DescriptionList atom) + `<div role="status">` + `<div role="button">`
    //    + a waived `<button>` (`@chomp-allow raw-primitive: ...`)
    writeFileSync(
      join(webSrc, "ColorWheel.tsx"),
      [
        'import * as React from "react";',
        "export function ColorWheel({ hex, onSelect }: { hex: string; onSelect: (h: string) => void }) {",
        "  return (",
        '    <div className="rv-panel">',
        "      <svg viewBox=\"0 0 100 100\">",
        '        <g role="button" tabIndex={0} onClick={() => onSelect(hex)}>',
        "          <circle cx={50} cy={50} r={40} />",
        "        </g>",
        "      </svg>",
        '      <div role="button" tabIndex={0} onClick={() => onSelect(hex)}>{hex}</div>',
        '      <div role="status">{hex}</div>',
        "      <dl><dt>HEX</dt><dd>{hex}</dd></dl>",
        "      <dl><dt>RGB</dt><dd>255,255,255</dd></dl>",
        "      <dl><dt>HSL</dt><dd>0,0%,100%</dd></dl>",
        "      {/* @chomp-allow raw-primitive: Native fullscreen trigger requires raw button ref */}",
        "      <button type=\"button\" onClick={() => onSelect(hex)}>Fullscreen</button>",
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    // 2. Duplicate `renderWithTokens` in `test-support/` across both packages + `createThemeFixture` allowed via chomp.config.json#allow
    writeFileSync(
      join(uiSrc, "test-support/renderWithTokens.tsx"),
      "export function renderWithTokens(node: unknown) { return node; }\n",
      "utf8",
    );
    writeFileSync(
      join(webSrc, "test-support/renderWithTokens.tsx"),
      "export function renderWithTokens(node: unknown) { return node; }\n",
      "utf8",
    );
    writeFileSync(
      join(uiSrc, "themeFixture.ts"),
      "export function createThemeFixture() { return 'dark'; }\n",
      "utf8",
    );
    writeFileSync(
      join(webSrc, "themeFixture.ts"),
      "export function createThemeFixture() { return 'light'; }\n",
      "utf8",
    );

    // 3. Multi-statement async `fileToSpecimen` calling `extractPaletteFromPixels` + waived 1-line alias + parallel duplicate story sequence
    writeFileSync(
      join(webSrc, "specimenLoader.ts"),
      [
        'import { extractPaletteFromPixels } from "../../packages/ui/src/palette";',
        "export async function fileToSpecimen(file: File) {",
        "  const buf = await file.arrayBuffer();",
        "  const bytes = new Uint8Array(buf);",
        "  return extractPaletteFromPixels(bytes);",
        "}",
        "// @chomp-allow pass-through: Backwards-compatible public alias",
        "export function legacyExtractAlias(bytes: Uint8Array) {",
        "  return extractPaletteFromPixels(bytes);",
        "}",
        "export async function loadFirstSpecimen(f: File) {",
        "  const p = await fileToSpecimen(f);",
        "  return legacyExtractAlias(new Uint8Array(p.length));",
        "}",
        "export async function loadSecondSpecimen(f: File) {",
        "  const p = await fileToSpecimen(f);",
        "  return legacyExtractAlias(new Uint8Array(p.length));",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const targetGraph = analyzeTarget(repoDir, CORE_EXTRACTOR_VERSION);
    const archGate = computeArchitecturalDiffGate(baseGraph, targetGraph, {
      repoPath: repoDir,
      isTargetOnDisk: true,
    });

    assert.equal(
      archGate.summary.newPassThroughWrapperCount,
      0,
      "Multi-statement fileToSpecimen and @chomp-allow waived alias must NOT trigger newPassThroughWrappers",
    );
    assert.equal(
      archGate.summary.newDuplicateSymbolCount,
      0,
      "test-support/renderWithTokens and chomp.config.json#allow symbol must NOT trigger newDuplicateSymbols",
    );
    assert.ok(
      archGate.summary.newDuplicateFlowCount >= 1,
      "Parallel loadFirstSpecimen/loadSecondSpecimen detected as advisory duplicate flow",
    );
    assert.equal(
      archGate.gateStatus,
      "PASS",
      "Advisory duplicateStorySequences must NOT flip architecturalGate to WARN",
    );
    assert.ok(
      Array.isArray(archGate.advisories) &&
        archGate.advisories.some((a) => a.kind === "duplicateStorySequence"),
    );
    assert.ok(
      Array.isArray(archGate.waivedFindings) && archGate.waivedFindings.length >= 2,
      "Auditable waivers are recorded in waivedFindings",
    );

    const dsDiff = await diffDesignSystem({
      repoPath: repoDir,
      graph: targetGraph,
      baselinePath,
    });
    assert.equal(
      dsDiff.gateStatus,
      "PASS",
      `Expected PASS for SVG <g role='button'>, <dl>, <div role='status'>, <div role='button'>, and waived <button>, got: ${JSON.stringify(dsDiff.newIssues)}`,
    );
    assert.equal(dsDiff.summary.newRawPrimitiveCount, 0);
    assert.ok(
      Array.isArray(dsDiff.advisories) &&
        dsDiff.advisories.some((a) => a.kind === "bypassedAtomAdvisory"),
      "Contextual <dl> / role='button' candidates surface in non-blocking advisories[]",
    );
    assert.ok(
      Array.isArray(dsDiff.waivedFindings) &&
        dsDiff.waivedFindings.some((w) => w.rule === "raw-primitive"),
    );
  });
});
