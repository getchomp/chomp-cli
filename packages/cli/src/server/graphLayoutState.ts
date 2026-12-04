import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  CORE_EXTRACTOR_VERSION,
  analyzeTarget,
  compareGraphs,
  computeGraphHealthMetrics,
  detectModelHonestyWarnings,
  isPlanBranchName,
  scopeGraphPlannedStateForBranch,
  validateLayoutPayload,
  type ChompRulesConfig,
  type DiffSummaryStats,
  type EntityOverlayItem,
  type GraphDelta,
  type LayoutData,
  type LayoutEntitlement,
  type RepresentationGraph,
} from "@getchomp/core";
import { createSQLiteStorage } from "@getchomp/db";
import {
  applyActivePluginProjections,
  discoverPluginsInDir,
  getPluginEnvStatus,
  getPluginMcpToolSummaries,
  getPluginStateDirRel,
  isRegisteredStructuralPluginOverlay,
  listChompPlugins,
  loadPluginSettings,
  readPluginLastRun,
} from "@getchomp/mcp";
import {
  runPortHydrationInChildProcess,
  type HydratePortValvesResult,
  type PortHydrationChildHandle,
} from "../ports/portHydrator.js";
import { ansi, loadExcludeWorkspaces } from "../utils/branding.js";
import { resolveActiveBearerToken } from "../utils/credentials.js";
import {
  cleanGitEnv,
  getGitInfoFromFs,
  getGitRepoIdentity,
  listGitBranchesAndWorktrees,
  resolveGitRefCommitAsync,
  resolveRepoName,
  type ResolvedGitRefCommit,
} from "../utils/git.js";
import { readMasterContext } from "../utils/masterContext.js";
import {
  requestStatelessCloudLayout,
  stripEvidenceSnippetsFromGraph,
} from "../visualizer/cloudLayoutClient.js";
import {
  clearDiskLayoutCache,
  clearWorkingTreeFingerprintCache,
} from "../visualizer/layoutCache.js";
import {
  DEFAULT_CLOUD_API_URL,
  hasLocalMasterLayoutEngine,
  loadLocalMasterLayoutEngine,
} from "../visualizer/localEngineBridge.js";
import {
  computeStructureFingerprint,
  overlaysForStructureFingerprint,
  rulesReferenceOverlays,
  snapshotPluginRuns,
  splitOverlays,
  type PluginRunMap,
} from "../visualizer/pluginPresentationApi.js";
import { loadRulesConfig } from "../visualizer/rulesConfig.js";
import {
  LAYOUT_BUILD_STAGES,
  type BuildStatusTracker,
  type LayoutBuildStageDef,
} from "./buildStatusTracker.js";

export interface ActiveUiTarget {
  target: string;
  repoName: string;
  dbPath: string;
}

export interface BaseGraphCacheRecord {
  key: string;
  mtime: number;
  repo: {
    id: string;
    name?: string;
    path?: string;
    commitSha?: string;
    branchName?: string;
  };
  graph: RepresentationGraph;
  /** Every overlay, as stored (used by `/api/overlays`). */
  overlays: EntityOverlayItem[];
  /** Overlays as `/api/layout` and `/api/graph` carry them: plugin presentations deferred to `/api/plugins/*`. */
  structuralOverlays: EntityOverlayItem[];
  /** Overlays carrying a plugin presentation, served separately by `/api/plugins/*` ([PAT-VIS-36]). */
  pluginOverlays: EntityOverlayItem[];
  /** Content fingerprint of the structure; unaffected by plugin writes. */
  structureFp: string;
}

export interface UiServerState {
  port: number;
  resolvedTarget: string;
  repoName: string;
  dbPath: string;
  explicitDbOption?: string;
  pinToResolvedTarget: boolean;
  resolvedIsWorktree: boolean;
  debug: boolean;
  cloudUrl?: string;
  remote: boolean;
  resolvedCloudApiUrl: string;
  isMasterLocalMode: boolean;
  localWebDir: string | null;
  localDaemonUrl: string;
  url: string;
  latestEntitlement?: LayoutEntitlement;
  statusTracker: BuildStatusTracker;
  layoutCache: Map<string, LayoutData>;
  layoutInFlight: Map<string, Promise<LayoutData>>;
  loggedBoardRevisions: Set<string>;
  pluginRuns: PluginRunMap;
  baseGraphCache: BaseGraphCacheRecord | null;
  baseGraphInFlight: Promise<BaseGraphCacheRecord | null> | null;
  liveGraphCache: { key: string; liveGraph: RepresentationGraph } | null;
  workingTreeSnapshotCache: {
    repoPath: string;
    snapshotAt: string;
    wtFingerprint: string;
    liveGraph: RepresentationGraph;
  } | null;
  latestDiffSummary: { fingerprintKey: string; summary: DiffSummaryStats } | null;
  portHydrationInFlight: Promise<HydratePortValvesResult | null> | null;
  activePortHydrationHandle: PortHydrationChildHandle | null;
  portHydrationQueued: boolean;
  portHydrationForceQueued: boolean;
  initialPortHydrationTriggered: boolean;
  designSystemReportCache: { key: string; payload: any } | null;
  viewValidationCache: { key: string; payload: any } | null;
}

export function createUiServerState(params: {
  port: number;
  resolvedTarget: string;
  repoName: string;
  dbPath: string;
  explicitDbOption?: string;
  pinToResolvedTarget?: boolean;
  resolvedIsWorktree?: boolean;
  debug: boolean;
  cloudUrl?: string;
  remote: boolean;
  resolvedCloudApiUrl: string;
  isMasterLocalMode: boolean;
  localWebDir: string | null;
  localDaemonUrl: string;
  url: string;
  statusTracker: BuildStatusTracker;
}): UiServerState {
  return {
    ...params,
    pinToResolvedTarget: Boolean(params.pinToResolvedTarget ?? params.explicitDbOption),
    resolvedIsWorktree: Boolean(params.resolvedIsWorktree),
    latestEntitlement: params.isMasterLocalMode
      ? {
          tier: "master",
          status: "active",
          previewMode: false,
          gatingMode: "early_access",
        }
      : undefined,
    layoutCache: new Map(),
    layoutInFlight: new Map(),
    loggedBoardRevisions: new Set(),
    pluginRuns: new Map(),
    baseGraphCache: null,
    baseGraphInFlight: null,
    liveGraphCache: null,
    workingTreeSnapshotCache: null,
    latestDiffSummary: null,
    portHydrationInFlight: null,
    activePortHydrationHandle: null,
    portHydrationQueued: false,
    portHydrationForceQueued: false,
    initialPortHydrationTriggered: false,
    designSystemReportCache: null,
    viewValidationCache: null,
  };
}

