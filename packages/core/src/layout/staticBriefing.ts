/**
 * packages/core/src/layout/staticBriefing.ts
 *
 * Pure, deterministic Markdown agent-briefing and clone-command builders for hosted
 * static Chomp demos (`[PAT-CLI-13]`, `[PAT-VIS-28]`).
 *
 * Zero Node, FS, DB, or Express imports so it executes identically in `@getchomp/core`,
 * `@getchomp/cli` (`chomp export`), and `@chomp/web` (`staticSnapshot.ts`).
 */

import type {
  GuidedFlowNodeSelector,
  GuidedFlowStepSpec,
  GuidedFlowsManifest,
} from "./stories.js";

/**
 * Pure branch-glob matcher kept inline so this module has zero runtime relative
 * `.js` imports when bundled directly from TypeScript source by Next.js/webpack.
 */
function matchesBriefingBranch(
  branches: string[] | undefined,
  activeBranch: string | undefined,
): boolean {
  if (!Array.isArray(branches) || branches.length === 0) {
    return true;
  }
  const cleanedPatterns = branches
    .map((b) => String(b ?? "").trim())
    .filter(Boolean);
  if (cleanedPatterns.length === 0 || cleanedPatterns.includes("*")) {
    return true;
  }
  const current = typeof activeBranch === "string" ? activeBranch.trim() : "";
  if (!current) {
    return true;
  }
  return cleanedPatterns.some((pattern) => {
    if (pattern === "*") return true;
    if (!pattern.includes("*")) {
      return pattern === current;
    }
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(current);
  });
}

export interface StaticBriefingEvidenceLike {
  filePath?: string;
  lineNumber?: number;
}

export interface StaticBriefingLayoutNodeLike {
  id?: string;
  label?: string;
  rawLabel?: string;
  role?: string;
  entityType?: string;
  ontologyType?: string;
  packageLabel?: string;
  evidence?: StaticBriefingEvidenceLike | StaticBriefingEvidenceLike[];
  unresolvedCount?: number;
}

export interface StaticBriefingLayoutEdgeLike {
  id?: string;
  sourceId?: string;
  targetId?: string;
  name?: string;
  status?: string;
}

export interface StaticBriefingPackageBoundsLike {
  displayName?: string;
  nodeCount?: number;
  ingressCount?: number;
  egressCount?: number;
  storyCount?: number;
  invariantCount?: number;
  orphanCount?: number;
  health?: {
    packagePath?: string;
    summary?: string;
    domain?: string;
    contractCount?: number;
    unresolvedCallCount?: number;
    orphanCount?: number;
  };
}

export interface StaticBriefingMacroEdgeLike {
  sourcePkg?: string;
  targetPkg?: string;
  weight?: number;
  pinCount?: number;
  status?: string;
}

export interface StaticBriefingHealthLike {
  repoName?: string;
  branchName?: string;
  commitSha?: string;
  remoteUrl?: string;
  status?: string;
  connectivityRate?: number;
  totalContracts?: number;
  totalBoundaries?: number;
  totalRelationships?: number;
  totalOpenConnectors?: number;
  unresolvedCallCount?: number;
  orphanCount?: number;
}

export interface StaticBriefingRawNodeLike {
  id?: string;
  name?: string;
  type?: string;
  entityType?: string;
  parentBoundaryId?: string;
  evidence?: StaticBriefingEvidenceLike | StaticBriefingEvidenceLike[];
}

export interface StaticBriefingSnapshotLike {
  repositoryUrl?: string;
  agentSummary?: string;
  layout?: {
    repoName?: string;
    branchName?: string;
    commitSha?: string;
    remoteUrl?: string;
    nodes?: StaticBriefingLayoutNodeLike[];
    edges?: StaticBriefingLayoutEdgeLike[];
    packageBounds?: Record<string, StaticBriefingPackageBoundsLike>;
    macroEdges?: StaticBriefingMacroEdgeLike[];
    healthSummary?: StaticBriefingHealthLike;
  } | null;
  graph?: {
    nodes?: StaticBriefingRawNodeLike[];
    edges?: Array<{ sourceId?: string; targetId?: string; name?: string; status?: string }>;
  } | null;
  stories?: GuidedFlowsManifest | null;
}

const EXTERNAL_RECEPTOR_RE =
  /^(?:Database|Cache|Queue|External|Storage|Auth|Email|Payment|Service):/i;

const INGRESS_ENTITY_TYPES = new Set([
  "HTTP_ENDPOINT",
  "API_ENDPOINT",
  "NEXTJS_PAGE",
  "NEXTJS_LAYOUT",
  "NEXTJS_MIDDLEWARE",
  "CLI_COMMAND",
  "MCP_TOOL",
  "SERVER_ACTION",
  "EVENT_LISTENER",
  "GRAPHQL_OPERATION",
]);

