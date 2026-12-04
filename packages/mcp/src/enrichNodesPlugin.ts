/**
 * packages/mcp/src/enrichNodesPlugin.ts
 *
 * Node Enrichment Plugin (`L1_SEMANTIC` / `source: 'enrich-nodes'`)
 * Enforces [PAT-DB-03], [PAT-DB-05], [PAT-MCP-08], [PAT-VIS-24], [PAT-VIS-25], [PAT-VIS-26], [PAT-VIS-36].
 *
 * Synthesizes Plugin Presentation Contract v1 (`payload.presentation`) for Layer 1 semantic
 * enrichments (`chomp_enrich_nodes` / `AI_HYPOTHESIS` rows in `entity_overlays`) without ever
 * overwriting or pruning the underlying `AI_HYPOTHESIS` rows:
 *   - Scoped strictly to `PackageInspectorDrawer` (`inspectorScopes: ["package"]`) because node-level
 *     semantic labels and summaries write directly to the node's primary title, alias, and description.
 *   - Surfaces a clean HUD status dot (no canvas Spotlight views) with un-enriched node count, concise
 *     value description, and copyable agent prompt instructions.
 *   - Renders a streamlined 3-metric Package Inspector card (`Coverage`, `Enriched`, `Stale`) with
 *     skimmable click-through line items.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  PLUGIN_PRESENTATION_PAYLOAD_KEY,
  PLUGIN_PRESENTATION_VERSION,
  capForPresentation,
  type PluginPresentation,
  type PresentationListItem,
  type PresentationSection,
  type PresentationTone,
  type RepresentationGraph,
  type StructuralNode,
} from "@getchomp/core";
import type { EntityOverlayInput, EntityOverlayRecord } from "@getchomp/db";
import { packageMatchesFilter } from "./intelligence.js";
import type {
  ChompPlugin,
  ChompPluginContext,
} from "./pluginRunner.js";

export const ENRICH_NODES_PLUGIN_NAME = "enrich-nodes" as const;
export const SEMANTIC_OVERLAY_LAYER = "L1_SEMANTIC" as const;
export const SEMANTIC_PRODUCER_SOURCE = "chomp_enrich_nodes" as const;
export const SEMANTIC_SIDECAR_FILENAME = "semantic.json" as const;
export const SEMANTIC_SIDECAR_FILE_REL = ".chomp/plugins/enrich-nodes/semantic.json" as const;

export interface SemanticSidecarEntry {
  domain?: string;
  humanLabel?: string;
  summary?: string;
  rationale?: string;
  bodyHash?: string | null;
  updatedAt?: string;
}

export interface SemanticSidecarFile {
  schemaVersion: 1;
  domains: string[];
  nodes: Record<string, SemanticSidecarEntry>;
}

const ENRICH_HUD_DESCRIPTION =
  "Adds plain-English names and summaries that flag themselves when code changes.";

interface AggregatedNodeEnrichment {
  entityId: string;
  domain?: string;
  humanLabel?: string;
  summary?: string;
  rationale?: string;
  bodyHash: string | null;
  stale: boolean;
  staleReason?: "bodyHash_drift" | "marked_stale";
  producerSources: string[];
  updatedAt?: string;
}

function stripNodePrefix(name: string): string {
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1).trim() : name.trim();
}

function getPrimaryEvidenceRecord(node: StructuralNode): {
  filePath?: string;
  lineNumber?: number;
  snippet?: string;
} {
  const ev = node.evidence;
  if (!ev) return {};
  if (Array.isArray(ev)) {
    const first = ev.find((r) => Boolean(r?.filePath)) ?? ev[0];
    return {
      filePath: first?.filePath,
      lineNumber: first?.lineNumber,
      snippet: first?.snippet,
    };
  }
  return {
    filePath: ev.filePath,
    lineNumber: ev.lineNumber,
    snippet: ev.snippet,
  };
}

function normalizeSemanticEntry(raw: unknown): SemanticSidecarEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const domain = typeof r.domain === "string" && r.domain.trim() ? r.domain.trim() : undefined;
  const humanLabel =
    typeof r.humanLabel === "string" && r.humanLabel.trim() ? r.humanLabel.trim() : undefined;
  const summary = typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined;
  const rationale =
    typeof r.rationale === "string" && r.rationale.trim() ? r.rationale.trim() : undefined;
  if (!domain && !humanLabel && !summary && !rationale) return null;
  const bodyHash =
    typeof r.bodyHash === "string" && r.bodyHash.trim()
      ? r.bodyHash.trim()
      : r.bodyHash === null
        ? null
        : undefined;
  const updatedAt =
    typeof r.updatedAt === "string" && r.updatedAt.trim() ? r.updatedAt.trim() : undefined;
  return {
    ...(domain ? { domain } : {}),
    ...(humanLabel ? { humanLabel } : {}),
    ...(summary ? { summary } : {}),
    ...(rationale ? { rationale } : {}),
    ...(bodyHash !== undefined ? { bodyHash } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function parseSemanticSidecar(rawText: string | null): SemanticSidecarFile {
  if (!rawText || !rawText.trim()) {
    return { schemaVersion: 1, domains: [], nodes: {} };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { schemaVersion: 1, domains: [], nodes: {} };
    }
    const nodes: Record<string, SemanticSidecarEntry> = {};
    const domainSet = new Set<string>();
    if (Array.isArray((parsed as any).domains)) {
      for (const d of (parsed as any).domains) {
        if (typeof d === "string" && d.trim()) domainSet.add(d.trim());
      }
    }
    const rawNodes = (parsed as any).nodes;
    if (rawNodes && typeof rawNodes === "object" && !Array.isArray(rawNodes)) {
      for (const [nodeId, rawEntry] of Object.entries(rawNodes)) {
        if (!nodeId.trim()) continue;
        const normalized = normalizeSemanticEntry(rawEntry);
        if (!normalized) continue;
        nodes[nodeId.trim()] = normalized;
        if (normalized.domain) domainSet.add(normalized.domain);
      }
    }
    return {
      schemaVersion: 1,
      domains: [...domainSet].sort((a, b) => a.localeCompare(b)),
      nodes,
    };
  } catch {
    return { schemaVersion: 1, domains: [], nodes: {} };
  }
}

export function serializeSemanticSidecar(sidecar: SemanticSidecarFile): string {
  const domainSet = new Set<string>(
    (sidecar.domains ?? []).map((d) => d.trim()).filter(Boolean)
  );
  const sortedNodes: Record<string, SemanticSidecarEntry> = {};
  for (const key of Object.keys(sidecar.nodes).sort((a, b) => a.localeCompare(b))) {
    const normalized = normalizeSemanticEntry(sidecar.nodes[key]);
    if (!normalized) continue;
    sortedNodes[key] = normalized;
    if (normalized.domain) domainSet.add(normalized.domain);
  }
  const canonical: SemanticSidecarFile = {
    schemaVersion: 1,
    domains: [...domainSet].sort((a, b) => a.localeCompare(b)),
    nodes: sortedNodes,
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

export function readSemanticSidecar(repoPath: string): SemanticSidecarFile | null {
  const absPath = resolve(repoPath, SEMANTIC_SIDECAR_FILE_REL);
  if (!existsSync(absPath)) return null;
  try {
    return parseSemanticSidecar(readFileSync(absPath, "utf8"));
  } catch {
    return null;
  }
}

export function writeSemanticSidecar(
  repoPath: string,
  sidecar: SemanticSidecarFile
): string {
  const absPath = resolve(repoPath, SEMANTIC_SIDECAR_FILE_REL);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, serializeSemanticSidecar(sidecar), "utf8");
  return absPath;
}

export function mergeNodesIntoSemanticSidecar(
  repoPath: string,
  updates: ReadonlyArray<{
    nodeId: string;
    domain?: string;
    humanLabel?: string;
    summary?: string;
    rationale?: string;
    bodyHash?: string | null;
  }>,
  existingFromDb?: readonly EntityOverlayRecord[]
): { path: string; totalNodes: number; domains: string[] } {
  const existingOnDisk = readSemanticSidecar(repoPath);
  const sidecar: SemanticSidecarFile = existingOnDisk
    ? {
        schemaVersion: 1,
        domains: [...existingOnDisk.domains],
        nodes: { ...existingOnDisk.nodes },
      }
    : { schemaVersion: 1, domains: [], nodes: {} };

  if (existingFromDb && existingFromDb.length > 0 && !existingOnDisk) {
    for (const ov of existingFromDb) {
      if (ov.layer !== SEMANTIC_OVERLAY_LAYER || ov.source === ENRICH_NODES_PLUGIN_NAME) {
        continue;
      }
      const norm = normalizeSemanticEntry({
        ...(ov.payload ?? {}),
        bodyHash: ov.bodyHash ?? null,
        updatedAt: ov.updatedAt,
      });
      if (!norm) continue;
      sidecar.nodes[ov.entityId] = { ...(sidecar.nodes[ov.entityId] ?? {}), ...norm };
    }
  }

  const nowIso = new Date().toISOString();
  for (const u of updates) {
    const prev = sidecar.nodes[u.nodeId] ?? {};
    const merged = normalizeSemanticEntry({
      ...prev,
      ...(u.domain?.trim() ? { domain: u.domain.trim() } : {}),
      ...(u.humanLabel?.trim() ? { humanLabel: u.humanLabel.trim() } : {}),
      ...(u.summary?.trim() ? { summary: u.summary.trim() } : {}),
      ...(u.rationale?.trim() ? { rationale: u.rationale.trim() } : {}),
      ...(u.bodyHash !== undefined ? { bodyHash: u.bodyHash } : {}),
      updatedAt: nowIso,
    });
    if (merged) {
      sidecar.nodes[u.nodeId] = merged;
    }
  }

  const writtenPath = writeSemanticSidecar(repoPath, sidecar);
  const parsedWritten = parseSemanticSidecar(readFileSync(writtenPath, "utf8"));
  return {
    path: SEMANTIC_SIDECAR_FILE_REL,
    totalNodes: Object.keys(parsedWritten.nodes).length,
    domains: parsedWritten.domains,
  };
}

function formatShortDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function formatStaleDetail(sem: AggregatedNodeEnrichment): string {
  const shortDate = formatShortDate(sem.updatedAt);
  if (sem.staleReason === "bodyHash_drift") {
    return shortDate ? `Code modified since ${shortDate}` : "Code modified since enrichment";
  }
  return shortDate ? `Marked stale · ${shortDate}` : "Marked stale";
}

function formatEnrichHeadline(
  enrichedCount: number,
  unenrichedCount: number,
  staleCount: number,
  totalCount: number,
): string {
  if (totalCount === 0) return "No nodes in scope";
  if (enrichedCount === 0) {
    return `No nodes summarized yet · ${unenrichedCount} ready`;
  }
  if (unenrichedCount > 0) {
    const base = `${unenrichedCount} node${unenrichedCount === 1 ? "" : "s"} missing summaries`;
    return staleCount > 0 ? `${base} · ${staleCount} stale` : base;
  }
  if (staleCount > 0) {
    return `${staleCount} stale summar${staleCount === 1 ? "y needs" : "ies need"} refresh`;
  }
  return `All ${totalCount} node${totalCount === 1 ? "" : "s"} summarized`;
}

function buildOwningDuMap(nodes: readonly StructuralNode[]): Map<string, StructuralNode> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const result = new Map<string, StructuralNode>();
  for (const n of nodes) {
    if (n.entityType === "DEPLOYMENT_UNIT") {
      result.set(n.id, n);
      continue;
    }
    let cur: StructuralNode | undefined = n;
    let guard = 0;
    while (cur?.parentBoundaryId && guard++ < 8) {
      const parent = byId.get(cur.parentBoundaryId);
      if (!parent) break;
      if (parent.entityType === "DEPLOYMENT_UNIT") {
        result.set(n.id, parent);
        break;
      }
      cur = parent;
    }
  }
  return result;
}

function aggregateSemanticOverlays(
  existingOverlays: readonly EntityOverlayRecord[],
  nodeById: Map<string, StructuralNode>,
  flagStaleDrift: boolean = true,
): Map<string, AggregatedNodeEnrichment> {
  const byEntity = new Map<string, AggregatedNodeEnrichment>();

  for (const ov of existingOverlays) {
    if (ov.layer !== SEMANTIC_OVERLAY_LAYER) continue;
    if (ov.source === ENRICH_NODES_PLUGIN_NAME) continue;
    const p = ov.payload ?? {};
    const domain = typeof p.domain === "string" && p.domain.trim() ? p.domain.trim() : undefined;
    const humanLabel =
      typeof p.humanLabel === "string" && p.humanLabel.trim() ? p.humanLabel.trim() : undefined;
    const summary = typeof p.summary === "string" && p.summary.trim() ? p.summary.trim() : undefined;
    const rationale =
      typeof p.rationale === "string" && p.rationale.trim() ? p.rationale.trim() : undefined;

    if (!domain && !humanLabel && !summary && !rationale) continue;

    const node = nodeById.get(ov.entityId);
    const currentBodyHash =
      typeof node?.metadata?.bodyHash === "string" ? node.metadata.bodyHash : null;
    const drifted = Boolean(ov.bodyHash && currentBodyHash && ov.bodyHash !== currentBodyHash);
    const computedStale = flagStaleDrift && (Boolean(ov.stale) || drifted);
    const staleReason: AggregatedNodeEnrichment["staleReason"] = computedStale
      ? drifted
        ? "bodyHash_drift"
        : "marked_stale"
      : undefined;

    const prev = byEntity.get(ov.entityId);
    if (!prev) {
      byEntity.set(ov.entityId, {
        entityId: ov.entityId,
        ...(domain ? { domain } : {}),
        ...(humanLabel ? { humanLabel } : {}),
        ...(summary ? { summary } : {}),
        ...(rationale ? { rationale } : {}),
        bodyHash: ov.bodyHash ?? null,
        stale: computedStale,
        ...(staleReason ? { staleReason } : {}),
        producerSources: [ov.source],
        updatedAt: ov.updatedAt,
      });
    } else {
      if (domain) prev.domain = domain;
      if (humanLabel) prev.humanLabel = humanLabel;
      if (summary) prev.summary = summary;
      if (rationale) prev.rationale = rationale;
      if (ov.bodyHash) prev.bodyHash = ov.bodyHash;
      if (computedStale) {
        prev.stale = true;
        if (drifted || !prev.staleReason) {
          prev.staleReason = drifted ? "bodyHash_drift" : "marked_stale";
        }
      }
      if (!prev.producerSources.includes(ov.source)) prev.producerSources.push(ov.source);
      if (ov.updatedAt && (!prev.updatedAt || ov.updatedAt > prev.updatedAt)) {
        prev.updatedAt = ov.updatedAt;
      }
    }
  }

  return byEntity;
}

function buildEnrichmentPrompt(params: {
  scopeLabel: string;
  pkgKey?: string;
  enrichedCount: number;
  staleCount: number;
  unenrichedCount: number;
}): { label: string; text: string; hint: string } {
  const { scopeLabel, pkgKey, enrichedCount, staleCount, unenrichedCount } = params;
  const pkgArg = pkgKey ? `, packageName: "${pkgKey}"` : "";
  if (enrichedCount === 0 && unenrichedCount > 0) {
    return {
      label: "Copy agent prompt",
      text: `Enrich the ${unenrichedCount} un-enriched node${unenrichedCount === 1 ? "" : "s"} in ${scopeLabel}: call \`chomp_enrich_nodes\` (action: "queue"${pkgArg}) to get prioritized nodes with inline code context, save batches with \`defer_refresh: true\`, then finish with \`action: "refresh"\`.`,
      hint: "Generate plain-English names and summaries.",
    };
  }
  if (staleCount > 0 && unenrichedCount === 0) {
    return {
      label: "Copy refresh prompt",
      text: `Refresh ${staleCount} stale node enrichment${staleCount === 1 ? "" : "s"} in ${scopeLabel}: call \`chomp_enrich_nodes\` (action: "queue", status: "stale"${pkgArg}) to compare changed code against previous labels, then update via \`chomp_enrich_nodes\`.`,
      hint: "Refresh summaries for modified nodes.",
    };
  }
  if (unenrichedCount > 0) {
    return {
      label: "Copy agent prompt",
      text: `Enrich ${unenrichedCount} un-enriched node${unenrichedCount === 1 ? "" : "s"}${staleCount > 0 ? ` and refresh ${staleCount} stale node${staleCount === 1 ? "" : "s"}` : ""} in ${scopeLabel}: call \`chomp_enrich_nodes\` (action: "queue"${pkgArg}) and save updates via \`chomp_enrich_nodes\` (use \`defer_refresh: true\`, then \`action: "refresh"\`).`,
      hint: "Name and summarize remaining nodes.",
    };
  }
  return {
    label: "Copy refresh prompt",
    text: `Review node enrichments in ${scopeLabel} via \`chomp_enrich_nodes\` (action: "status"${pkgArg}) and refine any labels or summaries with \`chomp_enrich_nodes\`.`,
    hint: "Refine existing node names and summaries.",
  };
}

const INGRESS_PRIORITY_TYPES = new Set([
  "CLASS",
  "NEXTJS_PAGE",
  "NEXTJS_LAYOUT",
  "HTTP_ENDPOINT",
  "CLI_COMMAND",
  "MCP_TOOL",
  "GRAPHQL_RESOLVER",
  "TRPC_PROCEDURE",
]);

function computeEnrichmentPriority(
  node: StructuralNode,
  degreeByNodeId: Map<string, number>
): 1 | 2 | 3 | 4 {
  if (
    INGRESS_PRIORITY_TYPES.has(node.entityType) ||
    node.metadata?.flowRole === "INGRESS"
  ) {
    return 1;
  }
  if (node.entityType === "EXPORTED_TYPE") {
    return 4;
  }
  if ((degreeByNodeId.get(node.id) ?? 0) >= 2) {
    return 2;
  }
  return 3;
}

export function isEnrichmentTargetNode(
  node: StructuralNode,
  includeExportedTypes: boolean = true
): boolean {
  if ((node.scope ?? "USER") !== "USER") return false;
  if (node.metadata?.planned === true) return false;
  if (!(node.type === "CONTRACT" || node.entityType === "CLASS")) return false;
  if (node.entityType === "DEPLOYMENT_UNIT") return false;
  if (!includeExportedTypes && node.entityType === "EXPORTED_TYPE") return false;
  return true;
}

export function classifySemanticOverlayMap(
  graph: RepresentationGraph,
  existingOverlays: readonly EntityOverlayRecord[],
  flagStaleDrift: boolean = true
): Map<string, AggregatedNodeEnrichment> {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  return aggregateSemanticOverlays(existingOverlays, nodeById, flagStaleDrift);
}

function cleanJsDocSummary(commentLines: string[]): string | undefined {
  const cleaned = commentLines
    .map((line) =>
      line
        .replace(/^\s*\/\*\*?/, "")
        .replace(/\*\/\s*$/, "")
        .replace(/^\s*\*\s?/, "")
        .trim()
    )
    .filter((line) => line.length > 0);
  const proseLines: string[] = [];
  for (const line of cleaned) {
    if (line.startsWith("@")) break;
    proseLines.push(line);
  }
  const joined = proseLines.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return undefined;
  const firstSentenceMatch = joined.match(/^(.+?[.!?])(?:\s|$)/);
  const summary = firstSentenceMatch ? firstSentenceMatch[1]! : joined;
  return summary.length > 240 ? `${summary.slice(0, 237)}...` : summary;
}

export function extractNodeCodeContext(
  repoPath: string | undefined,
  filePath: string | undefined,
  lineNumber: number | undefined,
  contextLines: number = 18,
  fileLinesCache?: Map<string, string[] | null>
): { jsdocSummary?: string; codeContext?: string } {
  if (!repoPath || !filePath || !lineNumber || lineNumber < 1) return {};
  const absRoot = resolve(repoPath);
  const absFile = resolve(absRoot, filePath);
  if (absFile !== absRoot && !absFile.startsWith(`${absRoot}/`) && !absFile.startsWith(`${absRoot}\\`)) {
    return {};
  }
  let lines = fileLinesCache?.get(absFile);
  if (lines === undefined) {
    if (!existsSync(absFile)) {
      fileLinesCache?.set(absFile, null);
      return {};
    }
    try {
      lines = readFileSync(absFile, "utf8").split(/\r?\n/);
      fileLinesCache?.set(absFile, lines);
    } catch {
      fileLinesCache?.set(absFile, null);
      return {};
    }
  }
  if (!lines || lines.length === 0) return {};

  const zeroIdx = Math.min(Math.max(0, lineNumber - 1), lines.length - 1);
  let scanIdx = zeroIdx - 1;
  let skippedDecorators = 0;
  while (scanIdx >= 0 && skippedDecorators < 4) {
    const trimmed = lines[scanIdx]!.trim();
    if (trimmed === "" || trimmed.startsWith("@")) {
      scanIdx--;
      skippedDecorators++;
      continue;
    }
    break;
  }

  let jsdocSummary: string | undefined;
  let commentStartIdx: number | null = null;
  if (scanIdx >= 0 && lines[scanIdx]!.trim().endsWith("*/")) {
    const endIdx = scanIdx;
    let cur = scanIdx;
    while (cur >= 0 && endIdx - cur <= 25) {
      const t = lines[cur]!.trim();
      if (t.startsWith("/**")) {
        commentStartIdx = cur;
        jsdocSummary = cleanJsDocSummary(lines.slice(cur, endIdx + 1));
        break;
      }
      if (t.startsWith("/*")) {
        break;
      }
      cur--;
    }
  }

  const clampedCtx = Math.max(1, Math.min(60, contextLines));
  const sliceStart = commentStartIdx !== null ? commentStartIdx : zeroIdx;
  const sliceEnd = Math.min(lines.length, zeroIdx + clampedCtx);
  let codeContext = lines.slice(sliceStart, sliceEnd).join("\n");
  if (codeContext.length > 2400) {
    codeContext = `${codeContext.slice(0, 2397)}...`;
  }
  return {
    ...(jsdocSummary ? { jsdocSummary } : {}),
    ...(codeContext ? { codeContext } : {}),
  };
}

