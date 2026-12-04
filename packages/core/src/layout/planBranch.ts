/**
 * @fileoverview Pure branch-scoping rules for Chomp Planning Mode (`plan/*`).
 *
 * Planned architectural state (`metadata.planned`, dashed Blueprint rendering, and
 * `PLANNED` health/design-system exclusions) is strictly reserved for `plan/*`
 * branches (and standalone non-git test fixtures where `branchName` is undefined),
 * ensuring implementation branches (`feat/*`, `main`) never inherit stuck muted
 * blueprint state while Branch Comparison (`plan/<slug>` vs. `feat/<slug>`)
 * preserves full Plan-vs-Reality diff fidelity.
 */

import type { RepresentationGraph, StructuralNode } from "../types/index.js";

const PLAN_BRANCH_RE =
  /^(?:refs\/heads\/)?(?:remotes\/[^/]+\/)?(?:chomp\/)?plan\/.+/i;

/**
 * Returns `true` strictly when `branchName` is a planning branch (`plan/<slug>`
 * or `chomp/plan/<slug>`, including `refs/heads/...` and remote ref prefixes).
 *
 * @param branchName Git branch or ref name to inspect.
 * @returns Whether `planned` blueprint state is active on this branch.
 *
 * @example
 * isPlanBranchName("plan/core-engine") // => true
 * isPlanBranchName("feat/core-engine") // => false
 */
export function isPlanBranchName(branchName?: string | null): boolean {
  if (!branchName) return false;
  const trimmed = branchName.trim();
  if (!trimmed || trimmed === "HEAD") return false;
  return PLAN_BRANCH_RE.test(trimmed);
}

function stripNodePlannedMetadata(node: StructuralNode): StructuralNode {
  const meta = node.metadata;
  if (!meta || (meta.planned === undefined && meta.planSummary === undefined)) {
    return node;
  }
  const { planned: _planned, planSummary: _planSummary, ...rest } = meta;
  const hasRemainingKeys = Object.keys(rest).length > 0;
  if (!hasRemainingKeys) {
    const { metadata: _m, ...nodeWithoutMeta } = node;
    return nodeWithoutMeta;
  }
  return {
    ...node,
    metadata: rest,
  };
}

/**
 * Projects a `RepresentationGraph`'s `planned` metadata for a specific git branch or ref:
 * - If `branchOrRef` is `undefined` (standalone non-git directory/fixture), returns `graph` unchanged.
 * - If `isPlanBranchName(branchOrRef)` is `true` (`plan/*`), preserves `planned: true` metadata.
 * - Otherwise (`feat/*`, `main`, commit SHA, etc.), strips `planned` and `planSummary`
 *   while preserving `@spec` (`planSpecPath`), `workspaceDependencies`, and Port Valves.
 *
 * @param graph Extracted structural representation graph.
 * @param branchOrRef Active git branch or ref name.
 * @returns Branch-scoped `RepresentationGraph`.
 */
export function scopeGraphPlannedStateForBranch(
  graph: RepresentationGraph,
  branchOrRef?: string | null,
): RepresentationGraph {
  if (branchOrRef === undefined || branchOrRef === null) {
    return graph;
  }
  const cleanRef = branchOrRef.trim();
  if (!cleanRef) {
    return graph;
  }
  if (isPlanBranchName(cleanRef)) {
    return graph.branchName === cleanRef
      ? graph
      : { ...graph, branchName: cleanRef };
  }

  let mutated = false;
  const nextNodes = graph.nodes.map((node) => {
    const stripped = stripNodePlannedMetadata(node);
    if (stripped !== node) mutated = true;
    return stripped;
  });

  if (!mutated && graph.branchName === cleanRef) {
    return graph;
  }

  return {
    ...graph,
    branchName: cleanRef,
    nodes: mutated ? nextNodes : graph.nodes,
  };
}