export function getActiveUiTarget(state: UiServerState): ActiveUiTarget {
  if (!state.pinToResolvedTarget && !state.explicitDbOption) {
    const ctx = readMasterContext();
    if (ctx?.activeRepoPath && existsSync(ctx.activeRepoPath)) {
      const tetheredDb = resolve(ctx.activeRepoPath, ".chomp", "graph.db");
      if (existsSync(tetheredDb)) {
        return {
          target: ctx.activeRepoPath,
          repoName: resolveRepoName(ctx.activeRepoPath),
          dbPath: tetheredDb,
        };
      }
    }
  }
  return {
    target: state.resolvedTarget,
    repoName: state.repoName,
    dbPath: state.dbPath,
  };
}

export function cancelActivePortHydration(state: UiServerState): void {
  state.portHydrationQueued = false;
  state.portHydrationForceQueued = false;
  if (state.activePortHydrationHandle) {
    const handle = state.activePortHydrationHandle;
    state.activePortHydrationHandle = null;
    handle.cancel();
  }
}

export function invalidateAllServerCaches(state: UiServerState): void {
  state.layoutCache.clear();
  state.loggedBoardRevisions.clear();
  state.baseGraphCache = null;
  state.baseGraphInFlight = null;
  state.liveGraphCache = null;
  state.workingTreeSnapshotCache = null;
  state.designSystemReportCache = null;
  state.viewValidationCache = null;
  clearWorkingTreeFingerprintCache();
}

export function invalidateAuthCachesOnly(
  state: UiServerState,
  activeDbPath: string,
): void {
  clearDiskLayoutCache(activeDbPath);
  state.layoutCache.clear();
  state.loggedBoardRevisions.clear();
}

export function getCurrentDbMtime(targetDbPath: string): number {
  return existsSync(targetDbPath) ? statSync(targetDbPath).mtimeMs : 0;
}