function resolveBucketsAndTargets(params: {
  graph: RepresentationGraph;
  existingOverlays: readonly EntityOverlayRecord[];
  flagStaleDrift: boolean;
  includeExportedTypes: boolean;
}) {
  const { graph, existingOverlays, flagStaleDrift, includeExportedTypes } = params;
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const owningDuByNodeId = buildOwningDuMap(graph.nodes);
  const enrichedByNodeId = aggregateSemanticOverlays(
    existingOverlays,
    nodeById,
    flagStaleDrift
  );

  const deploymentUnits = graph.nodes.filter(
    (n) =>
      n.entityType === "DEPLOYMENT_UNIT" &&
      (n.scope ?? "USER") === "USER" &&
      n.metadata?.planned !== true
  );

  const duEntries: Array<{ du: StructuralNode | null; pkgLabel: string; pkgKey: string }> =
    deploymentUnits.map((du) => {
      const pkgLabel = stripNodePrefix(du.name);
      return { du, pkgLabel, pkgKey: pkgLabel.replace(/^@[^/]+\//, "") };
    });

  if (duEntries.length === 0) {
    duEntries.push({ du: null, pkgLabel: "root", pkgKey: "root" });
  }

  const targetBuckets = duEntries.map(({ du, pkgLabel, pkgKey }) => {
    const targetNodes = graph.nodes.filter((n) => {
      if (!isEnrichmentTargetNode(n, includeExportedTypes)) return false;
      if (du) return owningDuByNodeId.get(n.id)?.id === du.id;
      return !owningDuByNodeId.has(n.id);
    });
    const enrichedNodes: Array<{ node: StructuralNode; sem: AggregatedNodeEnrichment }> = [];
    const unenrichedNodes: StructuralNode[] = [];
    for (const n of targetNodes) {
      const sem = enrichedByNodeId.get(n.id);
      if (sem) enrichedNodes.push({ node: n, sem });
      else unenrichedNodes.push(n);
    }
    const staleNodes = enrichedNodes.filter((e) => e.sem.stale);
    return {
      du,
      pkgLabel,
      pkgKey,
      totalCount: targetNodes.length,
      enrichedNodes,
      unenrichedNodes,
      staleNodes,
    };
  });

  const domainCounts = new Map<string, number>();
  for (const sem of enrichedByNodeId.values()) {
    if (sem.domain) {
      domainCounts.set(sem.domain, (domainCounts.get(sem.domain) ?? 0) + 1);
    }
  }
  const existingDomains = [...domainCounts.entries()]
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));

  return { nodeById, owningDuByNodeId, enrichedByNodeId, targetBuckets, existingDomains };
}