const EXTERNAL_EGRESS_ENTITY_TYPES = new Set([
  "DB_QUERY",
  "DB_OPERATION",
  "DB_TRANSACTION",
  "HTTP_FETCH",
  "NETWORK_LISTEN",
  "SOCKET_EGRESS",
  "EVENT_EMIT",
]);

const MAX_ENTRY_POINTS = 10;
const MAX_CONNECTIONS = 12;
const MAX_EXTERNAL_CALLS = 6;
const MAX_UNRESOLVED_HOTSPOTS = 6;
const MAX_BRIEFING_FLOW_SUMMARY_CHARS = 180;
const MAX_BRIEFING_STEP_NARRATIVE_CHARS = 140;

function cleanText(raw: string | undefined): string {
  if (!raw) return "";
  return String(raw).replace(/\s+/g, " ").trim();
}

function trimSentence(raw: string | undefined, maxChars: number): string {
  const cleaned = cleanText(raw);
  if (!cleaned || cleaned.length <= maxChars) return cleaned;
  const firstSentenceMatch = cleaned.match(/^(.+?[.!?])(?:\s|$)/);
  if (
    firstSentenceMatch &&
    firstSentenceMatch[1] &&
    firstSentenceMatch[1].length <= maxChars
  ) {
    return firstSentenceMatch[1];
  }
  const slice = cleaned.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  return `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trimEnd()}…`;
}