export function getLocalShimsFileFp(targetRepoPath: string | undefined): string {
  if (!targetRepoPath) return "0";
  const shimsPath = resolve(targetRepoPath, ".chomp", "plugins", "local-shims", "shims.json");
  if (!existsSync(shimsPath)) return "0";
  try {
    const st = statSync(shimsPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "0";
  }
}

export function getAuthModeFingerprint(state: UiServerState): string {
  const activeBearer = resolveActiveBearerToken();
  const bearerTag = activeBearer
    ? createHash("sha1").update(activeBearer).digest("hex").slice(0, 12)
    : "anon";
  return `${state.isMasterLocalMode ? "master" : state.resolvedCloudApiUrl}:${bearerTag}`;
}

export async function loadBaseGraphCached(
  state: UiServerState,
): Promise<BaseGraphCacheRecord | null> {
  const { target: activeTarget, dbPath: activeDbPath } = getActiveUiTarget(state);
  const currentMtime = getCurrentDbMtime(activeDbPath);
  const dbKey = `${activeDbPath}:${currentMtime}`;
  if (state.baseGraphCache && state.baseGraphCache.key === dbKey) {
    return state.baseGraphCache;
  }
  if (state.baseGraphInFlight) {
    return state.baseGraphInFlight;
  }
  state.baseGraphInFlight = (async () => {
    try {
      const storage = createSQLiteStorage(activeDbPath);
      const repos = await storage.listRepositories();
      if (repos.length === 0) {
        await storage.close();
        return null;
      }
      const repo = repos[0];
      const rawGraph = await storage.getRepresentationGraph(repo.id);
      const overlays = await storage.getEntityOverlays(repo.id);
      await storage.close();
      if (!rawGraph) return null;
      const effectiveRepoBranch = repo.branchName ?? rawGraph.branchName;
      const graph = effectiveRepoBranch
        ? scopeGraphPlannedStateForBranch(rawGraph, effectiveRepoBranch)
        : rawGraph;
      // Closing a WAL-mode SQLite connection checkpoints `-wal` into `graph.db`,
      // updating `mtimeMs`. Record the post-close `mtimeMs` so subsequent reads hit cache.
      const postCloseMtime = getCurrentDbMtime(activeDbPath);
      const finalKey = `${activeDbPath}:${postCloseMtime}`;
      const split = splitOverlays(overlays);
      const repoPathForPlugins = repo.path || activeTarget;
      const repoLocalPluginsDir = resolve(repoPathForPlugins, ".chomp", "plugins");
      if (existsSync(repoLocalPluginsDir)) {
        await discoverPluginsInDir(repoLocalPluginsDir);
      }
      state.baseGraphCache = {
        key: finalKey,
        mtime: postCloseMtime,
        repo,
        graph,
        overlays,
        structuralOverlays: split.layout,
        pluginOverlays: split.plugin,
        structureFp: computeStructureFingerprint(
          graph.nodes as any,
          graph.edges as any,
          overlaysForStructureFingerprint(
            split,
            rulesReferenceOverlays(loadRulesConfig(activeDbPath).customRules as any),
            isRegisteredStructuralPluginOverlay,
          ),
        ),
      };
      return state.baseGraphCache;
    } finally {
      state.baseGraphInFlight = null;
    }
  })();
  return state.baseGraphInFlight;
}

export function hydratePluginRunsForRepo(state: UiServerState, repoPath?: string) {
  const snap = snapshotPluginRuns(state.pluginRuns);
  if (!repoPath) return snap;
  for (const p of listChompPlugins()) {
    const mem = snap[p.name];
    if (mem?.state === "running") continue;
    const disk = readPluginLastRun(repoPath, p.name);
    if (!disk) continue;
    if (!mem || !mem.finishedAt || disk.finishedAt >= mem.finishedAt) {
      snap[p.name] = {
        state: disk.status === "error" ? "error" : "idle",
        startedAt: disk.startedAt,
        finishedAt: disk.finishedAt,
        ...(disk.error ? { error: disk.error } : {}),
      };
    }
  }
  return snap;
}

export function getPluginRegistryMeta(repoPath?: string) {
  return listChompPlugins().map((p) => {
    const settings = p.settingsSchema ? loadPluginSettings(repoPath, p) : undefined;
    const envStatus = settings ? getPluginEnvStatus(p, settings) : undefined;
    const lastRun = readPluginLastRun(repoPath, p.name);
    let applicability:
      | { applicable: boolean; reason?: string; hudStatus?: string }
      | undefined;
    if (repoPath && typeof p.checkApplicability === "function") {
      try {
        applicability = p.checkApplicability(repoPath);
      } catch {
        applicability = undefined;
      }
    }
    return {
      name: p.name,
      displayName: p.displayName,
      description: p.description,
      version: p.version,
      ...(p.order !== undefined ? { order: p.order } : {}),
      layer: p.layer as string,
      defaultEnabled: p.defaultEnabled ?? true,
      ...(applicability && applicability.applicable === false
        ? {
            applicable: false,
            ...(applicability.reason
              ? { inapplicableReason: applicability.reason }
              : {}),
            ...(applicability.hudStatus
              ? { inapplicableHudStatus: applicability.hudStatus }
              : {}),
          }
        : {}),
      ...(p.inspectorScopes ? { inspectorScopes: p.inspectorScopes } : {}),
      stateDir: getPluginStateDirRel(p.name),
      ...(p.settingsSchema ? { settingsSchema: p.settingsSchema } : {}),
      ...(settings ? { settings } : {}),
      ...(envStatus ? { envStatus } : {}),
      ...(p.mcpTools && p.mcpTools.length > 0 ? { mcpTools: getPluginMcpToolSummaries(p) } : {}),
      ...(lastRun
        ? {
            lastRun: {
              status: lastRun.status,
              startedAt: lastRun.startedAt,
              finishedAt: lastRun.finishedAt,
              durationMs: lastRun.durationMs,
              ...(lastRun.overlayCount !== undefined ? { overlayCount: lastRun.overlayCount } : {}),
              ...(lastRun.presentationWarnings.length > 0
                ? { presentationWarnings: lastRun.presentationWarnings }
                : {}),
              ...(lastRun.error ? { error: lastRun.error } : {}),
            },
          }
        : {}),
    };
  });
}

export function getDirtyRepoPathsForDiff(repoPath: string): Set<string> | null {
  try {
    const out = execSync("git status --porcelain -uall", {
      cwd: repoPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const dirty = new Set<string>();
    for (const line of out.split("\n")) {
      if (!line) continue;
      const raw = line.slice(3).trim();
      if (!raw) continue;
      if (raw.includes(" -> ")) {
        const [orig, dest] = raw.split(" -> ");
        if (orig) dirty.add(orig.trim().replace(/\\/g, "/"));
        if (dest) dirty.add(dest.trim().replace(/\\/g, "/"));
      } else {
        dirty.add(raw.replace(/\\/g, "/"));
      }
    }
    return dirty;
  } catch {
    return null;
  }
}

export function getChangedRepoPathsBetweenCommits(
  repoPath: string,
  baseSha: string,
  targetSha: string,
): Set<string> | null {
  const cleanBase = baseSha.trim();
  const cleanTarget = targetSha.trim();
  if (!cleanBase || !cleanTarget) return null;
  if (cleanBase === cleanTarget) return new Set<string>();
  try {
    const out = execFileSync(
      "git",
      ["diff", "--name-only", `${cleanBase}..${cleanTarget}`],
      {
        cwd: repoPath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: cleanGitEnv(),
      },
    );
    const changed = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        changed.add(trimmed.replace(/\\/g, "/"));
      }
    }
    return changed;
  } catch {
    return null;
  }
}

export function resolveScopedDiffPaths(
  repoPath: string,
  baseSha: string | undefined,
  targetSha: string | undefined,
  isWorkingTree: boolean,
): Set<string> | null {
  const wtDirty = getDirtyRepoPathsForDiff(repoPath);
  const headSha = getGitInfoFromFs(repoPath).commitSha?.trim();
  const shaMatches = (a?: string, b?: string) =>
    Boolean(a && b && (a.startsWith(b) || b.startsWith(a)));

  if (isWorkingTree) {
    if (!wtDirty) return null;
    if (baseSha && headSha && !shaMatches(headSha, baseSha.trim())) {
      const headDiff = getChangedRepoPathsBetweenCommits(repoPath, baseSha, headSha);
      if (!headDiff) return null;
      for (const p of headDiff) wtDirty.add(p);
    }
    return wtDirty;
  }

  if (!baseSha || !targetSha) return null;
  const branchDiff = getChangedRepoPathsBetweenCommits(repoPath, baseSha, targetSha);
  if (!branchDiff) return null;
  const scoped = new Set<string>(branchDiff);
  if (wtDirty) {
    for (const p of wtDirty) scoped.add(p);
  }
  if (
    headSha &&
    !shaMatches(headSha, baseSha.trim()) &&
    !shaMatches(headSha, targetSha.trim())
  ) {
    const headToBase = getChangedRepoPathsBetweenCommits(repoPath, headSha, baseSha);
    if (!headToBase) return null;
    for (const p of headToBase) scoped.add(p);
  }
  return scoped;
}

export function readGitBlobForDiff(
  repoPath: string,
  commitSha: string,
  relPath: string,
  dirtyPaths: Set<string> | null,
): string | null {
  const normRel = relPath.replace(/\\/g, "/").replace(/^\.?\//, "");
  if (dirtyPaths && !dirtyPaths.has(normRel)) {
    const absPath = resolve(repoPath, normRel);
    try {
      return existsSync(absPath) ? readFileSync(absPath, "utf8") : null;
    } catch {
      // Fall back to git show if disk read fails
    }
  }
  try {
    return execFileSync("git", ["show", `${commitSha}:${normRel}`], {
      cwd: repoPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cleanGitEnv(),
    });
  } catch {
    return null;
  }
}

export function hasGitCommitForDiff(
  repoPath: string,
  commitSha: string | undefined,
): commitSha is string {
  if (!commitSha || !/^[0-9a-f]{7,40}$/i.test(commitSha.trim())) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${commitSha.trim()}^{commit}`], {
      cwd: repoPath,
      stdio: ["ignore", "ignore", "ignore"],
      env: cleanGitEnv(),
    });
    return true;
  } catch {
    return false;
  }
}

function filterToUserScopeGraph(raw: RepresentationGraph): RepresentationGraph {
  const userNodes = raw.nodes.filter((n) => (n.scope ?? "USER") === "USER");
  const userNodeIds = new Set(userNodes.map((n) => n.id));
  return {
    ...raw,
    nodes: userNodes,
    edges: raw.edges
      .filter((e) => (e.scope ?? "USER") === "USER")
      .map((e) =>
        e.targetId && !userNodeIds.has(e.targetId)
          ? { ...e, targetId: undefined }
          : e,
      ),
  };
}

export function extractFilteredLiveUserGraph(repoPath: string): RepresentationGraph {
  const excludeWorkspaces = loadExcludeWorkspaces(repoPath);
  const rawLive = analyzeTarget(
    repoPath,
    CORE_EXTRACTOR_VERSION,
    undefined,
    excludeWorkspaces,
  );
  return filterToUserScopeGraph(rawLive);
}

export interface ResolvedRefGraphResult {
  ref: string;
  commitSha: string;
  fullCommitSha: string;
  branchName?: string;
  commitMessage?: string;
  graph: RepresentationGraph;
  tier: "memory" | "disk-cache" | "worktree-db" | "git-archive";
}

export interface InMemoryBaseGraphContext {
  activeDbPath: string;
  baseData: BaseGraphCacheRecord;
  activeCommitSha?: string;
  workingTreeDirty?: boolean;
}

const MAX_REF_GRAPH_CACHE_FILES = 12;

function refGraphCacheFilename(fullCommitSha: string, branchOrRef?: string): string {
  const prefix = isPlanBranchName(branchOrRef) ? "ref-graph-plan-" : "ref-graph-";
  return `${prefix}${fullCommitSha.slice(0, 12)}.json`;
}

function writeRefGraphDiskCache(
  cacheDir: string,
  fullCommitSha: string,
  commitMessage: string | undefined,
  graph: RepresentationGraph,
  branchOrRef?: string,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const cachePath = join(
      cacheDir,
      refGraphCacheFilename(fullCommitSha, branchOrRef ?? graph.branchName),
    );
    writeFileSync(
      cachePath,
      JSON.stringify({
        extractorVersion: CORE_EXTRACTOR_VERSION,
        fullCommitSha,
        commitMessage,
        savedAt: new Date().toISOString(),
        graph,
      }),
      "utf8",
    );
    const entries = readdirSync(cacheDir)
      .filter((f) => f.startsWith("ref-graph-") && f.endsWith(".json"))
      .map((f) => {
        const full = join(cacheDir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(MAX_REF_GRAPH_CACHE_FILES)) {
      try {
        unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // Non-fatal if cache dir is read-only
  }
}

export function seedRefGraphDiskCache(params: {
  repoPath: string;
  dbPath: string;
  fullCommitSha: string;
  branchName?: string;
  commitMessage?: string;
  graph: RepresentationGraph;
}): void {
  const cleanSha = params.fullCommitSha.trim();
  if (!/^[0-9a-f]{40}$/i.test(cleanSha)) return;
  const filtered = filterToUserScopeGraph({
    ...params.graph,
    commitSha: cleanSha,
    ...(params.branchName ? { branchName: params.branchName } : {}),
  });
  const localCacheDir = join(dirname(params.dbPath), "cache");
  writeRefGraphDiskCache(localCacheDir, cleanSha, params.commitMessage, filtered);

  const identity = getGitRepoIdentity(params.repoPath);
  if (
    identity?.isLinkedWorktree &&
    identity.primaryRepoRoot &&
    existsSync(resolve(identity.primaryRepoRoot, ".chomp"))
  ) {
    const sharedCacheDir = resolve(identity.primaryRepoRoot, ".chomp", "cache");
    if (resolve(sharedCacheDir) !== resolve(localCacheDir)) {
      writeRefGraphDiskCache(sharedCacheDir, cleanSha, params.commitMessage, filtered);
    }
  }
}

export function tryReuseInMemoryBaseGraph(
  ctx: InMemoryBaseGraphContext,
  refInfo: ResolvedGitRefCommit,
): ResolvedRefGraphResult | null {
  const { activeDbPath, baseData, activeCommitSha, workingTreeDirty } = ctx;
  if (
    baseData.graph.extractorVersion &&
    baseData.graph.extractorVersion !== CORE_EXTRACTOR_VERSION
  ) {
    return null;
  }

  let snapCommitSha: string | undefined;
  const snapPath = resolve(dirname(activeDbPath), "base_snapshot.json");
  if (existsSync(snapPath)) {
    try {
      const snap = JSON.parse(readFileSync(snapPath, "utf8"));
      if (snap?.workingTreeDirty === true) return null;
      if (typeof snap?.commitSha === "string" && snap.commitSha.trim()) {
        snapCommitSha = snap.commitSha.trim();
      }
    } catch {
      // Ignore malformed base_snapshot.json
    }
  } else if (workingTreeDirty === true) {
    return null;
  }

  const recordedSha = (
    snapCommitSha ??
    baseData.repo.commitSha ??
    baseData.graph.commitSha ??
    (!existsSync(snapPath) && !workingTreeDirty ? activeCommitSha : undefined)
  )?.trim();

  if (
    !recordedSha ||
    (!refInfo.fullCommitSha.startsWith(recordedSha) &&
      !recordedSha.startsWith(refInfo.fullCommitSha))
  ) {
    return null;
  }

  const targetBranchOrRef = refInfo.branchName || refInfo.ref;
  const targetIsPlan = isPlanBranchName(targetBranchOrRef);
  const baseBranchName = baseData.repo.branchName ?? baseData.graph.branchName;
  // Never reuse a non-plan base graph (whose planned metadata was stripped) to satisfy a `plan/*` ref
  if (targetIsPlan && baseBranchName && !isPlanBranchName(baseBranchName)) {
    return null;
  }

  const rawFiltered = filterToUserScopeGraph({
    ...baseData.graph,
    commitSha: refInfo.fullCommitSha,
    ...(refInfo.branchName ? { branchName: refInfo.branchName } : {}),
  });
  const filtered = scopeGraphPlannedStateForBranch(rawFiltered, targetBranchOrRef);

  return {
    ref: refInfo.ref,
    commitSha: refInfo.commitSha,
    fullCommitSha: refInfo.fullCommitSha,
    ...(refInfo.branchName ? { branchName: refInfo.branchName } : {}),
    ...(refInfo.commitMessage ? { commitMessage: refInfo.commitMessage } : {}),
    graph: filtered,
    tier: "memory",
  };
}

function worktreeHasAlignedPackageName(wtPath: string, repoPath: string): boolean {
  if (basename(resolve(wtPath)) === basename(resolve(repoPath))) return true;
  try {
    const pkgJsonPath = resolve(wtPath, "package.json");
    if (!existsSync(pkgJsonPath)) return false;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    return Boolean(typeof pkg?.name === "string" && pkg.name.trim());
  } catch {
    return false;
  }
}

/**
 * Resolves the Layer 0 `RepresentationGraph` for any committed Git branch or SHA
 * using a 4-tier fast path:
 *   0. Clean in-memory `baseData.graph` match (`0ms` memory hit)
 *   1. `.chomp/cache/ref-graph-<sha12>.json` (`<5ms` disk hit across local or primary worktree cache)
 *   2. Checked-out local Git worktree `.chomp/graph.db` matching `fullCommitSha` (`<15ms` SQLite hit)
 *   3. Clean `git archive <sha>` extraction + `analyzeTarget`, persisted to `.chomp/cache/`
 */
export async function resolveCommittedRefGraph(
  repoPath: string,
  refOrBranch: string,
  options?: {
    dbPath?: string;
    forceRefresh?: boolean;
    resolvedRef?: ResolvedGitRefCommit | null;
    inMemoryBase?: InMemoryBaseGraphContext;
  },
): Promise<ResolvedRefGraphResult> {
  const resolved =
    options?.resolvedRef ?? (await resolveGitRefCommitAsync(repoPath, refOrBranch));
  if (!resolved) {
    throw new Error(`Unable to resolve git ref '${refOrBranch}' in ${repoPath}`);
  }
  const { fullCommitSha, commitSha, branchName, commitMessage } = resolved;

  // Tier 0: Clean in-memory baseData.graph hit (0ms)
  if (!options?.forceRefresh && options?.inMemoryBase) {
    const memHit = tryReuseInMemoryBaseGraph(options.inMemoryBase, {
      ...resolved,
      ref: refOrBranch,
    });
    if (memHit) {
      return memHit;
    }
  }

  const effectiveRefName = branchName || refOrBranch;
  const targetIsPlan = isPlanBranchName(effectiveRefName);
  const cacheDir = options?.dbPath
    ? join(dirname(options.dbPath), "cache")
    : resolve(repoPath, ".chomp", "cache");
  const cacheFilename = refGraphCacheFilename(fullCommitSha, effectiveRefName);
  const candidateCachePaths = [join(cacheDir, cacheFilename)];
  const identity = getGitRepoIdentity(repoPath);
  if (identity?.primaryRepoRoot) {
    const sharedPath = join(
      resolve(identity.primaryRepoRoot, ".chomp", "cache"),
      cacheFilename,
    );
    if (!candidateCachePaths.includes(sharedPath)) {
      candidateCachePaths.push(sharedPath);
    }
  }

  // Tier 1: Disk cache hit (<5ms)
  if (!options?.forceRefresh) {
    for (const refCachePath of candidateCachePaths) {
      if (!existsSync(refCachePath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(refCachePath, "utf8"));
        if (
          parsed?.extractorVersion === CORE_EXTRACTOR_VERSION &&
          parsed?.fullCommitSha === fullCommitSha &&
          parsed?.graph &&
          Array.isArray(parsed.graph.nodes)
        ) {
          return {
            ref: refOrBranch,
            commitSha,
            fullCommitSha,
            branchName,
            commitMessage: commitMessage ?? parsed.commitMessage,
            graph: scopeGraphPlannedStateForBranch(
              parsed.graph as RepresentationGraph,
              effectiveRefName,
            ),
            tier: "disk-cache",
          };
        }
      } catch {
        // Fall through to next cache path / Tier 2 / Tier 3 on corrupt cache entry
      }
    }
  }

  // Tier 2: Active worktree .chomp/graph.db hit (<15ms)
  try {
    const gitTargets = await listGitBranchesAndWorktrees(repoPath);
    const candidateWorktrees = gitTargets.branches
      .filter(
        (b) =>
          b.worktreePath &&
          b.hasCachedGraphDb &&
          (b.fullCommitSha === fullCommitSha || b.name === refOrBranch),
      )
      .map((b) => b.worktreePath!);

    const selfDb = resolve(repoPath, ".chomp", "graph.db");
    if (existsSync(selfDb) && !candidateWorktrees.includes(resolve(repoPath))) {
      candidateWorktrees.push(resolve(repoPath));
    }

    for (const wtPath of candidateWorktrees) {
      if (!worktreeHasAlignedPackageName(wtPath, repoPath)) continue;
      const wtDbPath = resolve(wtPath, ".chomp", "graph.db");
      if (!existsSync(wtDbPath)) continue;
      const snapPath = resolve(wtPath, ".chomp", "base_snapshot.json");
      if (existsSync(snapPath)) {
        try {
          const snap = JSON.parse(readFileSync(snapPath, "utf8"));
          if (snap?.workingTreeDirty === true) continue;
        } catch {
          // Ignore malformed snapshot metadata
        }
      }
      const storage = createSQLiteStorage(wtDbPath);
      try {
        const repos = await storage.listRepositories();
        const repoRec = repos[0];
        if (!repoRec?.commitSha) continue;
        const recSha = repoRec.commitSha.trim();
        if (!fullCommitSha.startsWith(recSha) && !recSha.startsWith(fullCommitSha)) {
          continue;
        }
        const dbGraph = await storage.getRepresentationGraph(repoRec.id);
        const recBranch = repoRec.branchName ?? dbGraph?.branchName;
        if (
          dbGraph &&
          (!dbGraph.extractorVersion || dbGraph.extractorVersion === CORE_EXTRACTOR_VERSION) &&
          !(targetIsPlan && recBranch && !isPlanBranchName(recBranch))
        ) {
          const rawFiltered = filterToUserScopeGraph({
            ...dbGraph,
            commitSha: fullCommitSha,
            ...(branchName ? { branchName } : {}),
          });
          const filtered = scopeGraphPlannedStateForBranch(rawFiltered, effectiveRefName);
          writeRefGraphDiskCache(
            cacheDir,
            fullCommitSha,
            commitMessage,
            filtered,
            effectiveRefName,
          );
          return {
            ref: refOrBranch,
            commitSha,
            fullCommitSha,
            branchName,
            commitMessage,
            graph: filtered,
            tier: "worktree-db",
          };
        }
      } finally {
        await storage.close();
      }
    }
  } catch {
    // Fall through to Tier 3 git archive extraction
  }

  // Tier 3: Clean git archive extraction + analyzeTarget + disk cache persistence
  const excludeWorkspaces = loadExcludeWorkspaces(repoPath);
  const tempDir = join(
    tmpdir(),
    `chomp-ref-${fullCommitSha.slice(0, 12)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  const archiveRoot = join(tempDir, basename(resolve(repoPath)) || "repo");
  mkdirSync(archiveRoot, { recursive: true });

  try {
    const archiveBuf = execFileSync("git", ["archive", "--format=tar", fullCommitSha], {
      cwd: repoPath,
      env: cleanGitEnv(),
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    execFileSync("tar", ["-x", "-C", archiveRoot], {
      input: archiveBuf,
      stdio: ["pipe", "ignore", "ignore"],
    });

    const rawGraph = analyzeTarget(
      archiveRoot,
      CORE_EXTRACTOR_VERSION,
      fullCommitSha,
      excludeWorkspaces,
      { branchName: effectiveRefName },
    );
    const filtered = scopeGraphPlannedStateForBranch(
      filterToUserScopeGraph({
        ...rawGraph,
        commitSha: fullCommitSha,
        ...(branchName ? { branchName } : {}),
      }),
      effectiveRefName,
    );
    writeRefGraphDiskCache(
      cacheDir,
      fullCommitSha,
      commitMessage,
      filtered,
      effectiveRefName,
    );
    return {
      ref: refOrBranch,
      commitSha,
      fullCommitSha,
      branchName,
      commitMessage,
      graph: filtered,
      tier: "git-archive",
    };
  } finally {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export function resolveWorkingTreeSnapshotGraph(
  state: UiServerState,
  repoPath: string,
  wtFingerprint: string,
  forceRefresh = false,
): { snapshotAt: string; liveGraph: RepresentationGraph } {
  const absRepo = resolve(repoPath);
  if (
    !forceRefresh &&
    state.workingTreeSnapshotCache &&
    state.workingTreeSnapshotCache.repoPath === absRepo
  ) {
    return {
      snapshotAt: state.workingTreeSnapshotCache.snapshotAt,
      liveGraph: state.workingTreeSnapshotCache.liveGraph,
    };
  }
  const liveGraph = extractFilteredLiveUserGraph(absRepo);
  const snapshotAt = new Date().toISOString();
  state.workingTreeSnapshotCache = {
    repoPath: absRepo,
    snapshotAt,
    wtFingerprint,
    liveGraph,
  };
  return { snapshotAt, liveGraph };
}

export interface BuildLayoutDiffOptions {
  baseGraph?: RepresentationGraph;
  baseCommitSha?: string;
  baseFullCommitSha?: string;
  baseRef?: string;
  baseCommitMessage?: string;
  targetGraph?: RepresentationGraph;
  targetCommitSha?: string;
  targetFullCommitSha?: string;
  targetRef?: string;
  targetCommitMessage?: string;
  isWorkingTreeSnapshot?: boolean;
  snapshotAt?: string;
}

const yieldEventLoop = () =>
  new Promise<void>((resolveYield) => setImmediate(resolveYield));

export async function buildLayout(
  graph: RepresentationGraph,
  repoPath: string | undefined,
  diffMode: boolean,
  repoName = "repository",
  cachedLiveGraph?: RepresentationGraph,
  rulesConfig?: ChompRulesConfig,
  overlays?: EntityOverlayItem[],
  debugMode = false,
  cloudApiUrl?: string,
  onStage?: (stage: LayoutBuildStageDef) => void | Promise<void>,
  remoteMode = false,
  diffOptions?: BuildLayoutDiffOptions,
): Promise<{ layout: LayoutData; liveGraph?: RepresentationGraph }> {
  const reportStage = async (idx: number) => {
    if (!onStage) return;
    await onStage(LAYOUT_BUILD_STAGES[idx]);
    await yieldEventLoop();
  };

  await reportStage(0);
  const overlayLayers = rulesConfig?.overlayLayers;
  let targetGraph = applyActivePluginProjections(graph, {
    repoPath,
    overlays: overlays ?? [],
    overlayLayers,
  });
  let diffDelta: GraphDelta | undefined;
  let resolvedLiveGraph: RepresentationGraph | undefined =
    diffOptions?.targetGraph ?? cachedLiveGraph;

  if (diffMode && repoPath && existsSync(repoPath)) {
    const baseRawGraph = diffOptions?.baseGraph ?? graph;
    const baseSha =
      diffOptions?.baseFullCommitSha ??
      diffOptions?.baseCommitSha ??
      baseRawGraph.commitSha;

    if (!resolvedLiveGraph) {
      resolvedLiveGraph = extractFilteredLiveUserGraph(repoPath);
    }

    const isWorkingTree = diffOptions?.isWorkingTreeSnapshot ?? !diffOptions?.targetFullCommitSha;
    const targetSha = diffOptions?.targetFullCommitSha ?? diffOptions?.targetCommitSha;
    const scopedDiffPaths = resolveScopedDiffPaths(
      repoPath,
      baseSha,
      targetSha,
      isWorkingTree,
    );
    const baseForDiff = hasGitCommitForDiff(repoPath, baseSha)
      ? applyActivePluginProjections(baseRawGraph, {
          repoPath,
          overlayLayers,
          readRepoFileOverride: (rel) =>
            readGitBlobForDiff(repoPath, baseSha.trim(), rel, scopedDiffPaths),
        })
      : baseRawGraph;

    const projectedLiveGraph =
      !isWorkingTree && hasGitCommitForDiff(repoPath, targetSha)
        ? applyActivePluginProjections(resolvedLiveGraph, {
            repoPath,
            overlayLayers,
            readRepoFileOverride: (rel) =>
              readGitBlobForDiff(repoPath, targetSha.trim(), rel, scopedDiffPaths),
          })
        : applyActivePluginProjections(resolvedLiveGraph, {
            repoPath,
            overlayLayers,
          });

    diffDelta = compareGraphs(baseForDiff, projectedLiveGraph);

    const removedNodes = Object.values(diffDelta.nodes)
      .filter((entry) => entry.status === "REMOVED" && entry.base)
      .map((entry) => entry.base!);
    const removedEdges = Object.values(diffDelta.edges)
      .filter((entry) => entry.status === "REMOVED" && entry.base)
      .map((entry) => entry.base!);

    targetGraph = {
      ...projectedLiveGraph,
      nodes: [...projectedLiveGraph.nodes, ...removedNodes],
      edges: [...projectedLiveGraph.edges, ...removedEdges],
    };
  }

  const enrichDiffSummaryMeta = (summary: DiffSummaryStats | undefined): DiffSummaryStats | undefined => {
    if (!summary) return undefined;
    return {
      ...summary,
      ...(diffOptions?.baseCommitSha ? { baseCommitSha: diffOptions.baseCommitSha } : {}),
      ...(diffOptions?.baseRef ? { baseRef: diffOptions.baseRef } : {}),
      ...(diffOptions?.baseCommitMessage ? { baseCommitMessage: diffOptions.baseCommitMessage } : {}),
      ...(diffOptions?.targetCommitSha ? { targetCommitSha: diffOptions.targetCommitSha } : {}),
      ...(diffOptions?.targetRef ? { targetRef: diffOptions.targetRef } : {}),
      ...(diffOptions?.targetCommitMessage
        ? { targetCommitMessage: diffOptions.targetCommitMessage }
        : {}),
      ...(diffOptions?.isWorkingTreeSnapshot !== undefined
        ? { isWorkingTreeSnapshot: diffOptions.isWorkingTreeSnapshot }
        : {}),
      ...(diffOptions?.snapshotAt ? { snapshotAt: diffOptions.snapshotAt } : {}),
    };
  };

  // Strip raw source code snippets from evidence so only filePath:lineNumber is exposed
  targetGraph = stripEvidenceSnippetsFromGraph(targetGraph);
  const repoModelWarnings = detectModelHonestyWarnings(targetGraph, { repoPath });

  const hasLocalMaster = hasLocalMasterLayoutEngine();
  const explicitCloudUrl = (
    cloudApiUrl ??
    process.env.CHOMP_LAYOUT_API_URL ??
    ""
  ).trim();
  const shouldUseRemoteCloud =
    remoteMode || Boolean(explicitCloudUrl) || !hasLocalMaster;

  if (shouldUseRemoteCloud) {
    const targetCloudUrl = explicitCloudUrl || DEFAULT_CLOUD_API_URL;
    try {
      await reportStage(1);
      await reportStage(2);
      await reportStage(3);
      const cloudLayout = await requestStatelessCloudLayout(
        targetGraph,
        repoName,
        diffDelta,
        rulesConfig,
        overlays,
        {
          cloudApiUrl: targetCloudUrl,
          remote: true,
        },
      );
      if (cloudLayout.diffSummary) {
        cloudLayout.diffSummary = enrichDiffSummaryMeta(cloudLayout.diffSummary);
      }
      if (repoModelWarnings.length > 0) {
        cloudLayout.modelWarnings = repoModelWarnings;
      } else {
        delete cloudLayout.modelWarnings;
      }
      await reportStage(4);
      return { layout: cloudLayout, liveGraph: resolvedLiveGraph };
    } catch (cloudErr: any) {
      if (!hasLocalMaster || remoteMode) {
        throw cloudErr;
      }
      console.warn(
        `  ${ansi.yellowBold("⚠")} Cloud layout worker (${targetCloudUrl}) unreachable (${cloudErr?.cause?.code || cloudErr?.message || "fetch error"}) — falling back to local master layout pipeline.`,
      );
    }
  }

  const {
    runStoryTracer,
    runZipMerge,
    runGridMapper,
    writeMatrixCsv,
    writeLayoutCsv,
  } = await loadLocalMasterLayoutEngine();

  // Stage 1 — Story Tracer: entity-level DFS over the v4 graph → Story[]
  await reportStage(1);
  const storyGraph = runStoryTracer(targetGraph, diffDelta, rulesConfig, overlays);
  const verbosePipelineLogs = debugMode || process.env.CHOMP_DEBUG_LAYOUT === "1";

  if (verbosePipelineLogs) {
    console.log(
      `  📖  Stories: ${storyGraph.stories.length} | ` +
        `Raw nodes: ${storyGraph.totalRawNodeCount} | ` +
        `Orphans: ${storyGraph.orphanNodes.length}`,
    );
  }

  // Stage 2 — Zip Merge: badge utilities, merge shared terminals
  await reportStage(2);
  const mergedGraph = runZipMerge(storyGraph);

  if (verbosePipelineLogs) {
    console.log(
      `  🔗  Anchors: ${mergedGraph.anchorCount} | ` +
        `Badged: ${mergedGraph.badgedCount} | ` +
        `Stories after merge: ${mergedGraph.stories.length}`,
    );
  }

  if (debugMode) {
    writeMatrixCsv(mergedGraph);
  }

  // Stage 3 — Grid Mapper: assign x/y coordinates
  await reportStage(3);
  const layoutData = runGridMapper(mergedGraph, rulesConfig);
  layoutData.repoName = repoName;
  layoutData.entitlement = {
    tier: "master",
    status: "active",
    previewMode: false,
    gatingMode: "early_access",
  };
  if (overlays) {
    layoutData.overlays = overlays;
  }
  layoutData.islandNodes = storyGraph.orphanNodes.map((o, idx) => ({
    ...o,
    role: "ISLAND" as const,
    x: 0,
    y: idx * 36,
    width: 240,
    height: 32,
  }));

  await reportStage(4);
  const { systemHealth, packageHealthByPkg } = computeGraphHealthMetrics(
    targetGraph,
    repoName,
    storyGraph.orphanNodes,
    layoutData,
    overlays,
  );
  layoutData.healthSummary = systemHealth;
  if (repoModelWarnings.length > 0) {
    layoutData.modelWarnings = repoModelWarnings;
  }
  if (layoutData.packageBounds) {
    for (const [pkg, bounds] of Object.entries(layoutData.packageBounds)) {
      if (packageHealthByPkg[pkg]) {
        bounds.health = packageHealthByPkg[pkg];
      }
    }
  }
  if (diffDelta) {
    const renderedNodes = layoutData.nodes.filter((n) => !n.isPackage);
    layoutData.diffSummary = enrichDiffSummaryMeta({
      baseCommitSha: diffDelta.baseCommitSha,
      addedNodes: renderedNodes.filter((n) => n.diffStatus === "ADDED").length,
      modifiedNodes: renderedNodes.filter((n) => n.diffStatus === "MODIFIED").length,
      removedNodes: renderedNodes.filter((n) => n.diffStatus === "REMOVED").length,
      addedEdges: layoutData.edges.filter((e) => e.diffStatus === "ADDED").length,
      modifiedEdges: layoutData.edges.filter((e) => e.diffStatus === "MODIFIED").length,
      removedEdges: layoutData.edges.filter((e) => e.diffStatus === "REMOVED").length,
    });
  }

  if (debugMode) {
    writeLayoutCsv(layoutData);
  }
  delete (layoutData as any).cliStories;

  // Stage 4 — Visual Rules Ledger validation
  const lintIssues = validateLayoutPayload(layoutData);
  const fatalErrors = lintIssues.filter((msg) => !msg.includes("[PAT-VIS-07]"));
  const warnings = lintIssues.filter((msg) => msg.includes("[PAT-VIS-07]"));
  if (warnings.length > 0 && verbosePipelineLogs) {
    console.warn("  ⚠️  Visual Linter Warnings:", warnings);
  }
  if (fatalErrors.length > 0) {
    console.error("Visual Linter Failed:", fatalErrors);
    throw Object.assign(new Error("Layout generation failed rules ledger"), {
      lintErrors: fatalErrors,
    });
  }

  return { layout: layoutData, liveGraph: resolvedLiveGraph };
}

/**
 * Speed 2 Background Port Valve Verification (`[PAT-VIS-14]`, `[PAT-DB-03]`).
 * Runs in an isolated forked child process so TypeScript compilation never blocks the UI event loop.
 */
export function scheduleBackgroundPortHydration(
  state: UiServerState,
  force = false,
): Promise<HydratePortValvesResult | null> {
  if (state.portHydrationInFlight) {
    state.portHydrationQueued = true;
    state.portHydrationForceQueued = state.portHydrationForceQueued || force;
    return state.portHydrationInFlight;
  }

  const { target: activeTarget, dbPath: activeDbPath } = getActiveUiTarget(state);
  if (!existsSync(activeDbPath)) {
    return Promise.resolve(null);
  }

  const handle = runPortHydrationInChildProcess({
    dbPath: activeDbPath,
    repoPath: activeTarget,
    force,
  });
  state.activePortHydrationHandle = handle;

  state.portHydrationInFlight = handle.promise.then(async (result) => {
    if (state.activePortHydrationHandle === handle) {
      state.activePortHydrationHandle = null;
    }
    if (result && (result.hydratedCount > 0 || result.prunedCount > 0)) {
      invalidateAllServerCaches(state);
    }
    state.portHydrationInFlight = null;
    if (state.portHydrationQueued) {
      const nextForce = state.portHydrationForceQueued;
      state.portHydrationQueued = false;
      state.portHydrationForceQueued = false;
      return scheduleBackgroundPortHydration(state, nextForce);
    }
    return result;
  });

  return state.portHydrationInFlight;
}

export function triggerInitialPortHydrationAfterLayout(state: UiServerState): void {
  if (state.initialPortHydrationTriggered) return;
  state.initialPortHydrationTriggered = true;
  setTimeout(() => {
    void scheduleBackgroundPortHydration(state, false);
  }, 350);
}