export function buildEnrichmentStatus(params: {
  graph: RepresentationGraph;
  existingOverlays: readonly EntityOverlayRecord[];
  repoPath?: string;
  settings?: Record<string, unknown>;
  packageName?: string;
}) {
  const flagStaleDrift = params.settings?.flagStaleDrift !== false;
  const includeExportedTypes = params.settings?.includeExportedTypes !== false;
  const { targetBuckets, existingDomains } = resolveBucketsAndTargets({
    graph: params.graph,
    existingOverlays: params.existingOverlays,
    flagStaleDrift,
    includeExportedTypes,
  });

  const pkgFilter = params.packageName?.trim();
  const filteredBuckets = pkgFilter
    ? targetBuckets.filter((b) =>
        packageMatchesFilter(
          b.pkgLabel,
          b.du ? getPrimaryEvidenceRecord(b.du).filePath : undefined,
          pkgFilter
        )
      )
    : targetBuckets;

  let totalContracts = 0;
  let enrichedContracts = 0;
  let unenrichedContracts = 0;
  let staleContracts = 0;

  const packages = filteredBuckets.map((b) => {
    totalContracts += b.totalCount;
    enrichedContracts += b.enrichedNodes.length;
    unenrichedContracts += b.unenrichedNodes.length;
    staleContracts += b.staleNodes.length;
    return {
      packageLabel: b.pkgLabel,
      packageKey: b.pkgKey,
      totalContracts: b.totalCount,
      enrichedContracts: b.enrichedNodes.length,
      unenrichedContracts: b.unenrichedNodes.length,
      staleContracts: b.staleNodes.length,
      coveragePct:
        b.totalCount > 0 ? Math.round((b.enrichedNodes.length / b.totalCount) * 100) : null,
    };
  });

  const sidecarExists = params.repoPath
    ? existsSync(resolve(params.repoPath, SEMANTIC_SIDECAR_FILE_REL))
    : false;

  return {
    action: "status" as const,
    totalContracts,
    enrichedContracts,
    unenrichedContracts,
    staleContracts,
    coveragePct: totalContracts > 0 ? Math.round((enrichedContracts / totalContracts) * 100) : null,
    includeExportedTypes,
    sidecarPath: SEMANTIC_SIDECAR_FILE_REL,
    sidecarExists,
    domains: existingDomains,
    packages,
  };
}