function cleanNodeLabel(raw: string | undefined): string {
  if (!raw) return "";
  return String(raw)
    .replace(/\s*\[INFERRED\]\s*$/, "")
    .replace(
      /^(Exported Function|Exported Constant|Public Method|Express Route|Next\.js Route|Next\.js Page|Next\.js Layout|Next\.js Middleware|Module Export|Class|Interface|Type|Middleware|Handler|Component|React Component|UI Component|MCP Tool|Deployment Unit):\s*/i,
      "",
    )
    .replace(/\s*\(To:\s*[^)]+\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePkgKey(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/^deployment unit:\s*/i, "")
    .replace(/^@[^/]+\//, "")
    .replace(/^(packages|apps)\//, "")
    .replace(/\/+$/, "");
}

function normalizeRelFilePath(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function extractBaseEntityId(rawId: string | undefined): string {
  if (!rawId) return "";
  const trimmed = String(rawId).trim();
  const parts = trimmed.split("::");
  const orig = parts.length >= 2 ? parts[1]! : trimmed;
  return orig.split("@")[0] ?? "";
}

function extractFirstEvidence(
  ev: StaticBriefingEvidenceLike | StaticBriefingEvidenceLike[] | undefined,
): { filePath?: string; lineNumber?: number } {
  const list = Array.isArray(ev) ? ev : ev ? [ev] : [];
  for (const item of list) {
    const filePath = normalizeRelFilePath(item?.filePath);
    if (!filePath || filePath.includes("..")) continue;
    const lineNumber =
      typeof item?.lineNumber === "number" &&
      Number.isFinite(item.lineNumber) &&
      item.lineNumber >= 1
        ? Math.floor(item.lineNumber)
        : undefined;
    return { filePath, ...(lineNumber !== undefined ? { lineNumber } : {}) };
  }
  return {};
}

export function isExternalReceptorPackage(pkgKey: string): boolean {
  return EXTERNAL_RECEPTOR_RE.test(pkgKey.trim());
}

/**
 * Normalizes a remote repository URL (`https://github.com/org/repo[.git]` or SSH SCP syntax)
 * into a clean HTTPS/HTTP base URL suitable for `git clone` and `/blob/<sha>/<file>#L<line>` links.
 */
export function normalizeRemoteRepositoryUrl(
  rawUrl: string | undefined,
): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  const scpMatch =
    /^(?:[^@\s]+@)?([a-zA-Z0-9.-]+):([a-zA-Z0-9._/-]+?)(?:\.git)?\/?$/.exec(
      trimmed,
    );
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[1]!;
    const repoPath = scpMatch[2]!.replace(/^\/+/, "");
    return `https://${host}/${repoPath}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" &&
      parsed.protocol !== "http:" &&
      parsed.protocol !== "ssh:"
    ) {
      return undefined;
    }
    const cleanPath = parsed.pathname
      .replace(/\.git\/?$/, "")
      .replace(/\/+$/, "");
    if (!cleanPath || cleanPath === "/") return undefined;
    const protocol = parsed.protocol === "http:" ? "http:" : "https:";
    return `${protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return undefined;
  }
}

export function resolveSnapshotRepositoryUrl(
  snapshot: StaticBriefingSnapshotLike | null | undefined,
): string | undefined {
  if (!snapshot) return undefined;
  return (
    normalizeRemoteRepositoryUrl(snapshot.repositoryUrl) ??
    normalizeRemoteRepositoryUrl(snapshot.stories?.repositoryUrl) ??
    normalizeRemoteRepositoryUrl(snapshot.layout?.remoteUrl) ??
    normalizeRemoteRepositoryUrl(snapshot.layout?.healthSummary?.remoteUrl)
  );
}

/**
 * Builds an exact GitHub/GitLab source blob link (`<repoUrl>/blob/<sha>/<file>#L<line>`).
 */
export function buildRemoteBlobUrl(
  remoteUrl: string | undefined,
  commitSha: string | undefined,
  filePath: string | undefined,
  lineNumber?: number,
): string | null {
  const base = normalizeRemoteRepositoryUrl(remoteUrl);
  const cleanRel = normalizeRelFilePath(filePath);
  if (!base || !cleanRel || cleanRel.includes("..")) return null;
  const ref = cleanText(commitSha) || "HEAD";
  const encodedRel = cleanRel
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const blobPrefix = /gitlab/i.test(base) ? "/-/blob" : "/blob";
  const anchor =
    typeof lineNumber === "number" && Number.isFinite(lineNumber) && lineNumber >= 1
      ? `#L${Math.floor(lineNumber)}`
      : "";
  return `${base}${blobPrefix}/${encodeURIComponent(ref)}/${encodedRel}${anchor}`;
}

function formatSourceCitation(
  remoteUrl: string | undefined,
  commitSha: string | undefined,
  filePath: string | undefined,
  lineNumber?: number,
): string | null {
  const cleanRel = normalizeRelFilePath(filePath);
  if (!cleanRel) return null;
  const loc =
    typeof lineNumber === "number" && Number.isFinite(lineNumber) && lineNumber >= 1
      ? `${cleanRel}:${Math.floor(lineNumber)}`
      : cleanRel;
  const url = buildRemoteBlobUrl(remoteUrl, commitSha, cleanRel, lineNumber);
  return url ? `[\`${loc}\`](${url})` : `\`${loc}\``;
}

/**
 * Builds the `Clone repo` clipboard command for static demos:
 *   `git clone <repositoryUrl> && cd <repo> && npx @getchomp/cli init`
 * Falls back to `npx @getchomp/cli init` when no valid `repositoryUrl` exists.
 */
export function buildStaticDemoCloneCommand(
  snapshot: StaticBriefingSnapshotLike | null | undefined,
): string {
  const fallback = "npx @getchomp/cli init";
  const repoUrl = resolveSnapshotRepositoryUrl(snapshot);
  if (!repoUrl) return fallback;
  if (/[\s"'`$&;|<>()\\]/.test(repoUrl)) return fallback;

  let repoDir = "";
  try {
    const parsed = new URL(repoUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const lastSeg = segments[segments.length - 1] ?? "";
    const cleanedSeg = decodeURIComponent(lastSeg).replace(/\.git$/i, "");
    if (/^[a-zA-Z0-9._-]+$/.test(cleanedSeg)) {
      repoDir = cleanedSeg;
    }
  } catch {
    return fallback;
  }

  if (!repoDir) {
    const fallbackName = cleanText(
      snapshot?.layout?.repoName ?? snapshot?.layout?.healthSummary?.repoName,
    ).replace(/[^a-zA-Z0-9._-]/g, "-");
    repoDir = fallbackName || "repo";
  }

  return `git clone ${repoUrl} && cd ${repoDir} && npx @getchomp/cli init`;
}

interface IndexedBriefingNode {
  id: string;
  baseId: string;
  label: string;
  packageKey: string;
  packageDisplay: string;
  filePath?: string;
  lineNumber?: number;
}

function resolveStepNode(
  step: GuidedFlowStepSpec,
  byId: Map<string, IndexedBriefingNode>,
  byBaseId: Map<string, IndexedBriefingNode>,
  allNodes: IndexedBriefingNode[],
): IndexedBriefingNode | undefined {
  const wantPkg = normalizePkgKey(step.selector?.packageName);
  if (step.nodeId) {
    const direct =
      byId.get(step.nodeId) ?? byBaseId.get(extractBaseEntityId(step.nodeId));
    if (direct && (!wantPkg || direct.packageKey === wantPkg)) {
      return direct;
    }
    const baseId = extractBaseEntityId(step.nodeId);
    if (wantPkg && baseId) {
      const owningMatch = allNodes.find(
        (n) => n.baseId === baseId && n.packageKey === wantPkg,
      );
      if (owningMatch) return owningMatch;
    }
    if (direct && !step.selector) {
      return direct;
    }
  }
  const sel: GuidedFlowNodeSelector | undefined = step.selector;
  if (!sel) return undefined;

  const wantSym = cleanNodeLabel(sel.symbolName);
  const wantFile = normalizeRelFilePath(sel.filePath);
  if (!wantPkg && !wantSym && !wantFile) return undefined;

  let best: IndexedBriefingNode | undefined;
  let bestScore = -1;
  for (const cand of allNodes) {
    if (wantPkg && cand.packageKey && cand.packageKey !== wantPkg) continue;
    if (wantSym && cand.label !== wantSym) continue;
    const candFile = cand.filePath ?? "";
    if (
      wantFile &&
      candFile &&
      candFile !== wantFile &&
      !candFile.endsWith(`/${wantFile}`) &&
      !candFile.endsWith(wantFile)
    ) {
      continue;
    }
    let score = 0;
    if (wantPkg && cand.packageKey === wantPkg) score += 20;
    if (wantSym && cand.label === wantSym) score += 45;
    if (wantFile) {
      if (candFile === wantFile) score += 40;
      else if (candFile.endsWith(`/${wantFile}`) || candFile.endsWith(wantFile)) {
        score += 28;
      } else if (!candFile) {
        if (!wantSym) continue;
        score -= 10;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

/**
 * Generates a compact, deterministic Markdown structural briefing from a static
 * Chomp snapshot (`chomp export` or client-side `ChompStaticSnapshot`).
 */
export function buildStaticDemoAgentSummary(
  snapshot: StaticBriefingSnapshotLike | null | undefined,
): string {
  const layout = snapshot?.layout;
  const health = layout?.healthSummary;
  const repoName =
    cleanText(layout?.repoName ?? health?.repoName) || "repository";
  const branchName = cleanText(layout?.branchName ?? health?.branchName);
  const commitSha = cleanText(layout?.commitSha ?? health?.commitSha);
  const shortSha = commitSha ? commitSha.slice(0, 7) : "";
  const linkRef = commitSha || branchName || "HEAD";
  const repoUrl = resolveSnapshotRepositoryUrl(snapshot);

  const packageBounds = layout?.packageBounds ?? {};
  const displayNameForPkg = (pkgKey: string | undefined): string => {
    if (!pkgKey) return "";
    const exact = packageBounds[pkgKey]?.displayName?.trim();
    if (exact) return exact;
    return pkgKey;
  };

  // Partition workspace packages vs external receptor boxes
  const workspacePackages: Array<{
    key: string;
    displayName: string;
    bounds: StaticBriefingPackageBoundsLike;
  }> = [];
  const externalReceptors: Array<{
    key: string;
    displayName: string;
    bounds: StaticBriefingPackageBoundsLike;
  }> = [];
  for (const [key, bounds] of Object.entries(packageBounds)) {
    if (!bounds) continue;
    const entry = {
      key,
      displayName: cleanText(bounds.displayName) || key,
      bounds,
    };
    if (isExternalReceptorPackage(key)) {
      externalReceptors.push(entry);
    } else {
      workspacePackages.push(entry);
    }
  }
  workspacePackages.sort((a, b) =>
    a.displayName.localeCompare(b.displayName) || a.key.localeCompare(b.key),
  );
  externalReceptors.sort((a, b) =>
    a.displayName.localeCompare(b.displayName) || a.key.localeCompare(b.key),
  );

  const layoutNodes = Array.isArray(layout?.nodes) ? layout!.nodes : [];
  const layoutEdges = Array.isArray(layout?.edges) ? layout!.edges : [];
  const macroEdges = Array.isArray(layout?.macroEdges) ? layout!.macroEdges : [];
  const rawNodes = Array.isArray(snapshot?.graph?.nodes)
    ? snapshot!.graph!.nodes!
    : [];

  // Index raw + layout nodes for Guided Flow step and edge resolution
  const byId = new Map<string, IndexedBriefingNode>();
  const byBaseId = new Map<string, IndexedBriefingNode>();
  const indexedList: IndexedBriefingNode[] = [];

  const rawById = new Map<string, StaticBriefingRawNodeLike>();
  for (const rn of rawNodes) {
    if (rn?.id) rawById.set(rn.id, rn);
  }
  const resolveRawPkg = (nodeId: string): string => {
    let cur = rawById.get(nodeId);
    const seen = new Set<string>();
    while (cur && cur.id && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.entityType === "DEPLOYMENT_UNIT") {
        return cleanNodeLabel(cur.name);
      }
      cur = cur.parentBoundaryId ? rawById.get(cur.parentBoundaryId) : undefined;
    }
    return "";
  };

  for (const ln of layoutNodes) {
    if (!ln?.id) continue;
    const ev = extractFirstEvidence(ln.evidence);
    const baseId = extractBaseEntityId(ln.id);
    const rawFallback = baseId ? rawById.get(baseId) : undefined;
    const rawEv = !ev.filePath && rawFallback
      ? extractFirstEvidence(rawFallback.evidence)
      : {};
    const pkgDisplay = displayNameForPkg(ln.packageLabel);
    const rec: IndexedBriefingNode = {
      id: ln.id,
      baseId,
      label: cleanNodeLabel(ln.label ?? ln.rawLabel ?? ln.id),
      packageKey: normalizePkgKey(ln.packageLabel),
      packageDisplay: pkgDisplay,
      filePath: ev.filePath ?? rawEv.filePath,
      lineNumber: ev.lineNumber ?? rawEv.lineNumber,
    };
    byId.set(ln.id, rec);
    if (baseId && !byBaseId.has(baseId)) {
      byBaseId.set(baseId, rec);
    }
    indexedList.push(rec);
  }

  for (const rn of rawNodes) {
    if (!rn?.id || rn.entityType === "DEPLOYMENT_UNIT") continue;
    if (byBaseId.has(rn.id)) continue;
    const ev = extractFirstEvidence(rn.evidence);
    const rawPkg = resolveRawPkg(rn.id);
    const rec: IndexedBriefingNode = {
      id: rn.id,
      baseId: rn.id,
      label: cleanNodeLabel(rn.name ?? rn.id),
      packageKey: normalizePkgKey(rawPkg),
      packageDisplay: rawPkg,
      filePath: ev.filePath,
      lineNumber: ev.lineNumber,
    };
    byId.set(rn.id, rec);
    byBaseId.set(rn.id, rec);
    indexedList.push(rec);
  }

  // Entry points (deduplicated by pkg + label + filePath)
  const entryMap = new Map<
    string,
    {
      label: string;
      pkgDisplay: string;
      filePath?: string;
      lineNumber?: number;
      unresolvedCount: number;
    }
  >();
  for (const ln of layoutNodes) {
    if (!ln || ln.packageLabel && isExternalReceptorPackage(ln.packageLabel)) {
      continue;
    }
    const isEntry =
      ln.role === "INGRESS" ||
      ln.role === "INGRESS_RETURN" ||
      (typeof ln.entityType === "string" && INGRESS_ENTITY_TYPES.has(ln.entityType));
    if (!isEntry) continue;
    const label = cleanNodeLabel(ln.label ?? ln.rawLabel);
    if (!label) continue;
    const pkgDisplay = displayNameForPkg(ln.packageLabel);
    const ev = extractFirstEvidence(ln.evidence);
    const baseEv = !ev.filePath
      ? extractFirstEvidence(rawById.get(extractBaseEntityId(ln.id))?.evidence)
      : {};
    const filePath = ev.filePath ?? baseEv.filePath;
    const lineNumber = ev.lineNumber ?? baseEv.lineNumber;
    const dedupeKey = `${pkgDisplay}\u0000${label}\u0000${filePath ?? ""}`;
    const prev = entryMap.get(dedupeKey);
    const unresolvedCount =
      typeof ln.unresolvedCount === "number" && ln.unresolvedCount > 0
        ? ln.unresolvedCount
        : 0;
    if (!prev || unresolvedCount > prev.unresolvedCount) {
      entryMap.set(dedupeKey, {
        label,
        pkgDisplay,
        filePath,
        lineNumber,
        unresolvedCount,
      });
    }
  }
  const entryPoints = [...entryMap.values()].sort(
    (a, b) =>
      a.pkgDisplay.localeCompare(b.pkgDisplay) ||
      a.label.localeCompare(b.label) ||
      (a.filePath ?? "").localeCompare(b.filePath ?? ""),
  );

  // Connections (cross-package macro edges, plus intra-package edges fallback)
  const internalMacroEdges = macroEdges
    .filter(
      (e) =>
        e?.sourcePkg &&
        e?.targetPkg &&
        !isExternalReceptorPackage(e.sourcePkg) &&
        !isExternalReceptorPackage(e.targetPkg),
    )
    .map((e) => ({
      source: displayNameForPkg(e.sourcePkg),
      target: displayNameForPkg(e.targetPkg),
      weight: typeof e.weight === "number" && e.weight > 0 ? e.weight : 1,
    }))
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target),
    );

  const externalMacroEdges = macroEdges
    .filter(
      (e) =>
        e?.sourcePkg &&
        e?.targetPkg &&
        (isExternalReceptorPackage(e.sourcePkg) ||
          isExternalReceptorPackage(e.targetPkg)),
    )
    .map((e) => ({
      source: displayNameForPkg(e.sourcePkg),
      target: displayNameForPkg(e.targetPkg),
      weight: typeof e.weight === "number" && e.weight > 0 ? e.weight : 1,
    }))
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target),
    );

  const stationEdgePairs = new Map<string, { source: string; target: string }>();
  if (internalMacroEdges.length === 0) {
    for (const edge of layoutEdges) {
      if (!edge?.sourceId || !edge?.targetId) continue;
      const src = byId.get(edge.sourceId);
      const tgt = byId.get(edge.targetId);
      if (!src || !tgt || !src.label || !tgt.label) continue;
      if (src.label === tgt.label) continue;
      if (isExternalReceptorPackage(tgt.packageDisplay)) continue;
      const key = `${src.label} -> ${tgt.label}`;
      if (!stationEdgePairs.has(key)) {
        stationEdgePairs.set(key, { source: src.label, target: tgt.label });
      }
    }
  }
  const fallbackStationEdges = [...stationEdgePairs.values()].sort(
    (a, b) =>
      a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  );

  // External calls (OPEN_CONNECTOR / EGRESS nodes, excluding cross-package pins)
  const externalCallMap = new Map<
    string,
    {
      label: string;
      pkgDisplay: string;
      filePath?: string;
      lineNumber?: number;
    }
  >();
  for (const ln of layoutNodes) {
    if (!ln || (ln.packageLabel && isExternalReceptorPackage(ln.packageLabel))) {
      continue;
    }
    const rawLbl = cleanText(ln.rawLabel ?? ln.label);
    if (/\(To:\s*[^)]+\)\s*$/i.test(rawLbl)) continue;
    const isExternal =
      ln.ontologyType === "OPEN_CONNECTOR" ||
      (typeof ln.entityType === "string" &&
        EXTERNAL_EGRESS_ENTITY_TYPES.has(ln.entityType));
    if (!isExternal) continue;
    const label = cleanNodeLabel(ln.label ?? ln.rawLabel);
    if (!label) continue;
    const pkgDisplay = displayNameForPkg(ln.packageLabel);
    const ev = extractFirstEvidence(ln.evidence);
    const baseEv = !ev.filePath
      ? extractFirstEvidence(rawById.get(extractBaseEntityId(ln.id))?.evidence)
      : {};
    const filePath = ev.filePath ?? baseEv.filePath;
    const lineNumber = ev.lineNumber ?? baseEv.lineNumber;
    const dedupeKey = `${pkgDisplay}\u0000${label}\u0000${filePath ?? ""}`;
    if (!externalCallMap.has(dedupeKey)) {
      externalCallMap.set(dedupeKey, {
        label,
        pkgDisplay,
        filePath,
        lineNumber,
      });
    }
  }
  const externalCalls = [...externalCallMap.values()].sort(
    (a, b) =>
      a.pkgDisplay.localeCompare(b.pkgDisplay) ||
      a.label.localeCompare(b.label) ||
      (a.filePath ?? "").localeCompare(b.filePath ?? ""),
  );

  // Unresolved hotspots (Principle of Incomplete Truth)
  const unresolvedByStation = new Map<
    string,
    {
      label: string;
      pkgDisplay: string;
      count: number;
      filePath?: string;
      lineNumber?: number;
    }
  >();
  let summedNodeUnresolved = 0;
  for (const ln of layoutNodes) {
    const count =
      typeof ln?.unresolvedCount === "number" && ln.unresolvedCount > 0
        ? ln.unresolvedCount
        : 0;
    if (count === 0) continue;
    const label = cleanNodeLabel(ln.label ?? ln.rawLabel);
    if (!label) continue;
    const pkgDisplay = displayNameForPkg(ln.packageLabel);
    const ev = extractFirstEvidence(ln.evidence);
    const baseEv = !ev.filePath
      ? extractFirstEvidence(rawById.get(extractBaseEntityId(ln.id))?.evidence)
      : {};
    const dedupeKey = `${pkgDisplay}\u0000${label}\u0000${ev.filePath ?? baseEv.filePath ?? ""}`;
    const prev = unresolvedByStation.get(dedupeKey);
    if (!prev) {
      summedNodeUnresolved += count;
      unresolvedByStation.set(dedupeKey, {
        label,
        pkgDisplay,
        count,
        filePath: ev.filePath ?? baseEv.filePath,
        lineNumber: ev.lineNumber ?? baseEv.lineNumber,
      });
    } else if (count > prev.count) {
      summedNodeUnresolved += count - prev.count;
      prev.count = count;
    }
  }
  const unresolvedHotspots = [...unresolvedByStation.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.pkgDisplay.localeCompare(b.pkgDisplay) ||
      a.label.localeCompare(b.label),
  );
  const totalUnresolved =
    typeof health?.unresolvedCallCount === "number"
      ? health.unresolvedCallCount
      : summedNodeUnresolved;

  // Aggregate counts for header overview
  const totalPackages = workspacePackages.length;
  const totalContracts =
    typeof health?.totalContracts === "number"
      ? health.totalContracts
      : layoutNodes.length;
  const totalConnections =
    typeof health?.totalRelationships === "number"
      ? health.totalRelationships
      : layoutEdges.length;
  const totalExternalCalls =
    externalCalls.length > 0
      ? externalCalls.length
      : externalReceptors.length > 0
        ? externalReceptors.length
        : typeof health?.totalOpenConnectors === "number"
          ? health.totalOpenConnectors
          : 0;

  const lines: string[] = [];
  lines.push(`# ${repoName} — Chomp Codebase Summary`);
  lines.push("");
  if (repoUrl) {
    lines.push(`- **Repository:** ${repoUrl}`);
  }
  if (branchName || shortSha) {
    const refParts = [
      branchName ? `\`${branchName}\`` : "",
      shortSha ? `\`${shortSha}\`` : "",
    ].filter(Boolean);
    lines.push(`- **Ref:** ${refParts.join(" @ ")}`);
  }
  lines.push(
    `- **Overview:** ${totalPackages} ${totalPackages === 1 ? "package" : "packages"} · ${totalContracts} ${totalContracts === 1 ? "node" : "nodes"} · ${entryPoints.length} entry ${entryPoints.length === 1 ? "point" : "points"} · ${totalConnections} ${totalConnections === 1 ? "connection" : "connections"} · ${totalExternalCalls} external ${totalExternalCalls === 1 ? "call" : "calls"} · \`? ${totalUnresolved} unresolved\``,
  );

  // 1. Packages
  if (workspacePackages.length > 0) {
    lines.push("");
    lines.push("## Packages");
    for (const pkg of workspacePackages) {
      const b = pkg.bounds;
      const pkgPath = cleanText(b.health?.packagePath);
      const count = b.health?.contractCount ?? b.nodeCount ?? 0;
      const ingress = b.ingressCount ?? 0;
      const egress = b.egressCount ?? 0;
      const pkgUnresolved = b.health?.unresolvedCallCount ?? 0;
      const stats: string[] = [
        `${count} ${count === 1 ? "node" : "nodes"}`,
        `${ingress} entry ${ingress === 1 ? "point" : "points"}`,
        `${egress} ${egress === 1 ? "exit" : "exits"}`,
      ];
      if (pkgUnresolved > 0) {
        stats.push(`\`? ${pkgUnresolved} unresolved\``);
      }
      const pathPart = pkgPath ? ` (\`${pkgPath}\`)` : "";
      const summaryPart = cleanText(b.health?.summary)
        ? ` — ${cleanText(b.health?.summary)}`
        : "";
      lines.push(
        `- **${pkg.displayName}**${pathPart}: ${stats.join(", ")}${summaryPart}`,
      );
    }
  }

  // 2. Entry points
  if (entryPoints.length > 0) {
    lines.push("");
    lines.push("## Entry points");
    const visible = entryPoints.slice(0, MAX_ENTRY_POINTS);
    for (const ep of visible) {
      const pkgTag = ep.pkgDisplay ? ` (${ep.pkgDisplay})` : "";
      const citation = formatSourceCitation(
        repoUrl,
        linkRef,
        ep.filePath,
        ep.lineNumber,
      );
      const unresolvedTag =
        ep.unresolvedCount > 0
          ? ` · \`? ${ep.unresolvedCount} unresolved\``
          : "";
      lines.push(
        `- **\`${ep.label}\`**${pkgTag}${citation ? ` — ${citation}` : ""}${unresolvedTag}`,
      );
    }
    if (entryPoints.length > visible.length) {
      lines.push(
        `- _… +${entryPoints.length - visible.length} more entry points_`,
      );
    }
  }

  // 3. Connections
  if (internalMacroEdges.length > 0 || fallbackStationEdges.length > 0) {
    lines.push("");
    lines.push("## Connections");
    if (internalMacroEdges.length > 0) {
      const visible = internalMacroEdges.slice(0, MAX_CONNECTIONS);
      for (const edge of visible) {
        lines.push(
          `- \`${edge.source}\` -> \`${edge.target}\` (${edge.weight} ${edge.weight === 1 ? "call" : "calls"})`,
        );
      }
      if (internalMacroEdges.length > visible.length) {
        lines.push(
          `- _… +${internalMacroEdges.length - visible.length} more package connections_`,
        );
      }
    } else {
      const visible = fallbackStationEdges.slice(0, MAX_CONNECTIONS);
      for (const edge of visible) {
        lines.push(`- \`${edge.source}\` -> \`${edge.target}\``);
      }
      if (fallbackStationEdges.length > visible.length) {
        lines.push(
          `- _… +${fallbackStationEdges.length - visible.length} more connections_`,
        );
      }
    }
  }

  // 4. External Calls
  if (
    externalMacroEdges.length > 0 ||
    externalCalls.length > 0 ||
    externalReceptors.length > 0
  ) {
    lines.push("");
    lines.push("## External calls");
    for (const edge of externalMacroEdges.slice(0, MAX_EXTERNAL_CALLS)) {
      lines.push(
        `- \`${edge.source}\` -> **${edge.target}** (${edge.weight} ${edge.weight === 1 ? "call" : "calls"})`,
      );
    }
    if (externalMacroEdges.length === 0 && externalReceptors.length > 0) {
      for (const rec of externalReceptors) {
        lines.push(`- **${rec.displayName}**`);
      }
    }
    const visibleCalls = externalCalls.slice(0, MAX_EXTERNAL_CALLS);
    for (const call of visibleCalls) {
      const pkgTag = call.pkgDisplay ? ` (${call.pkgDisplay})` : "";
      const citation = formatSourceCitation(
        repoUrl,
        linkRef,
        call.filePath,
        call.lineNumber,
      );
      lines.push(
        `- \`${call.label}\`${pkgTag}${citation ? ` — ${citation}` : ""}`,
      );
    }
    if (externalCalls.length > visibleCalls.length) {
      lines.push(
        `- _… +${externalCalls.length - visibleCalls.length} more external calls_`,
      );
    }
  }

  // 5. Unresolved calls (Incomplete Truth honesty block)
  lines.push("");
  lines.push("## Unresolved calls");
  lines.push(
    `- \`? ${totalUnresolved} unresolved\` ${totalUnresolved === 1 ? "call" : "calls"} (marked honestly where static analysis cannot prove a target).`,
  );
  if (unresolvedHotspots.length > 0) {
    const visible = unresolvedHotspots.slice(0, MAX_UNRESOLVED_HOTSPOTS);
    for (const spot of visible) {
      const pkgTag = spot.pkgDisplay ? ` (${spot.pkgDisplay})` : "";
      const citation = formatSourceCitation(
        repoUrl,
        linkRef,
        spot.filePath,
        spot.lineNumber,
      );
      lines.push(
        `- **\`${spot.label}\`**${pkgTag}: \`? ${spot.count} unresolved\`${citation ? ` — ${citation}` : ""}`,
      );
    }
    if (unresolvedHotspots.length > visible.length) {
      lines.push(
        `- _… +${unresolvedHotspots.length - visible.length} more nodes with unresolved calls_`,
      );
    }
  }

  // 6. Guided flows
  const activeFlows = (snapshot?.stories?.flows ?? []).filter((flow) =>
    matchesBriefingBranch(flow.branches, branchName || undefined),
  );
  if (activeFlows.length > 0) {
    const totalFlowSteps = activeFlows.reduce(
      (sum, f) => sum + (Array.isArray(f.steps) ? f.steps.length : 0),
      0,
    );
    const compactNarratives = totalFlowSteps > 8;
    lines.push("");
    lines.push("## Guided flows");
    for (const flow of activeFlows) {
      lines.push("");
      lines.push(`### ${cleanText(flow.title)}`);
      const flowSummary = compactNarratives
        ? trimSentence(flow.summary, MAX_BRIEFING_FLOW_SUMMARY_CHARS)
        : cleanText(flow.summary);
      if (flowSummary) {
        lines.push(flowSummary);
      }
      const steps = Array.isArray(flow.steps) ? flow.steps : [];
      steps.forEach((step, idx) => {
        const matched = resolveStepNode(step, byId, byBaseId, indexedList);
        const stepTitle =
          cleanText(step.title) ||
          matched?.label ||
          cleanNodeLabel(step.selector?.symbolName) ||
          step.nodeId ||
          `Step ${idx + 1}`;
        const pkgLabel =
          (step.selector?.packageName
            ? displayNameForPkg(step.selector.packageName)
            : "") ||
          matched?.packageDisplay ||
          "";
        const filePath =
          matched?.filePath ?? normalizeRelFilePath(step.selector?.filePath);
        const lineNumber = matched?.lineNumber;
        const citation = formatSourceCitation(
          repoUrl,
          linkRef,
          filePath,
          lineNumber,
        );
        const badgeTag = cleanText(step.badge) ? ` [${cleanText(step.badge)}]` : "";
        const pkgTag = pkgLabel ? ` (${pkgLabel})` : "";
        lines.push(
          `${idx + 1}. **${stepTitle}**${pkgTag}${badgeTag}${citation ? ` — ${citation}` : ""}`,
        );
        const narrative = compactNarratives
          ? trimSentence(step.narrative, MAX_BRIEFING_STEP_NARRATIVE_CHARS)
          : cleanText(step.narrative);
        if (narrative) {
          lines.push(`   ${narrative}`);
        }
      });
    }
  }

  return `${lines.join("\n")}\n`;
}