export interface EnrichmentQueueItem {
  nodeId: string;
  packageKey: string;
  name: string;
  entityType: string;
  priority: 1 | 2 | 3 | 4;
  filePath?: string;
  lineNumber?: number;
  parentBoundaryName?: string;
  signature?: {
    inputs?: Array<{ name: string; type?: string }>;
    outputType?: string;
  };
  isStale: boolean;
  staleReason?: "bodyHash_drift" | "marked_stale";
  previousEnrichment?: {
    domain?: string;
    humanLabel?: string;
    summary?: string;
    rationale?: string;
  };
  jsdocSummary?: string;
  codeContext?: string;
}

export function buildEnrichmentQueue(params: {
  graph: RepresentationGraph;
  existingOverlays: readonly EntityOverlayRecord[];
  repoPath?: string;
  settings?: Record<string, unknown>;
  packageName?: string;
  status?: "needs_enrichment" | "unenriched" | "stale" | "all";
  includeTypes?: boolean;
  limit?: number;
  cursor?: number;
  includeContext?: boolean;
  contextLines?: number;
}) {
  const flagStaleDrift = params.settings?.flagStaleDrift !== false;
  const includeExportedTypes =
    params.includeTypes ?? (params.settings?.includeExportedTypes !== false);
  const statusFilter = params.status ?? "needs_enrichment";
  const limit = Math.max(1, Math.min(100, params.limit ?? 40));
  const cursor = Math.max(0, params.cursor ?? 0);
  const includeContext = params.includeContext !== false;
  const contextLines = params.contextLines ?? 18;

  const { nodeById, targetBuckets, existingDomains } = resolveBucketsAndTargets({
    graph: params.graph,
    existingOverlays: params.existingOverlays,
    flagStaleDrift,
    includeExportedTypes,
  });

  const degreeByNodeId = new Map<string, number>();
  for (const e of params.graph.edges) {
    degreeByNodeId.set(e.sourceId, (degreeByNodeId.get(e.sourceId) ?? 0) + 1);
    if (e.targetId) {
      degreeByNodeId.set(e.targetId, (degreeByNodeId.get(e.targetId) ?? 0) + 1);
    }
  }

  const pkgFilter = params.packageName?.trim();
  const matchingBuckets = pkgFilter
    ? targetBuckets.filter((b) =>
        packageMatchesFilter(
          b.pkgLabel,
          b.du ? getPrimaryEvidenceRecord(b.du).filePath : undefined,
          pkgFilter
        )
      )
    : targetBuckets;

  type Candidate = {
    node: StructuralNode;
    pkgKey: string;
    priority: 1 | 2 | 3 | 4;
    filePath?: string;
    lineNumber?: number;
    sem?: AggregatedNodeEnrichment;
    isStale: boolean;
  };

  const candidates: Candidate[] = [];
  const byPackage: Record<
    string,
    { totalMatching: number; unenriched: number; stale: number }
  > = {};

  for (const b of matchingBuckets) {
    const pkgStats = { totalMatching: 0, unenriched: 0, stale: 0 };
    if (
      statusFilter === "needs_enrichment" ||
      statusFilter === "unenriched" ||
      statusFilter === "all"
    ) {
      for (const n of b.unenrichedNodes) {
        const ev = getPrimaryEvidenceRecord(n);
        pkgStats.totalMatching++;
        pkgStats.unenriched++;
        candidates.push({
          node: n,
          pkgKey: b.pkgKey,
          priority: computeEnrichmentPriority(n, degreeByNodeId),
          filePath: ev.filePath,
          lineNumber: ev.lineNumber,
          isStale: false,
        });
      }
    }
    if (
      statusFilter === "needs_enrichment" ||
      statusFilter === "stale" ||
      statusFilter === "all"
    ) {
      const list = statusFilter === "all" ? b.enrichedNodes : b.staleNodes;
      for (const { node, sem } of list) {
        const ev = getPrimaryEvidenceRecord(node);
        pkgStats.totalMatching++;
        if (sem.stale) pkgStats.stale++;
        candidates.push({
          node,
          pkgKey: b.pkgKey,
          priority: computeEnrichmentPriority(node, degreeByNodeId),
          filePath: ev.filePath,
          lineNumber: ev.lineNumber,
          sem,
          isStale: sem.stale,
        });
      }
    }
    if (pkgStats.totalMatching > 0) {
      byPackage[b.pkgKey] = pkgStats;
    }
  }

  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.pkgKey.localeCompare(b.pkgKey) ||
      (a.filePath ?? "").localeCompare(b.filePath ?? "") ||
      (a.lineNumber ?? 0) - (b.lineNumber ?? 0) ||
      a.node.id.localeCompare(b.node.id)
  );

  const page = candidates.slice(cursor, cursor + limit);
  const nextCursor = cursor + page.length < candidates.length ? cursor + page.length : null;
  const fileLinesCache = new Map<string, string[] | null>();

  const items: EnrichmentQueueItem[] = page.map((c) => {
    const parent = c.node.parentBoundaryId ? nodeById.get(c.node.parentBoundaryId) : undefined;
    const parentBoundaryName =
      parent && (parent.entityType === "CLASS" || parent.entityType === "NAMESPACE")
        ? parent.name
        : undefined;
    const pv = c.node.metadata?.portValves as
      | { inputs?: Array<{ name: string; type?: string }>; outputType?: string; output?: { type?: string } }
      | undefined;
    const signature = pv
      ? {
          ...(Array.isArray(pv.inputs) && pv.inputs.length > 0
            ? {
                inputs: pv.inputs.slice(0, 6).map((inp) => ({
                  name: inp.name,
                  ...(inp.type ? { type: inp.type } : {}),
                })),
              }
            : {}),
          ...(pv.outputType || pv.output?.type
            ? { outputType: pv.outputType ?? pv.output?.type }
            : {}),
        }
      : undefined;

    const ctxSnippet = includeContext
      ? extractNodeCodeContext(
          params.repoPath,
          c.filePath,
          c.lineNumber,
          contextLines,
          fileLinesCache
        )
      : {};

    return {
      nodeId: c.node.id,
      packageKey: c.pkgKey,
      name: c.node.name,
      entityType: c.node.entityType,
      priority: c.priority,
      ...(c.filePath ? { filePath: c.filePath } : {}),
      ...(c.lineNumber !== undefined ? { lineNumber: c.lineNumber } : {}),
      ...(parentBoundaryName ? { parentBoundaryName } : {}),
      ...(signature && (signature.inputs || signature.outputType) ? { signature } : {}),
      isStale: c.isStale,
      ...(c.sem?.staleReason ? { staleReason: c.sem.staleReason } : {}),
      ...(c.sem
        ? {
            previousEnrichment: {
              ...(c.sem.domain ? { domain: c.sem.domain } : {}),
              ...(c.sem.humanLabel ? { humanLabel: c.sem.humanLabel } : {}),
              ...(c.sem.summary ? { summary: c.sem.summary } : {}),
              ...(c.sem.rationale ? { rationale: c.sem.rationale } : {}),
            },
          }
        : {}),
      ...ctxSnippet,
    };
  });

  return {
    action: "queue" as const,
    statusFilter,
    totalMatching: candidates.length,
    returnedCount: items.length,
    cursor,
    nextCursor,
    existingDomains,
    byPackage,
    items,
  };
}

export const enrichNodesPlugin: ChompPlugin = {
  name: ENRICH_NODES_PLUGIN_NAME,
  displayName: "Summaries",
  version: "1.0.0",
  order: 20,
  layer: SEMANTIC_OVERLAY_LAYER,
  inspectorScopes: ["package"],
  description: ENRICH_HUD_DESCRIPTION,
  accepts: (filePath: string) => filePath === SEMANTIC_SIDECAR_FILE_REL,
  extract: (ctx: ChompPluginContext) => {
    const flagStaleDrift = ctx.settings.flagStaleDrift !== false;
    const hideHudWhenEnriched = ctx.settings.hideHudWhenEnriched === true;
    const includeExportedTypes = ctx.settings.includeExportedTypes !== false;
    const persistSidecar = ctx.settings.persistSidecar !== false;

    const nodeById = new Map(ctx.graph.nodes.map((n) => [n.id, n]));
    const existingDbSemantic = aggregateSemanticOverlays(
      ctx.existingOverlays,
      nodeById,
      flagStaleDrift
    );

    const hydratedOverlays: EntityOverlayInput[] = [];
    const effectiveExistingOverlays: EntityOverlayRecord[] = [...ctx.existingOverlays];

    if (persistSidecar) {
      const sidecarText = ctx.readPluginFile(SEMANTIC_SIDECAR_FILENAME);
      if (sidecarText) {
        const sidecar = parseSemanticSidecar(sidecarText);
        for (const [entityId, entry] of Object.entries(sidecar.nodes)) {
          if (!nodeById.has(entityId)) continue;
          if (existingDbSemantic.has(entityId)) continue;
          const payload = {
            ...(entry.domain ? { domain: entry.domain } : {}),
            ...(entry.humanLabel ? { humanLabel: entry.humanLabel } : {}),
            ...(entry.summary ? { summary: entry.summary } : {}),
            ...(entry.rationale ? { rationale: entry.rationale } : {}),
          };
          if (Object.keys(payload).length === 0) continue;
          hydratedOverlays.push({
            entityId,
            layer: SEMANTIC_OVERLAY_LAYER,
            source: SEMANTIC_PRODUCER_SOURCE,
            environment: ctx.environment,
            derivation: "AI_HYPOTHESIS",
            ...(entry.bodyHash !== undefined ? { bodyHash: entry.bodyHash } : {}),
            payload,
            merge: true,
            pruneStaleBySource: false,
          });
          effectiveExistingOverlays.push({
            repositoryId: ctx.repoId,
            entityId,
            layer: SEMANTIC_OVERLAY_LAYER,
            source: SEMANTIC_PRODUCER_SOURCE,
            environment: ctx.environment,
            payload,
            bodyHash: entry.bodyHash ?? null,
            derivation: "AI_HYPOTHESIS",
            runId: null,
            updatedAt: entry.updatedAt ?? new Date().toISOString(),
            stale: false,
          });
        }
      }
    }

    const { targetBuckets } = resolveBucketsAndTargets({
      graph: ctx.graph,
      existingOverlays: effectiveExistingOverlays,
      flagStaleDrift,
      includeExportedTypes,
    });

    const buckets = targetBuckets.filter((b): b is typeof b & { du: StructuralNode } =>
      Boolean(b.du)
    );
    let repoTargetCount = 0;
    let repoEnrichedCount = 0;
    let repoUnenrichedCount = 0;
    let repoStaleCount = 0;

    for (const bucket of buckets) {
      repoTargetCount += bucket.totalCount;
      repoEnrichedCount += bucket.enrichedNodes.length;
      repoUnenrichedCount += bucket.unenrichedNodes.length;
      repoStaleCount += bucket.staleNodes.length;
    }

    const repoHeadline = formatEnrichHeadline(
      repoEnrichedCount,
      repoUnenrichedCount,
      repoStaleCount,
      repoTargetCount,
    );
    const repoPrompt =
      repoTargetCount > 0
        ? buildEnrichmentPrompt({
            scopeLabel: `repository "${ctx.repoName}"`,
            enrichedCount: repoEnrichedCount,
            staleCount: repoStaleCount,
            unenrichedCount: repoUnenrichedCount,
          })
        : undefined;

    const overlays: EntityOverlayInput[] = [...hydratedOverlays];

    for (const bucket of buckets) {
      const {
        du,
        pkgLabel,
        pkgKey,
        totalCount,
        enrichedNodes,
        unenrichedNodes,
        staleNodes,
      } = bucket;
      const enrichedCount = enrichedNodes.length;
      const unenrichedCount = unenrichedNodes.length;
      const staleCount = staleNodes.length;
      const coveragePct = totalCount > 0 ? Math.round((enrichedCount / totalCount) * 100) : null;

      let status: "ok" | "warn" | "n/a" = "ok";
      let badgeText = "0 nodes";
      let badgeTone: PresentationTone = "muted";

      if (totalCount === 0) {
        status = "n/a";
        badgeText = "N/A";
        badgeTone = "muted";
      } else if (unenrichedCount > 0 || staleCount > 0) {
        status = "warn";
        badgeText =
          staleCount > 0
            ? `${unenrichedCount} missing · ${staleCount} stale`
            : `${unenrichedCount} missing`;
        badgeTone = "warn";
      } else {
        status = "ok";
        badgeText = `${coveragePct}% summarized`;
        badgeTone = "good";
      }

      const headline = formatEnrichHeadline(
        enrichedCount,
        unenrichedCount,
        staleCount,
        totalCount,
      );

      const { items: unenrichedItems, totalCount: totalUnenrichedItems } =
        capForPresentation<PresentationListItem>(
          unenrichedNodes.map((n) => ({
            label: stripNodePrefix(n.name),
            detail: "Missing summary",
            tone: "neutral",
            entityId: n.id,
          })),
          30,
        );

      const { items: minimalEnrichedItems, totalCount: totalEnrichedItems } =
        capForPresentation<PresentationListItem>(
          enrichedNodes.map(({ node, sem }) => ({
            label: sem.humanLabel ?? stripNodePrefix(node.name),
            entityId: node.id,
          })),
          20,
        );

      const { items: staleItems, totalCount: totalStaleItems } =
        capForPresentation<PresentationListItem>(
          staleNodes.map(({ node, sem }) => ({
            label: sem.humanLabel ?? stripNodePrefix(node.name),
            detail: formatStaleDetail(sem),
            tone: "warn",
            entityId: node.id,
          })),
          30,
        );

      const sections: PresentationSection[] = [
        {
          id: "enrichment-overview",
          title: "Summary coverage",
          priority: 10,
          blocks: [
            {
              kind: "metrics",
              items: [
                {
                  id: "semantic-coverage",
                  label: "Coverage",
                  value: coveragePct,
                  unit: "%",
                  tone:
                    coveragePct === null
                      ? "muted"
                      : coveragePct === 100
                        ? "good"
                        : coveragePct > 0
                          ? "info"
                          : "warn",
                  hint: "Share of nodes in this package with plain-English names and summaries.",
                  items: unenrichedItems,
                  maxVisible: 6,
                  totalCount: totalUnenrichedItems,
                  emptyText:
                    totalCount === 0
                      ? "No nodes in this package."
                      : "All nodes in this package are summarized.",
                },
                {
                  id: "enriched-count",
                  label: "Summarized",
                  value: enrichedCount,
                  unit: "count",
                  tone: enrichedCount > 0 ? "good" : "neutral",
                  hint: "Nodes with plain-English names and summaries.",
                  items: minimalEnrichedItems,
                  maxVisible: 5,
                  totalCount: totalEnrichedItems,
                  emptyText: "No nodes summarized yet.",
                },
                {
                  id: "stale-count",
                  label: "Stale",
                  value: staleCount,
                  unit: "count",
                  tone: staleCount > 0 ? "warn" : "good",
                  hint: "Nodes modified since their summary was generated.",
                  items: staleItems,
                  maxVisible: 6,
                  totalCount: totalStaleItems,
                  emptyText: "No stale summaries.",
                },
              ],
            },
          ],
        },
      ];

      const promptAction =
        totalCount > 0
          ? buildEnrichmentPrompt({
              scopeLabel: `package "${pkgLabel}"`,
              pkgKey,
              enrichedCount,
              staleCount,
              unenrichedCount,
            })
          : undefined;

      const pkgPresentation: PluginPresentation = {
        version: PLUGIN_PRESENTATION_VERSION,
        summary: {
          status,
          headerIndicator: "status",
          badge: { text: badgeText, tone: badgeTone },
          headline,
          repoHeadline,
          description: ENRICH_HUD_DESCRIPTION,
          issueCount: staleCount,
          ...(promptAction ? { prompt: promptAction } : {}),
          ...(repoPrompt ? { repoPrompt } : {}),
          ...(hideHudWhenEnriched &&
          totalCount > 0 &&
          unenrichedCount === 0 &&
          staleCount === 0
            ? { hideInHud: true }
            : {}),
        },
        sections,
      };

      overlays.push({
        entityId: du.id,
        layer: SEMANTIC_OVERLAY_LAYER,
        source: ENRICH_NODES_PLUGIN_NAME,
        derivation: "EXTRACTED",
        payload: {
          packageLabel: pkgLabel,
          packageKey: pkgKey,
          totalContracts: totalCount,
          enrichedContracts: enrichedCount,
          unenrichedContracts: unenrichedCount,
          staleContracts: staleCount,
          [PLUGIN_PRESENTATION_PAYLOAD_KEY]: pkgPresentation,
        },
      });
    }

    return {
      overlays,
      summary: {
        totalContracts: repoTargetCount,
        enrichedContracts: repoEnrichedCount,
        unenrichedContracts: repoUnenrichedCount,
        staleContracts: repoStaleCount,
        coveragePct: repoTargetCount > 0 ? Math.round((repoEnrichedCount / repoTargetCount) * 100) : null,
      },
    };
  },
};
