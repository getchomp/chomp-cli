import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createSQLiteStorage, type ChompStorage } from "@getchomp/db";
import { basename, resolve, dirname, join, relative } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import {
  CORE_EXTRACTOR_VERSION,
  SHIM_OVERLAY_LAYER,
  analyzeTarget,
  compareGraphs,
  isPlanBranchName,
  scopeGraphPlannedStateForBranch,
  type BaseStalenessReason,
  type GraphDelta,
  type RepresentationGraph,
} from "@getchomp/core";
import {
  auditGraphHealth,
  checkGraphBoundaries,
  computeBlastRadius,
  filterNodesForMcp,
  findGraphRedundancies,
  hydrateNodeOverlays,
} from "./intelligence.js";
import {
  applyActivePluginProjections,
  discoverPluginsInDir,
  listChompPlugins,
  loadPluginSettings,
  readRepoOverlayLayerToggles,
  resolveActiveUiBaseUrl,
  resolvePluginSecret,
  resolveRepoGitBranch,
  resolveRepoName,
  runChompPlugin,
  writePluginActiveView,
  type ChompPluginToolContext,
} from "./pluginRunner.js";
import "./plugins/index.js";
import {
  SEMANTIC_OVERLAY_LAYER,
  classifySemanticOverlayMap,
  isEnrichmentTargetNode,
} from "./enrichNodesPlugin.js";
import {
  formatCompactConventionsReference,
  getConventionsReference,
  type FormatCompactConventionsOptions,
} from "./conventionsReference.js";
import { diffDesignSystem } from "./designSystemPlugin.js";
import { resolveBaselinePath } from "./designSystem/baseline.js";
import { resolveDesignSystemConfig } from "./designSystem/config.js";
import {
  buildGuidedFlowUrl,
  manageGuidedStories,
  type FlowValidationReport,
  type ManageGuidedStoriesInput,
  type ManageGuidedStoriesResult,
  type StepValidationResult,
  type StoriesAction,
  type StoriesScope,
} from "./storiesTool.js";
import {
  formatImplBranchName,
  formatPlanBranchName,
  normalizePlanSlug,
  planArchitecture,
  type GraduateContractSelector,
  type PlanArchitectureAction,
  type PlanArchitectureInput,
  type PlanArchitectureResult,
  type PlanClassMethodSpec,
  type PlanContractParamSpec,
  type PlanGuidedFlowSummary,
  type PlanPlannedCallSpec,
  type PlanScaffoldContractSpec,
  type PlanScaffoldPackageSpec,
  type PlannedContractKind,
  type PlannedContractStatusItem,
  type PlannedPackageStatusItem,
  type PlannedWorkspaceLinkItem,
} from "./planArchitectureTool.js";

export {
  buildGuidedFlowUrl,
  manageGuidedStories,
  type FlowValidationReport,
  type ManageGuidedStoriesInput,
  type ManageGuidedStoriesResult,
  type StepValidationResult,
  type StoriesAction,
  type StoriesScope,
};

export {
  formatImplBranchName,
  formatPlanBranchName,
  normalizePlanSlug,
  planArchitecture,
  type GraduateContractSelector,
  type PlanArchitectureAction,
  type PlanArchitectureInput,
  type PlanArchitectureResult,
  type PlanClassMethodSpec,
  type PlanContractParamSpec,
  type PlanGuidedFlowSummary,
  type PlanPlannedCallSpec,
  type PlanScaffoldContractSpec,
  type PlanScaffoldPackageSpec,
  type PlannedContractKind,
  type PlannedContractStatusItem,
  type PlannedPackageStatusItem,
  type PlannedWorkspaceLinkItem,
};

export {
  auditGraphHealth,
  buildActiveViewUrl,
  checkGraphBoundaries,
  computeBlastRadius,
  filterNodesForMcp,
  findGraphRedundancies,
  formatEnrichNodesSummary,
  hydrateNodeOverlays,
  packageMatchesFilter,
  resolveViewNodeIds,
  resolveViewTargetAltitude,
  type ActiveViewLevel,
  type CrossPkgEdgeDetail,
  type ImpactHop,
  type NodeSummaryRef,
  type ResolvedViewTargetAltitude,
} from "./intelligence.js";

export {
  PLUGINS_STATE_DIR_REL,
  PLUGIN_LAST_RUN_FILENAME,
  applyActivePluginProjections,
  buildOverlayEvidence,
  collectPluginRepoFiles,
  collectPluginStateFiles,
  computeFileOverlayHash,
  defineChompPlugin,
  discoverPluginsInDir,
  getChompPlugin,
  getPluginEnvStatus,
  getPluginLastRunPath,
  getPluginMcpToolSummaries,
  getPluginSettingsPath,
  getPluginStateDir,
  getPluginStateDirRel,
  getRegisteredPluginDefaultLayers,
  isPluginLayerEnabled,
  isRegisteredStructuralPluginOverlay,
  listChompPlugins,
  loadPluginSettings,
  readPluginLastRun,
  readRepoOverlayLayerToggles,
  registerChompPlugin,
  resolveActiveUiBaseUrl,
  resolvePluginSecret,
  resolveRepoGitBranch,
  resolveRepoName,
  runAllChompPlugins,
  runChompPlugin,
  savePluginSettings,
  unregisterChompPlugin,
  writePluginActiveView,
  writePluginLastRun,
  type ChompCliAnsiHelpers,
  type ChompPlugin,
  type ChompPluginContext,
  type ChompPluginExtractResult,
  type ChompPluginMcpTool,
  type ChompPluginMcpToolResult,
  type ChompPluginProjectionContext,
  type ChompPluginProjectionOverlayLike,
  type ChompPluginToolContext,
  type PersistedPluginRunRecord,
  type PluginActiveViewRequest,
  type RunAllChompPluginsOptions,
  type RunChompPluginOptions,
  type RunChompPluginResult,
} from "./pluginRunner.js";

export { BUILTIN_PLUGINS_DIR, discoverBuiltInPlugins } from "./plugins/index.js";

export {
  analyzeRepositoryDesignSystem,
  auditDesignSystem,
  classifyTokenTier,
  computeRelativeLuminance,
  computeWcagContrastRatio,
  createDesignSystemPlugin,
  designSystemPlugin,
  diffDesignSystem,
  evaluateContrast,
  frontendPackageLabels,
  parseCssColorString,
  parseCssStylesheet,
  type AtomicConsolidationCandidate,
  type ComponentDesignProfile,
  type ComponentHealthSummary,
  type ComponentUiKind,
  type ContrastAuditItem,
  type CssTokenDeclaration,
  type DesignSystemAnalysisReport,
  type DesignSystemDiffResult,
  snapshotDesignSystemBaseline,
  type DuplicateTokenDiagnostic,
  type InboundCallSiteRecord,
  type SimilarComponentMatch,
  type TokenCategory,
  type TokenRegistryEntry,
  type TokenSimilarMatch,
  type TypographySubCategory,
  type UndefinedTokenDiagnostic,
} from "./designSystemPlugin.js";

export {
  DEFAULT_MERGE_DECISIONS_REL,
  buildMergeDecisionId,
  readMergeDecisions,
  removeMergeDecision,
  resolveMergeDecisionsPath,
  upsertMergeDecision,
  type DesignSystemMergeDecision,
  type DesignSystemMergeKind,
  type UpsertMergeDecisionInput,
} from "./designSystem/merges.js";

export {
  LEGACY_LOCAL_SHIMS_FILE_REL,
  LOCAL_SHIMS_FILE_REL,
  LOCAL_SHIMS_PLUGIN_NAME,
  deriveShimId,
  evaluateShimsAgainstGraph,
  loadLocalShimsFromTexts,
  localShimsPlugin,
  manageLocalShims,
  type LocalGraphShim,
  type LocalGraphShimInput,
  type LocalShimsAction,
  type LocalShimsManifest,
  type LocalTargetConnectorSpec,
  type ManageLocalShimsOptions,
  type ResolvedShimRecord,
  type SuggestedShimCandidate,
  type UnmatchedShimRecord,
} from "./shimsPlugin.js";

export {
  ENRICH_NODES_PLUGIN_NAME,
  SEMANTIC_OVERLAY_LAYER,
  SEMANTIC_SIDECAR_FILENAME,
  SEMANTIC_SIDECAR_FILE_REL,
  buildEnrichmentQueue,
  buildEnrichmentStatus,
  classifySemanticOverlayMap,
  enrichNodesPlugin,
  isEnrichmentTargetNode,
  mergeNodesIntoSemanticSidecar,
  readSemanticSidecar,
  writeSemanticSidecar,
} from "./enrichNodesPlugin.js";

export {
  createRepoWaiverMatcher,
  loadConfigAllowEntries,
  parseInlineWaiversFromText,
  type ConfigAllowRuleEntry,
  type RepoWaiverMatcher,
  type WaivedFinding,
  type WaiverMatchHit,
} from "./waivers.js";

export {
  formatCompactConventionsReference,
  getConventionsReference,
  type BuiltInFrameworkCatalog,
  type ConventionSignalKind,
  type ConventionsReferenceReport,
  type FormatCompactConventionsOptions,
  type GetConventionsReferenceOptions,
  type ShapeKeyRemediationAdvice,
  type SignalRemediationPlaybookEntry,
  type UserConventionSetStatus,
} from "./conventionsReference.js";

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

export interface ResolveActiveMcpRepoOptions {
  /**
   * When true, strictly pins resolution to `fallbackTargetPath` and never reads
   * mutable global `~/.chomp/context.json` or `master_context.json`.
   * Defaults to `true` whenever `fallbackTargetPath` is explicitly provided.
   */
  pinned?: boolean;
  /**
   * Explicit opt-in for legacy global (unpinned) MCP configurations that omit a repo path
   * and run outside any `.chomp` / `.git` workspace.
   */
  allowGlobalContextOverride?: boolean;
}

export interface RunMcpServerOptions {
  /**
   * When true (default when `targetPath` is explicitly supplied), locks this MCP server
   * process to `targetPath` for its entire lifetime so concurrent Chomp runs in other
   * repositories never hijack active sessions.
   */
  pinned?: boolean;
}

function resolveCanonicalRepoRootFromPath(candidatePath: string): string {
  try {
    const stat = statSync(candidatePath);
    const isDir = stat.isDirectory();
    const startDir = resolve(isDir ? candidatePath : dirname(candidatePath));
    if (
      existsSync(resolve(startDir, ".chomp")) ||
      existsSync(resolve(startDir, ".git")) ||
      startDir.includes("/fixtures/cloned-repos/") ||
      startDir.includes("/fixtures/test-repos/")
    ) {
      return startDir;
    }
    return execSync("git rev-parse --show-toplevel", {
      cwd: startDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cleanGitEnv(),
    }).trim();
  } catch {
    try {
      const stat = statSync(candidatePath);
      return resolve(stat.isDirectory() ? candidatePath : dirname(candidatePath));
    } catch {
      return resolve(candidatePath);
    }
  }
}

function isInsideRealWorkspaceDirectory(candidatePath: string): boolean {
  try {
    const resolved = resolve(candidatePath);
    const home = resolve(homedir());
    if (resolved === "/" || resolved === home) return false;
    if (existsSync(resolve(resolved, ".chomp")) || existsSync(resolve(resolved, ".git"))) {
      return true;
    }
    const top = execSync("git rev-parse --show-toplevel", {
      cwd: resolved,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cleanGitEnv(),
    }).trim();
    return Boolean(top && resolve(top) !== home && resolve(top) !== "/");
  } catch {
    return false;
  }
}

export function resolveActiveMcpRepo(
  fallbackTargetPath?: string,
  options?: ResolveActiveMcpRepoOptions,
): {
  repoPath: string;
  repoName: string;
  repoId: string;
  dbPath: string;
} {
  const hasExplicitTarget = typeof fallbackTargetPath === "string" && fallbackTargetPath.trim().length > 0;
  const effectiveFallback = hasExplicitTarget ? fallbackTargetPath! : process.cwd();
  const isPinned =
    options?.pinned ??
    (options?.allowGlobalContextOverride === true
      ? false
      : hasExplicitTarget || isInsideRealWorkspaceDirectory(effectiveFallback));

  if (isPinned) {
    const repoPath = resolveCanonicalRepoRootFromPath(effectiveFallback);
    const repoName = resolveRepoName(repoPath);
    const repoId = repoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    const dbPath = resolve(repoPath, ".chomp", "graph.db");
    return { repoPath, repoName, repoId, dbPath };
  }

  let candidatePath = effectiveFallback;
  const masterRootEnv = process.env.CHOMP_MASTER_ROOT?.trim();
  const ctxPaths = Array.from(
    new Set([
      resolve(homedir(), ".chomp", "context.json"),
      resolve(effectiveFallback, ".chomp", "master_context.json"),
      ...(masterRootEnv
        ? [resolve(masterRootEnv, ".chomp", "master_context.json")]
        : []),
    ]),
  )
    .filter((p) => existsSync(p))
    .sort((a, b) => {
      try {
        return statSync(b).mtimeMs - statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });

  let contextRepoName: string | undefined;
  let contextRepoId: string | undefined;
  for (const ctxPath of ctxPaths) {
    try {
      const parsed = JSON.parse(readFileSync(ctxPath, "utf8"));
      if (
        parsed &&
        typeof parsed.activeRepoPath === "string" &&
        existsSync(parsed.activeRepoPath)
      ) {
        candidatePath = parsed.activeRepoPath;
        if (typeof parsed.activeRepoName === "string" && parsed.activeRepoName.trim()) {
          contextRepoName = parsed.activeRepoName.trim();
        }
        if (typeof parsed.activeRepoId === "string" && parsed.activeRepoId.trim()) {
          contextRepoId = parsed.activeRepoId.trim();
        }
        break;
      }
    } catch {
      // Fall back to next candidate or effectiveFallback
    }
  }

  const repoPath = resolveCanonicalRepoRootFromPath(candidatePath);
  const repoName = contextRepoName ?? resolveRepoName(repoPath);
  const repoId = contextRepoId ?? repoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const dbPath = resolve(repoPath, ".chomp", "graph.db");
  return { repoPath, repoName, repoId, dbPath };
}

interface CachedGraphEntry {
  mtimeMs: number;
  graph: RepresentationGraph;
}

const mcpGraphCache = new Map<string, CachedGraphEntry>();

function getDbMtimeMs(dbPath: string): number {
  try {
    const mainMtime = statSync(dbPath).mtimeMs;
    const walPath = `${dbPath}-wal`;
    const walMtime = existsSync(walPath) ? statSync(walPath).mtimeMs : 0;
    return Math.max(mainMtime, walMtime);
  } catch {
    return -1;
  }
}

/**
 * Executes an async callback against a `ChompStorage` instance and guarantees
 * `await storage.close()` in a `finally` block even when `fn` throws.
 */
export async function withStorage<T>(
  dbPath: string,
  fn: (storage: ChompStorage) => Promise<T>,
  storageFactory: (dbPath: string) => ChompStorage = createSQLiteStorage
): Promise<T> {
  const storage = storageFactory(dbPath);
  try {
    return await fn(storage);
  } finally {
    await storage.close();
  }
}

/**
 * Invalidates the in-memory MCP `RepresentationGraph` cache (either for a
 * specific `dbPath` or across all cached repositories).
 */
export function invalidateMcpGraphCache(dbPath?: string): void {
  if (!dbPath) {
    mcpGraphCache.clear();
    return;
  }
  const resolved = resolve(dbPath);
  for (const key of mcpGraphCache.keys()) {
    if (key.startsWith(`${resolved}::`)) {
      mcpGraphCache.delete(key);
    }
  }
}

/**
 * Loads `RepresentationGraph` for `(dbPath, repoId)` with an in-memory cache
 * invalidated whenever `dbPath` (or `${dbPath}-wal`) mtime changes.
 */
export async function loadActiveGraphCached(
  dbPath: string,
  repoId: string,
  storageFactory: (dbPath: string) => ChompStorage = createSQLiteStorage
): Promise<RepresentationGraph | null> {
  const resolvedDbPath = resolve(dbPath);
  const cacheKey = `${resolvedDbPath}::${repoId}`;
  const currentMtime = getDbMtimeMs(resolvedDbPath);
  const cached = mcpGraphCache.get(cacheKey);
  if (cached && currentMtime > 0 && cached.mtimeMs === currentMtime) {
    return cached.graph;
  }

  const graph = await withStorage(
    resolvedDbPath,
    async (storage) => {
      const repos =
        typeof storage.listRepositories === "function"
          ? await storage.listRepositories()
          : [];
      const matchedRepo = repos.find((r) => r.id === repoId) ?? repos[0];
      const raw =
        (await storage.getRepresentationGraph(repoId)) ??
        (matchedRepo ? await storage.getRepresentationGraph(matchedRepo.id) : null);
      if (!raw) return null;
      const effectiveBranch = matchedRepo?.branchName ?? raw.branchName;
      return effectiveBranch
        ? scopeGraphPlannedStateForBranch(raw, effectiveBranch)
        : raw;
    },
    storageFactory
  );
  if (graph && currentMtime > 0) {
    mcpGraphCache.set(cacheKey, {
      mtimeMs: currentMtime,
      graph,
    });
  } else {
    mcpGraphCache.delete(cacheKey);
  }
  return graph;
}

/**
 * Checks `.chomp/rules.json` to see whether the `L1_SHIMS` plugin overlay layer is enabled
 * (defaults to `true` when unset or when `.chomp/rules.json` does not exist).
 */
export function isShimLayerEnabled(repoPath: string): boolean {
  try {
    const rulesPath = resolve(repoPath, ".chomp", "rules.json");
    if (!existsSync(rulesPath)) return true;
    const parsed = JSON.parse(readFileSync(rulesPath, "utf8"));
    return parsed?.overlayLayers?.[SHIM_OVERLAY_LAYER] !== false;
  } catch {
    return true;
  }
}

/**
 * Loads the persisted `RepresentationGraph` for `(dbPath, repoId)` and runs every enabled
 * registered plugin's `projectGraph` hook (e.g. `local-shims` `L1_SHIMS` overlays and `.chomp/plugins/<name>/` files).
 */
export async function loadActiveGraphWithShims(
  repoPath: string,
  dbPath: string,
  repoId: string,
  storageFactory: (dbPath: string) => ChompStorage = createSQLiteStorage
): Promise<RepresentationGraph | null> {
  const baseGraph = await loadActiveGraphCached(dbPath, repoId, storageFactory);
  if (!baseGraph) return null;

  const projectingLayers = listChompPlugins()
    .filter((p) => Boolean(p.projectGraph))
    .map((p) => p.layer);
  const overlays =
    projectingLayers.length > 0
      ? await withStorage(
          resolve(dbPath),
          (storage) => storage.getEntityOverlays(repoId, { layers: projectingLayers }),
          storageFactory
        )
      : [];

  return applyActivePluginProjections(baseGraph, {
    repoPath,
    overlays,
  });
}

const MCP_THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MONOREPO_CORE_ROOT = resolve(MCP_THIS_DIR, "../../core");

function collectCoreFilesSorted(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collectCoreFilesSorted(abs, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(abs);
    }
  }
  return out;
}

function computeCoreSourceFingerprint(): string | null {
  try {
    const coreEntry = resolve(MONOREPO_CORE_ROOT, "src/index.ts");
    if (!existsSync(coreEntry)) return null;
    const files = [
      resolve(MONOREPO_CORE_ROOT, "package.json"),
      resolve(MONOREPO_CORE_ROOT, "src/version.ts"),
      resolve(MONOREPO_CORE_ROOT, "src/utils/id.ts"),
      ...collectCoreFilesSorted(resolve(MONOREPO_CORE_ROOT, "src/differ")),
      ...collectCoreFilesSorted(resolve(MONOREPO_CORE_ROOT, "src/extractor")),
    ]
      .filter((f) => existsSync(f))
      .sort();
    return files
      .map((f) => {
        const s = statSync(f);
        return `${relative(MONOREPO_CORE_ROOT, f)}:${s.mtimeMs}:${s.size}`;
      })
      .join("|");
  } catch {
    return null;
  }
}

const STARTUP_CORE_FINGERPRINT = computeCoreSourceFingerprint();

function findTsxBinary(): string | null {
  const monoRoot = resolve(MCP_THIS_DIR, "../../..");
  const candidates = [
    resolve(monoRoot, "packages/mcp/node_modules/.bin/tsx"),
    resolve(monoRoot, "packages/db/node_modules/.bin/tsx"),
    resolve(monoRoot, "packages/cli/node_modules/.bin/tsx"),
    resolve(monoRoot, "node_modules/.bin/tsx"),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function loadRepoExcludeWorkspaces(repoPath: string): string[] {
  try {
    const cfgPath = resolve(repoPath, "chomp.config.json");
    if (!existsSync(cfgPath)) return [];
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
    return Array.isArray(parsed?.excludeWorkspaces)
      ? parsed.excludeWorkspaces.filter((x: unknown): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function extractLiveUserGraph(
  repoPath: string,
  headCommitSha: string | undefined,
  excludeWorkspaces: string[],
  options?: { branchName?: string; allowPlannedOnAnyBranch?: boolean },
): RepresentationGraph {
  const currentFp = computeCoreSourceFingerprint();
  if (
    STARTUP_CORE_FINGERPRINT !== null &&
    currentFp !== null &&
    currentFp !== STARTUP_CORE_FINGERPRINT
  ) {
    const tsxBin = findTsxBinary();
    const coreEntry = resolve(MONOREPO_CORE_ROOT, "src/index.ts");
    if (tsxBin && existsSync(coreEntry)) {
      try {
        const childScript = `
          import { pathToFileURL } from "node:url";
          const [entryPath, targetRepo, commitArg, exclJson, optsJson] = process.argv.slice(1);
          const mod = await import(pathToFileURL(entryPath).href);
          const g = mod.analyzeTarget(
            targetRepo,
            mod.CORE_EXTRACTOR_VERSION,
            commitArg || undefined,
            JSON.parse(exclJson),
            optsJson ? JSON.parse(optsJson) : undefined
          );
          const userNodes = g.nodes.filter((n) => (n.scope ?? "USER") === "USER");
          const userNodeIds = new Set(userNodes.map((n) => n.id));
          process.stdout.write(JSON.stringify({
            ...g,
            nodes: userNodes,
            edges: g.edges
              .filter((e) => (e.scope ?? "USER") === "USER")
              .map((e) => (e.targetId && !userNodeIds.has(e.targetId) ? { ...e, targetId: undefined } : e)),
          }));
        `;
        const stdout = execFileSync(
          tsxBin,
          [
            "-e",
            childScript,
            coreEntry,
            repoPath,
            headCommitSha ?? "",
            JSON.stringify(excludeWorkspaces),
            options ? JSON.stringify(options) : "",
          ],
          {
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        return JSON.parse(stdout) as RepresentationGraph;
      } catch {
        // Fall through to in-process extractor
      }
    }
  }

  const raw = analyzeTarget(
    repoPath,
    CORE_EXTRACTOR_VERSION,
    headCommitSha,
    excludeWorkspaces,
    options,
  );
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

function readGitBlobAtCommit(repoPath: string, commitSha: string, relPath: string): string | null {
  try {
    return execFileSync("git", ["-C", repoPath, "show", `${commitSha}:${relPath}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: cleanGitEnv(),
    });
  } catch {
    return null;
  }
}

function hasGitCommit(repoPath: string, commitSha: string | undefined): commitSha is string {
  if (!existsSync(resolve(repoPath, ".git"))) return false;
  if (!commitSha || !/^[0-9a-f]{7,40}$/i.test(commitSha.trim())) return false;
  try {
    execFileSync("git", ["-C", repoPath, "cat-file", "-e", `${commitSha.trim()}^{commit}`], {
      stdio: ["ignore", "ignore", "ignore"],
      env: cleanGitEnv(),
    });
    return true;
  } catch {
    return false;
  }
}

function readGitHeadState(repoPath: string): {
  headCommitSha?: string;
  headCommitEpochMs?: number;
} {
  if (!existsSync(resolve(repoPath, ".git"))) return {};
  const env = cleanGitEnv();
  try {
    const headCommitSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env,
    }).trim();
    if (!headCommitSha) return {};
    let headCommitEpochMs: number | undefined;
    try {
      const ctRaw = execFileSync("git", ["-C", repoPath, "show", "-s", "--format=%ct", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env,
      }).trim();
      const secs = Number(ctRaw);
      if (Number.isFinite(secs) && secs > 0) {
        headCommitEpochMs = secs * 1000;
      }
    } catch {
      // Ignore timestamp lookup error
    }
    return { headCommitSha, headCommitEpochMs };
  } catch {
    return {};
  }
}

interface BaseSnapshotRecord {
  commitSha?: string | null;
  analyzedAt?: string;
  extractorVersion?: string;
  workingTreeDirty?: boolean;
  dirtyFiles?: string[];
}

function readBaseSnapshotIfMatching(
  dbPath: string,
  baseRaw: RepresentationGraph,
): BaseSnapshotRecord | null {
  try {
    const snapPath = resolve(dirname(dbPath), "base_snapshot.json");
    if (!existsSync(snapPath)) return null;
    const parsed = JSON.parse(readFileSync(snapPath, "utf8")) as BaseSnapshotRecord;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.analyzedAt && baseRaw.analyzedAt && parsed.analyzedAt !== baseRaw.analyzedAt) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Computes structural delta between the saved base graph (projected with baseline plugin files at
 * `baseGraph.commitSha` when available) and the live working tree (`analyzeTarget` + active plugin projections).
 * Checks staleness (`[PAT-DB-03]`, Principle of Incomplete Truth) before reporting a delta.
 */
export async function computeGraphDeltaWithShims(
  repoPath: string,
  dbPath: string,
  repoId: string,
  storageFactory: (dbPath: string) => ChompStorage = createSQLiteStorage
): Promise<
  GraphDelta & {
    gateStatus?: "PASS" | "WARN";
    architecturalGate?: ArchitecturalDiffGate;
    designSystemGate?: CompactDesignSystemDiffGate;
  }
> {
  const baseRaw = await loadActiveGraphCached(dbPath, repoId, storageFactory);
  if (!baseRaw) {
    throw new Error(
      `Base graph data for repository '${repoId}' not found in the database. Please run 'chomp analyze .' first.`
    );
  }

  const { headCommitSha, headCommitEpochMs } = readGitHeadState(repoPath);
  const excludeWorkspaces = loadRepoExcludeWorkspaces(repoPath);
  const currentRaw = extractLiveUserGraph(repoPath, headCommitSha, excludeWorkspaces);
  const baseSnapshot = readBaseSnapshotIfMatching(dbPath, baseRaw);

  const stalenessReasons: BaseStalenessReason[] = [];
  if (
    baseRaw.extractorVersion &&
    currentRaw.extractorVersion &&
    baseRaw.extractorVersion !== currentRaw.extractorVersion
  ) {
    stalenessReasons.push({
      code: "EXTRACTOR_VERSION_MISMATCH",
      message: `Base graph was extracted with version '${baseRaw.extractorVersion}', while live extractor is '${currentRaw.extractorVersion}'.`,
    });
  }
  if (headCommitSha && baseRaw.commitSha) {
    const baseSha = baseRaw.commitSha.trim();
    if (!headCommitSha.startsWith(baseSha) && !baseSha.startsWith(headCommitSha)) {
      stalenessReasons.push({
        code: "BASE_COMMIT_BEHIND_HEAD",
        message: `Base graph was analyzed at commit ${baseSha.slice(0, 7)}, which does not match HEAD ${headCommitSha.slice(0, 7)}.`,
      });
    }
  } else if (!baseRaw.commitSha && headCommitEpochMs && baseRaw.analyzedAt) {
    const analyzedMs = Date.parse(baseRaw.analyzedAt);
    if (Number.isFinite(analyzedMs) && analyzedMs + 1000 < headCommitEpochMs) {
      stalenessReasons.push({
        code: "ANALYZED_BEFORE_HEAD",
        message: `Base graph analyzedAt (${baseRaw.analyzedAt}) precedes HEAD commit timestamp.`,
      });
    }
  }
  if (baseSnapshot?.workingTreeDirty === true) {
    stalenessReasons.push({
      code: "DIRTY_BASE_SNAPSHOT",
      message: `Base graph was captured while the working tree had uncommitted changes${
        baseSnapshot.dirtyFiles?.length
          ? ` (${baseSnapshot.dirtyFiles.slice(0, 5).join(", ")})`
          : ""
      }.`,
    });
  }

  if (stalenessReasons.length > 0) {
    return {
      baseCommitSha: baseRaw.commitSha,
      targetCommitSha: headCommitSha,
      headCommitSha,
      baseExtractorVersion: baseRaw.extractorVersion,
      targetExtractorVersion: currentRaw.extractorVersion,
      baseStatus: "STALE",
      stalenessReasons,
      nodes: {},
      edges: {},
    };
  }

  const overlayLayers = readRepoOverlayLayerToggles(repoPath);

  const baseProjected = hasGitCommit(repoPath, baseRaw.commitSha)
    ? applyActivePluginProjections(baseRaw, {
        repoPath,
        overlayLayers,
        readRepoFileOverride: (rel) => readGitBlobAtCommit(repoPath, baseRaw.commitSha!.trim(), rel),
      })
    : baseRaw;

  const currentProjected = applyActivePluginProjections(currentRaw, {
    repoPath,
    overlayLayers,
  });

  const delta = compareGraphs(baseProjected, currentProjected);
  const architecturalGate = computeArchitecturalDiffGate(baseProjected, currentProjected, {
    repoPath,
    isTargetOnDisk: true,
  });
  const designSystemGate = await maybeComputeCompactDesignSystemGate(
    repoPath,
    repoId,
    currentProjected,
  );
  const gateStatus: "PASS" | "WARN" =
    architecturalGate.gateStatus === "PASS" &&
    (!designSystemGate || designSystemGate.gateStatus === "PASS")
      ? "PASS"
      : "WARN";
  return {
    ...delta,
    headCommitSha,
    baseExtractorVersion: baseRaw.extractorVersion,
    targetExtractorVersion: currentRaw.extractorVersion,
    baseStatus: "FRESH",
    gateStatus,
    architecturalGate,
    ...(designSystemGate ? { designSystemGate } : {}),
  };
}

function resolveMcpGitCommitSha(repoPath: string, ref: string): string | null {
  const cleanRef = ref.trim();
  if (!cleanRef || cleanRef.startsWith("-")) return null;
  try {
    const sha = execFileSync(
      "git",
      ["-C", repoPath, "rev-parse", "--verify", `${cleanRef}^{commit}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: cleanGitEnv() },
    ).trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function extractMcpArchivedGraph(
  repoPath: string,
  fullCommitSha: string,
  excludeWorkspaces: string[],
  dbPath?: string,
  refOrBranch?: string,
): RepresentationGraph {
  const effectiveRef = refOrBranch?.trim() || "HEAD";
  const cachePrefix = isPlanBranchName(effectiveRef) ? "ref-graph-plan-" : "ref-graph-";
  const cacheDir = dbPath
    ? join(dirname(dbPath), "cache")
    : resolve(repoPath, ".chomp", "cache");
  const cachePath = join(cacheDir, `${cachePrefix}${fullCommitSha.slice(0, 12)}.json`);
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
      if (
        parsed?.extractorVersion === CORE_EXTRACTOR_VERSION &&
        parsed?.fullCommitSha === fullCommitSha &&
        parsed?.graph &&
        Array.isArray(parsed.graph.nodes)
      ) {
        return scopeGraphPlannedStateForBranch(
          parsed.graph as RepresentationGraph,
          effectiveRef,
        );
      }
    } catch {
      // Fall through to archive extraction
    }
  }

  const tempDir = join(
    tmpdir(),
    `chomp-mcp-ref-${fullCommitSha.slice(0, 10)}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)}`,
  );
  const archiveRoot = join(tempDir, basename(resolve(repoPath)) || "repo");
  mkdirSync(archiveRoot, { recursive: true });
  try {
    const archiveBuf = execFileSync(
      "git",
      ["-C", repoPath, "archive", "--format=tar", fullCommitSha],
      { maxBuffer: 128 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: cleanGitEnv() },
    );
    execFileSync("tar", ["-x", "-C", archiveRoot], {
      input: archiveBuf,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const rawArchived = extractLiveUserGraph(archiveRoot, fullCommitSha, excludeWorkspaces, {
      branchName: effectiveRef,
    });
    const graph = scopeGraphPlannedStateForBranch(rawArchived, effectiveRef);
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(
        cachePath,
        JSON.stringify({
          extractorVersion: CORE_EXTRACTOR_VERSION,
          fullCommitSha,
          savedAt: new Date().toISOString(),
          graph,
        }),
        "utf8",
      );
    } catch {
      // Non-fatal
    }
    return graph;
  } finally {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function inspectMcpRepoGitBranches(repoPath: string): {
  currentBranch: string;
  defaultBaseBranch: string;
  hasDefaultBase: boolean;
  workingTreeDirty: boolean;
} {
  const env = cleanGitEnv();
  let currentBranch = "HEAD";
  let defaultBaseBranch = "main";
  let hasDefaultBase = false;
  let workingTreeDirty = false;
  try {
    currentBranch =
      execFileSync("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env,
      }).trim() || "HEAD";
    const refsOut = execFileSync(
      "git",
      ["-C", repoPath, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env },
    );
    const branches = new Set(refsOut.split("\n").map((s) => s.trim()).filter(Boolean));
    if (branches.has("main")) {
      defaultBaseBranch = "main";
      hasDefaultBase = true;
    } else if (branches.has("master")) {
      defaultBaseBranch = "master";
      hasDefaultBase = true;
    } else {
      defaultBaseBranch = currentBranch;
    }
    const statusOut = execFileSync(
      "git",
      ["-C", repoPath, "status", "--porcelain", "-uall"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env },
    );
    for (const line of statusOut.split("\n")) {
      if (!line || line.length < 4) continue;
      const relPath = line.slice(3).trim().replace(/\\/g, "/");
      if (
        (relPath.startsWith(".chomp/") || relPath === ".chomp") &&
        !relPath.startsWith(".chomp/plugins/") &&
        relPath !== ".chomp/shims.json"
      ) {
        continue;
      }
      workingTreeDirty = true;
      break;
    }
  } catch {
    // Ignore git inspection failures
  }
  return { currentBranch, defaultBaseBranch, hasDefaultBase, workingTreeDirty };
}

export async function computeGitRefDeltaWithShims(
  repoPath: string,
  options?: {
    baseRef?: string;
    targetRef?: string;
    dbPath?: string;
  },
): Promise<
  GraphDelta & {
    baseRef: string;
    targetRef: string;
    isWorkingTreeSnapshot: boolean;
    snapshotAt?: string;
    gateStatus?: "PASS" | "WARN";
    architecturalGate?: ArchitecturalDiffGate;
    designSystemGate?: CompactDesignSystemDiffGate;
  }
> {
  const { currentBranch, defaultBaseBranch, hasDefaultBase, workingTreeDirty } =
    inspectMcpRepoGitBranches(repoPath);
  const { headCommitSha } = readGitHeadState(repoPath);
  const rawTarget = options?.targetRef?.trim();
  const normalizedTarget =
    rawTarget &&
    (rawTarget.toUpperCase() === "WORKING_TREE" ||
      rawTarget.toLowerCase() === "working-tree")
      ? "WORKING_TREE"
      : rawTarget || undefined;
  const normalizedBase = options?.baseRef?.trim() || undefined;

  const baseRef =
    normalizedBase ??
    (normalizedTarget === "WORKING_TREE"
      ? currentBranch
      : !workingTreeDirty && currentBranch !== defaultBaseBranch && hasDefaultBase
        ? defaultBaseBranch
        : currentBranch);

  const targetRef =
    normalizedTarget ??
    (workingTreeDirty
      ? "WORKING_TREE"
      : currentBranch !== baseRef
        ? currentBranch
        : "WORKING_TREE");

  const baseSha = resolveMcpGitCommitSha(repoPath, baseRef);
  if (!baseSha) {
    throw new Error(`Unable to resolve base git ref '${baseRef}' in ${repoPath}.`);
  }

  const excludeWorkspaces = loadRepoExcludeWorkspaces(repoPath);
  const overlayLayers = readRepoOverlayLayerToggles(repoPath);
  const baseRaw = extractMcpArchivedGraph(
    repoPath,
    baseSha,
    excludeWorkspaces,
    options?.dbPath,
    baseRef,
  );
  const baseProjected = applyActivePluginProjections(baseRaw, {
    repoPath,
    overlayLayers,
    readRepoFileOverride: (rel) => readGitBlobAtCommit(repoPath, baseSha, rel),
  });

  if (targetRef !== "WORKING_TREE") {
    const targetSha = resolveMcpGitCommitSha(repoPath, targetRef);
    if (!targetSha) {
      throw new Error(`Unable to resolve target git ref '${targetRef}' in ${repoPath}.`);
    }
    const targetRaw = extractMcpArchivedGraph(
      repoPath,
      targetSha,
      excludeWorkspaces,
      options?.dbPath,
      targetRef,
    );
    const targetProjected = applyActivePluginProjections(targetRaw, {
      repoPath,
      overlayLayers,
      readRepoFileOverride: (rel) => readGitBlobAtCommit(repoPath, targetSha, rel),
    });
    const delta = compareGraphs(baseProjected, targetProjected);
    const architecturalGate = computeArchitecturalDiffGate(baseProjected, targetProjected, {
      repoPath,
      isTargetOnDisk: false,
    });
    return {
      ...delta,
      baseCommitSha: baseSha,
      targetCommitSha: targetSha,
      headCommitSha,
      baseExtractorVersion: CORE_EXTRACTOR_VERSION,
      targetExtractorVersion: CORE_EXTRACTOR_VERSION,
      baseStatus: "FRESH",
      baseRef,
      targetRef,
      isWorkingTreeSnapshot: false,
      gateStatus: architecturalGate.gateStatus,
      architecturalGate,
    };
  }

  const snapshotAt = new Date().toISOString();
  const currentRaw = extractLiveUserGraph(repoPath, headCommitSha, excludeWorkspaces);
  const currentProjected = applyActivePluginProjections(currentRaw, {
    repoPath,
    overlayLayers,
  });
  const delta = compareGraphs(baseProjected, currentProjected);
  const architecturalGate = computeArchitecturalDiffGate(baseProjected, currentProjected, {
    repoPath,
    isTargetOnDisk: true,
  });
  const repoIdForDs = resolveRepoName(repoPath).toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const designSystemGate = await maybeComputeCompactDesignSystemGate(
    repoPath,
    repoIdForDs,
    currentProjected,
  );
  const gateStatus: "PASS" | "WARN" =
    architecturalGate.gateStatus === "PASS" &&
    (!designSystemGate || designSystemGate.gateStatus === "PASS")
      ? "PASS"
      : "WARN";
  return {
    ...delta,
    baseCommitSha: baseSha,
    headCommitSha,
    baseExtractorVersion: CORE_EXTRACTOR_VERSION,
    targetExtractorVersion: CORE_EXTRACTOR_VERSION,
    baseStatus: "FRESH",
    baseRef,
    targetRef: "WORKING_TREE",
    isWorkingTreeSnapshot: true,
    snapshotAt,
    gateStatus,
    architecturalGate,
    ...(designSystemGate ? { designSystemGate } : {}),
  };
}

export interface CompactDesignSystemDiffGate {
  gateStatus: "PASS" | "WARN";
  summary: {
    newRawPrimitiveCount: number;
    newHardcodedLiteralCount: number;
    newArbitraryTailwindCount: number;
    newUndefinedTokenCount: number;
    newInvariantViolationCount: number;
    newContrastFailureCount: number;
  };
  newIssues?: Record<string, Array<any>>;
  advisories?: Array<any>;
  waivedFindings?: Array<any>;
}

async function maybeComputeCompactDesignSystemGate(
  repoPath: string,
  repoId: string,
  liveGraph: RepresentationGraph,
): Promise<CompactDesignSystemDiffGate | undefined> {
  try {
    const resolvedCfg = resolveDesignSystemConfig(repoPath);
    const baselinePath = resolveBaselinePath(repoPath, resolvedCfg.config.baseline.path);
    if (!existsSync(baselinePath)) return undefined;
    const ds = await diffDesignSystem({
      repoPath,
      repoId,
      graph: liveGraph,
    });
    if (!ds.hasBaseline || ds.gateStatus === "NO_BASELINE") return undefined;
    const gateStatus: "PASS" | "WARN" = ds.gateStatus === "PASS" ? "PASS" : "WARN";
    const nonEmptyIssues: Record<string, Array<any>> = {};
    if (gateStatus === "WARN" && ds.newIssues) {
      for (const [k, arr] of Object.entries(ds.newIssues)) {
        if (Array.isArray(arr) && arr.length > 0) {
          nonEmptyIssues[k] = arr.slice(0, 5);
        }
      }
    }
    return {
      gateStatus,
      summary: {
        newRawPrimitiveCount: ds.summary.newRawPrimitiveCount ?? 0,
        newHardcodedLiteralCount: ds.summary.newHardcodedLiteralCount ?? 0,
        newArbitraryTailwindCount: ds.summary.newArbitraryTailwindCount ?? 0,
        newUndefinedTokenCount: ds.summary.newUndefinedTokenCount ?? 0,
        newInvariantViolationCount: ds.summary.newInvariantViolationCount ?? 0,
        newContrastFailureCount: ds.summary.newContrastFailureCount ?? 0,
      },
      ...(Object.keys(nonEmptyIssues).length > 0 ? { newIssues: nonEmptyIssues } : {}),
      ...(ds.advisories && ds.advisories.length > 0
        ? { advisories: ds.advisories.slice(0, 6) }
        : {}),
      ...(ds.waivedFindings && ds.waivedFindings.length > 0
        ? { waivedFindings: ds.waivedFindings.slice(0, 10) }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export interface ArchitecturalDiffGate {
  gateStatus: "PASS" | "WARN";
  summary: {
    newPassThroughWrapperCount: number;
    newDuplicateFlowCount: number;
    newDuplicateSymbolCount: number;
    newBoundaryViolationCount: number;
    newBoundaryAdvisoryCount?: number;
    newCycleCount: number;
    newPackageCycleCount?: number;
    newContractCycleCount?: number;
  };
  newPassThroughWrappers: Array<any>;
  newDuplicateFlows: Array<any>;
  newDuplicateSymbols: Array<any>;
  newBoundaryViolations: Array<any>;
  newBoundaryAdvisories?: Array<any>;
  newCycles: {
    packageCycles: Array<any>;
    contractCycles: Array<any>;
  };
  advisories?: Array<any>;
  waivedFindings?: Array<any>;
}

export function computeArchitecturalDiffGate(
  baseGraph: RepresentationGraph,
  targetGraph: RepresentationGraph,
  options?: {
    repoPath?: string;
    packageName?: string;
    limit?: number;
    isTargetOnDisk?: boolean;
  },
): ArchitecturalDiffGate {
  const baseRed = findGraphRedundancies(baseGraph, {
    packageName: options?.packageName,
    limit: 100,
  });
  const targetRed = findGraphRedundancies(targetGraph, {
    packageName: options?.packageName,
    limit: 100,
    ...(options?.isTargetOnDisk !== false && options?.repoPath
      ? { repoPath: options.repoPath }
      : {}),
  });

  const baseNodeIds = new Set(baseGraph.nodes.map((n) => n.id));
  const baseMiddlemenIds = new Set(
    baseRed.passThroughMiddlemen.map((m) => m.middleman.id),
  );
  const candidatePassThroughWrappers = targetRed.passThroughMiddlemen.filter((m) => {
    if (baseMiddlemenIds.has(m.middleman.id)) return false;
    // Do not penalize backward-compatible cross-package facade adapters (e.g. refactoring an
    // existing @app/ui helper to delegate to a newly extracted @app/utils foundation package).
    if (m.crossesPackageBoundary && baseNodeIds.has(m.middleman.id)) return false;
    if (m.crossesPackageBoundary) return false;
    return true;
  });

  // Only AST-verified single-statement identity relays act as deterministic WARN invariants;
  // unverified graph-only suspects (when source files are unavailable) demote to advisories.
  const newPassThroughWrappers = candidatePassThroughWrappers.filter(
    (m) => m.verifiedIdentityRelay === true,
  );
  const unverifiedPassThroughSuspects = candidatePassThroughWrappers.filter(
    (m) => m.verifiedIdentityRelay !== true,
  );

  const baseSeqCallersBySig = new Map<string, Set<string>>();
  for (const seq of baseRed.duplicateStorySequences) {
    const sig = seq.sharedTargets.map((t) => t.id).sort().join("::");
    baseSeqCallersBySig.set(sig, new Set(seq.parallelCallers.map((c) => c.id)));
  }
  const newDuplicateFlows = targetRed.duplicateStorySequences.filter((seq) => {
    const sig = seq.sharedTargets.map((t) => t.id).sort().join("::");
    const baseCallers = baseSeqCallersBySig.get(sig);
    if (!baseCallers) return true;
    return seq.parallelCallers.some((c) => !baseCallers.has(c.id));
  });

  const baseDupCountByName = new Map<string, number>();
  for (const dup of baseRed.duplicateSymbols) {
    baseDupCountByName.set(dup.symbolName, dup.instanceCount);
  }
  const newDuplicateSymbols = targetRed.duplicateSymbols.filter(
    (dup) => dup.instanceCount > (baseDupCountByName.get(dup.symbolName) ?? 0),
  );

  const baseBnd = checkGraphBoundaries(baseGraph, {
    packageName: options?.packageName,
    repoPath: options?.repoPath,
  });
  const targetBnd = checkGraphBoundaries(targetGraph, {
    packageName: options?.packageName,
    repoPath: options?.repoPath,
  });

  const violationKey = (v: any) =>
    `${v.ruleId}::${v.sourcePackage}::${v.targetPackage}`;
  const baseViolationKeys = new Set(baseBnd.boundaryViolations.map(violationKey));
  const allNewBoundaryFindings = targetBnd.boundaryViolations.filter(
    (v) => !baseViolationKeys.has(violationKey(v)),
  );
  const newBoundaryViolations = allNewBoundaryFindings.filter(
    (v: any) => !v.severity || v.severity === "VIOLATION",
  );
  const newBoundaryAdvisories = allNewBoundaryFindings.filter(
    (v: any) => v.severity === "ADVISORY",
  );

  const pkgCycleKey = (c: any) =>
    Array.isArray(c?.packages)
      ? [...c.packages].sort().join("::")
      : JSON.stringify(c);
  const basePkgCycles = new Set(
    baseBnd.circularDependencies.packageCycles.map(pkgCycleKey),
  );
  const newPkgCycles = targetBnd.circularDependencies.packageCycles.filter(
    (c) => !basePkgCycles.has(pkgCycleKey(c)),
  );

  const contractCycleKey = (c: any) =>
    Array.isArray(c?.nodes)
      ? c.nodes.map((n: any) => n.id ?? n).sort().join("::")
      : JSON.stringify(c);
  const baseContractCycles = new Set(
    baseBnd.circularDependencies.contractCycles.map(contractCycleKey),
  );
  const newContractCycles = targetBnd.circularDependencies.contractCycles.filter(
    (c) => !baseContractCycles.has(contractCycleKey(c)),
  );

  const cap = options?.limit ?? 25;
  // Deterministic invariants only: upward/isolation boundary violations, package-level cycles,
  // AST-verified 1-statement identity relays, and non-test duplicate symbols.
  const invariantCount =
    newPassThroughWrappers.length +
    newDuplicateSymbols.length +
    newBoundaryViolations.length +
    newPkgCycles.length;

  const advisories: Array<any> = [];
  for (const u of unverifiedPassThroughSuspects.slice(0, 6)) {
    advisories.push({
      kind: "passThroughSuspect",
      symbol: u.middleman?.label,
      filePath: u.middleman?.filePath,
      detail: u.agentReadinessGuidance,
    });
  }
  for (const seq of newDuplicateFlows.slice(0, 6)) {
    advisories.push({
      kind: "duplicateStorySequence",
      parallelCallers: seq.parallelCallers.slice(0, 4).map((c: any) => c.label),
      sharedTargets: seq.sharedTargets.slice(0, 4).map((t: any) => t.label),
      detail: seq.patternAlignmentGuidance,
    });
  }
  for (const bAdv of newBoundaryAdvisories.slice(0, 6)) {
    advisories.push({
      kind: "boundaryAdvisory",
      ruleId: bAdv.ruleId,
      sourcePackage: bAdv.sourcePackage,
      targetPackage: bAdv.targetPackage,
      detail: bAdv.description,
    });
  }
  for (const cc of newContractCycles.slice(0, 6)) {
    advisories.push({
      kind: "contractCycle",
      cycleLength: cc.cycleLength,
      nodes: Array.isArray(cc.nodes) ? cc.nodes.map((n: any) => n.label ?? n) : [],
    });
  }

  const waivedFindings = (targetRed as any).waivedFindings as Array<any> | undefined;

  return {
    gateStatus: invariantCount === 0 ? "PASS" : "WARN",
    summary: {
      newPassThroughWrapperCount: newPassThroughWrappers.length,
      newDuplicateFlowCount: newDuplicateFlows.length,
      newDuplicateSymbolCount: newDuplicateSymbols.length,
      newBoundaryViolationCount: newBoundaryViolations.length,
      ...(newBoundaryAdvisories.length > 0
        ? { newBoundaryAdvisoryCount: newBoundaryAdvisories.length }
        : {}),
      newCycleCount: newPkgCycles.length + newContractCycles.length,
      ...(newPkgCycles.length > 0 ? { newPackageCycleCount: newPkgCycles.length } : {}),
      ...(newContractCycles.length > 0 ? { newContractCycleCount: newContractCycles.length } : {}),
    },
    newPassThroughWrappers: newPassThroughWrappers.slice(0, cap),
    newDuplicateFlows: newDuplicateFlows.slice(0, cap),
    newDuplicateSymbols: newDuplicateSymbols.slice(0, cap),
    newBoundaryViolations: newBoundaryViolations.slice(0, cap),
    ...(newBoundaryAdvisories.length > 0
      ? { newBoundaryAdvisories: newBoundaryAdvisories.slice(0, cap) }
      : {}),
    newCycles: {
      packageCycles: newPkgCycles.slice(0, cap),
      contractCycles: newContractCycles.slice(0, cap),
    },
    ...(advisories.length > 0 ? { advisories } : {}),
    ...(waivedFindings && waivedFindings.length > 0 ? { waivedFindings } : {}),
  };
}

export async function resolveLiveAndBaseGraphsForMcp(
  repoPath: string,
  dbPath: string,
  repoId: string,
  options?: { needBaseGraph?: boolean },
): Promise<{
  targetGraph: RepresentationGraph;
  baseGraph: RepresentationGraph | null;
  evaluatedSource: "WORKING_TREE" | "COMMITTED_HEAD";
}> {
  const gitState = inspectMcpRepoGitBranches(repoPath);
  const overlayLayers = readRepoOverlayLayerToggles(repoPath);

  if (gitState.workingTreeDirty) {
    const { headCommitSha } = readGitHeadState(repoPath);
    const excludeWorkspaces = loadRepoExcludeWorkspaces(repoPath);
    const liveRaw = extractLiveUserGraph(repoPath, headCommitSha, excludeWorkspaces);
    const targetGraph = applyActivePluginProjections(liveRaw, {
      repoPath,
      overlayLayers,
    });

    let baseGraph: RepresentationGraph | null = null;
    if (options?.needBaseGraph) {
      if (existsSync(dbPath)) {
        const persistedRaw = await loadActiveGraphCached(dbPath, repoId);
        const persistedSnap = persistedRaw
          ? readBaseSnapshotIfMatching(dbPath, persistedRaw)
          : null;
        if (persistedRaw && !persistedSnap?.workingTreeDirty) {
          baseGraph = hasGitCommit(repoPath, persistedRaw.commitSha)
            ? applyActivePluginProjections(persistedRaw, {
                repoPath,
                overlayLayers,
                readRepoFileOverride: (rel) =>
                  readGitBlobAtCommit(repoPath, persistedRaw.commitSha!.trim(), rel),
              })
            : persistedRaw;
        }
      }
      if (!baseGraph && headCommitSha) {
        const baseRaw = extractMcpArchivedGraph(
          repoPath,
          headCommitSha,
          excludeWorkspaces,
          dbPath,
          gitState.currentBranch,
        );
        baseGraph = applyActivePluginProjections(baseRaw, {
          repoPath,
          overlayLayers,
          readRepoFileOverride: (rel) => readGitBlobAtCommit(repoPath, headCommitSha, rel),
        });
      }
    }

    return { targetGraph, baseGraph, evaluatedSource: "WORKING_TREE" };
  }

  if (!existsSync(dbPath)) {
    throw new Error(
      `Chomp database not found at ${dbPath}. Please run 'chomp analyze .' first.`,
    );
  }
  const targetGraph = await loadActiveGraphWithShims(repoPath, dbPath, repoId);
  if (!targetGraph) {
    throw new Error(
      `Graph data for repository '${repoId}' not found in the database. Please run 'chomp analyze .' first.`,
    );
  }

  let baseGraph: RepresentationGraph | null = null;
  if (
    options?.needBaseGraph &&
    gitState.currentBranch !== "HEAD" &&
    gitState.currentBranch !== gitState.defaultBaseBranch &&
    gitState.hasDefaultBase
  ) {
    const baseSha = resolveMcpGitCommitSha(repoPath, gitState.defaultBaseBranch);
    if (baseSha) {
      const excludeWorkspaces = loadRepoExcludeWorkspaces(repoPath);
      const baseRaw = extractMcpArchivedGraph(
        repoPath,
        baseSha,
        excludeWorkspaces,
        dbPath,
        gitState.defaultBaseBranch,
      );
      baseGraph = applyActivePluginProjections(baseRaw, {
        repoPath,
        overlayLayers,
        readRepoFileOverride: (rel) => readGitBlobAtCommit(repoPath, baseSha, rel),
      });
    }
  }

  return {
    targetGraph,
    baseGraph: baseGraph ?? (options?.needBaseGraph ? targetGraph : null),
    evaluatedSource: "COMMITTED_HEAD",
  };
}

/**
 * Wraps an MCP tool handler so uncaught errors return a structured
 * `{ isError: true, content: [{ type: "text", text }] }` payload rather than
 * crashing the stdio transport or leaking resources.
 */
export function withMcpToolErrorBoundary<A>(
  handler: (args: A) => Promise<any>
): (args: A) => Promise<any> {
  return async (args: A) => {
    try {
      return await handler(args);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : String(err ?? "Unknown MCP tool error");
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }
  };
}

export function formatCompactMcpDiff(
  delta: GraphDelta & {
    baseRef?: string;
    targetRef?: string;
    isWorkingTreeSnapshot?: boolean;
    snapshotAt?: string;
    gateStatus?: "PASS" | "WARN";
    architecturalGate?: ArchitecturalDiffGate;
    designSystemGate?: CompactDesignSystemDiffGate;
    advisories?: Array<any>;
  },
  options?: {
    includeLexicalShift?: boolean;
    includeUnchanged?: boolean;
    verbose?: boolean;
    maxNodes?: number;
    maxEdges?: number;
    maxChars?: number;
  },
) {
  const includeLexical = Boolean(options?.includeLexicalShift);
  const includeUnchanged = Boolean(options?.includeUnchanged);
  const verbose = Boolean(options?.verbose);
  const maxNodes = options?.maxNodes ?? 25;
  const maxEdges = options?.maxEdges ?? 25;
  const maxChars = options?.maxChars ?? 14_000;

  const isTestDiffPath = (loc?: string): boolean => {
    if (!loc) return false;
    const clean = loc.split(":")[0].replace(/\\/g, "/");
    return (
      /\.(test|spec|mock|fixture|stories)\.[cm]?[jt]sx?$/i.test(clean) ||
      /(^|\/)(__tests__|__mocks__|__fixtures__|test-support|test-utils|mocks|fixtures)\//i.test(clean)
    );
  };

  const countStatuses = (record: Record<string, { status: string }>) => {
    const counts = { ADDED: 0, MODIFIED: 0, REMOVED: 0, LEXICAL_SHIFT: 0, UNCHANGED: 0 };
    for (const entry of Object.values(record)) {
      if (entry.status in counts) {
        counts[entry.status as keyof typeof counts]++;
      }
    }
    return counts;
  };

  const resolvedGateStatus: "PASS" | "WARN" | undefined =
    delta.gateStatus ??
    (delta.architecturalGate
      ? delta.architecturalGate.gateStatus === "PASS" &&
        (!delta.designSystemGate || delta.designSystemGate.gateStatus === "PASS")
        ? "PASS"
        : "WARN"
      : undefined);

  const compactGateList = <T>(items: T[] | undefined, itemCap = 8): T[] => {
    if (!Array.isArray(items)) return [];
    return items.slice(0, itemCap).map((item: any) => {
      if (!item || typeof item !== "object") return item;
      const copy: Record<string, any> = { ...item };
      for (const nestedKey of ["instances", "parallelCallers", "sharedTargets", "sampleEdges"]) {
        if (Array.isArray(copy[nestedKey]) && copy[nestedKey].length > 4) {
          copy[`${nestedKey}TotalCount`] = copy[nestedKey].length;
          copy[nestedKey] = copy[nestedKey].slice(0, 4);
        }
      }
      return copy as T;
    });
  };

  const compactedArchGate: ArchitecturalDiffGate | undefined =
    !verbose && delta.architecturalGate
      ? {
          ...delta.architecturalGate,
          newPassThroughWrappers: compactGateList(delta.architecturalGate.newPassThroughWrappers, 8),
          newDuplicateFlows: compactGateList(delta.architecturalGate.newDuplicateFlows, 8),
          newDuplicateSymbols: compactGateList(delta.architecturalGate.newDuplicateSymbols, 8),
          newBoundaryViolations: compactGateList(delta.architecturalGate.newBoundaryViolations, 8),
          ...(delta.architecturalGate.newBoundaryAdvisories
            ? {
                newBoundaryAdvisories: compactGateList(
                  delta.architecturalGate.newBoundaryAdvisories,
                  6,
                ),
              }
            : {}),
          ...(Array.isArray((delta.architecturalGate as any).advisories) &&
          (delta.architecturalGate as any).advisories.length > 0
            ? {
                advisories: compactGateList((delta.architecturalGate as any).advisories, 8),
              }
            : {}),
          newCycles: {
            packageCycles: compactGateList(delta.architecturalGate.newCycles?.packageCycles, 8),
            contractCycles: compactGateList(delta.architecturalGate.newCycles?.contractCycles, 6),
          },
        }
      : delta.architecturalGate;

  const refMetadata = {
    baseStatus: delta.baseStatus ?? "FRESH",
    ...(delta.baseRef ? { baseRef: delta.baseRef } : {}),
    baseCommitSha: delta.baseCommitSha,
    ...(delta.targetRef ? { targetRef: delta.targetRef } : {}),
    targetCommitSha: delta.targetCommitSha,
    headCommitSha: delta.headCommitSha,
    ...(delta.isWorkingTreeSnapshot !== undefined
      ? { isWorkingTreeSnapshot: delta.isWorkingTreeSnapshot }
      : {}),
    ...(delta.snapshotAt ? { snapshotAt: delta.snapshotAt } : {}),
    baseExtractorVersion: delta.baseExtractorVersion,
    targetExtractorVersion: delta.targetExtractorVersion,
  };

  const combinedAdvisories = [
    ...(Array.isArray(delta.advisories) ? delta.advisories : []),
    ...(Array.isArray((delta.architecturalGate as any)?.advisories)
      ? (delta.architecturalGate as any).advisories
      : []),
    ...(Array.isArray((delta.designSystemGate as any)?.advisories)
      ? (delta.designSystemGate as any).advisories
      : []),
  ];
  const dedupedAdvisories = verbose
    ? combinedAdvisories
    : combinedAdvisories.slice(0, 10);

  const summaryCounts = {
    nodes: countStatuses(delta.nodes),
    edges: countStatuses(delta.edges),
  };

  if (verbose) {
    const filterEntries = <T extends { status: string }>(record: Record<string, T>): Record<string, T> => {
      const out: Record<string, T> = {};
      for (const [id, entry] of Object.entries(record)) {
        if (entry.status === "UNCHANGED" && !includeUnchanged) continue;
        if (entry.status === "LEXICAL_SHIFT" && !includeLexical) continue;
        out[id] = entry;
      }
      return out;
    };
    return {
      ...(resolvedGateStatus ? { gateStatus: resolvedGateStatus } : {}),
      ...(delta.architecturalGate ? { architecturalGate: delta.architecturalGate } : {}),
      ...(delta.designSystemGate ? { designSystemGate: delta.designSystemGate } : {}),
      ...(dedupedAdvisories.length > 0 ? { advisories: dedupedAdvisories } : {}),
      summary: summaryCounts,
      ...refMetadata,
      nodes: filterEntries(delta.nodes),
      edges: filterEntries(delta.edges),
    };
  }

  const nodeById = new Map<string, any>();
  for (const [id, entry] of Object.entries(delta.nodes)) {
    const n = entry.target ?? entry.base;
    if (n) nodeById.set(id, n);
  }

  const primaryLoc = (ev: any): string | undefined => {
    const item = Array.isArray(ev) ? ev[0] : ev;
    if (!item?.filePath) return undefined;
    return typeof item.lineNumber === "number"
      ? `${item.filePath}:${item.lineNumber}`
      : String(item.filePath);
  };

  const formatSig = (n: any): string | undefined => {
    if (!n?.metadata) return undefined;
    const ins = Array.isArray(n.metadata.inputTypes) ? n.metadata.inputTypes.join(", ") : "";
    const out = typeof n.metadata.outputType === "string" ? n.metadata.outputType : "";
    if (!ins && !out) return undefined;
    return `(${ins}) => ${out || "void"}`;
  };

  const omittedNoise = {
    modifiedDeploymentUnits: 0,
    modifiedExternalPackageImports: 0,
    modifiedSameEndpointEdges: 0,
    externalPackageCallEdges: 0,
    builtinOrDynamicEdges: 0,
    testFileNodes: 0,
    testFileEdges: 0,
    truncatedNodes: 0,
    truncatedEdges: 0,
  };

  const candidateNodes: Array<[string, any, number]> = [];
  for (const [id, entry] of Object.entries(delta.nodes)) {
    if (entry.status === "UNCHANGED" && !includeUnchanged) continue;
    if (entry.status === "LEXICAL_SHIFT" && !includeLexical) continue;
    const primary = entry.target ?? entry.base;
    if (!primary) continue;

    if (entry.status === "MODIFIED") {
      if (
        primary.entityType === "DEPLOYMENT_UNIT" &&
        entry.base?.name === entry.target?.name &&
        entry.base?.parentBoundaryId === entry.target?.parentBoundaryId
      ) {
        omittedNoise.modifiedDeploymentUnits++;
        continue;
      }
      if (
        primary.entityType === "EXTERNAL_PACKAGE" &&
        entry.base?.name === entry.target?.name
      ) {
        omittedNoise.modifiedExternalPackageImports++;
        continue;
      }
    }

    const loc = primaryLoc(primary.evidence);
    if (isTestDiffPath(loc)) {
      omittedNoise.testFileNodes++;
      continue;
    }

    const baseSig = entry.status === "MODIFIED" ? formatSig(entry.base) : undefined;
    const targetSig = entry.status === "MODIFIED" ? formatSig(entry.target) : undefined;
    const sigChanged = entry.status === "MODIFIED" && baseSig !== targetSig && Boolean(baseSig || targetSig);
    const nodePriority =
      primary.type === "CONTRACT" && primary.entityType !== "EXPORTED_TYPE"
        ? 0
        : primary.type === "BOUNDARY"
          ? 1
          : primary.entityType === "EXPORTED_TYPE"
            ? 2
            : 3;

    candidateNodes.push([
      id,
      {
        status: entry.status,
        name: primary.name,
        type: primary.type,
        entityType: primary.entityType,
        ...(loc ? { file: loc } : {}),
        ...(sigChanged
          ? { signatureChange: { from: baseSig ?? "unspecified", to: targetSig ?? "unspecified" } }
          : {}),
      },
      nodePriority,
    ]);
  }

  candidateNodes.sort((a, b) => a[2] - b[2]);
  const keptNodes = candidateNodes.slice(0, maxNodes);
  if (candidateNodes.length > maxNodes) {
    omittedNoise.truncatedNodes = candidateNodes.length - maxNodes;
  }

  const candidateEdges: Array<[string, any, number]> = [];
  for (const [id, entry] of Object.entries(delta.edges)) {
    if (entry.status === "UNCHANGED" && !includeUnchanged) continue;
    if (entry.status === "LEXICAL_SHIFT" && !includeLexical) continue;
    const primary = entry.target ?? entry.base;
    if (!primary) continue;

    if (
      entry.status === "MODIFIED" &&
      entry.base?.sourceId === entry.target?.sourceId &&
      entry.base?.targetId === entry.target?.targetId &&
      entry.base?.entityType === entry.target?.entityType
    ) {
      omittedNoise.modifiedSameEndpointEdges++;
      continue;
    }

    const tgtNode = primary.targetId ? nodeById.get(primary.targetId) : undefined;
    if (tgtNode?.entityType === "EXTERNAL_PACKAGE" || tgtNode?.entityType === "NODE_BUILTIN") {
      omittedNoise.externalPackageCallEdges++;
      continue;
    }

    const resClass = primary.metadata?.resolutionClass;
    if (
      !primary.targetId &&
      (resClass === "BUILTIN_OR_PLATFORM" || resClass === "DYNAMIC_BOUNDARY")
    ) {
      omittedNoise.builtinOrDynamicEdges++;
      continue;
    }

    const loc = primaryLoc(primary.evidence);
    if (isTestDiffPath(loc)) {
      omittedNoise.testFileEdges++;
      continue;
    }

    const srcNode = nodeById.get(primary.sourceId);
    const priority = !primary.targetId ? 0 : entry.status === "ADDED" || entry.status === "REMOVED" ? 1 : 2;
    candidateEdges.push([
      id,
      {
        status: entry.status,
        entityType: primary.entityType,
        name: primary.name,
        sourceId: primary.sourceId,
        source: srcNode?.name ?? primary.sourceId,
        ...(primary.targetId
          ? {
              targetId: primary.targetId,
              target: tgtNode?.name ?? primary.targetId,
            }
          : { unresolved: true }),
        ...(loc ? { file: loc } : {}),
      },
      priority,
    ]);
  }

  candidateEdges.sort((a, b) => a[2] - b[2]);
  const keptEdges = candidateEdges.slice(0, maxEdges);
  if (candidateEdges.length > maxEdges) {
    omittedNoise.truncatedEdges = candidateEdges.length - maxEdges;
  }

  const buildPayload = () => {
    const compactNodes: Record<string, any> = {};
    for (const [id, payload] of keptNodes) {
      compactNodes[id] = payload;
    }
    const compactEdges: Record<string, any> = {};
    for (const [id, payload] of keptEdges) {
      compactEdges[id] = payload;
    }
    return {
      ...(resolvedGateStatus ? { gateStatus: resolvedGateStatus } : {}),
      ...(compactedArchGate ? { architecturalGate: compactedArchGate } : {}),
      ...(delta.designSystemGate ? { designSystemGate: delta.designSystemGate } : {}),
      ...(dedupedAdvisories.length > 0 ? { advisories: dedupedAdvisories } : {}),
      summary: {
        ...summaryCounts,
        omittedNoise,
      },
      ...refMetadata,
      nodes: compactNodes,
      edges: compactEdges,
    };
  };

  let out = buildPayload();
  if (!includeUnchanged && !includeLexical) {
    while (
      JSON.stringify(out, null, 2).length > maxChars &&
      (keptEdges.length > 0 || keptNodes.length > 0)
    ) {
      if (keptEdges.length >= keptNodes.length && keptEdges.length > 0) {
        const dropCount = Math.max(1, Math.ceil(keptEdges.length * 0.25));
        keptEdges.splice(keptEdges.length - dropCount, dropCount);
        omittedNoise.truncatedEdges += dropCount;
      } else if (keptNodes.length > 0) {
        const dropCount = Math.max(1, Math.ceil(keptNodes.length * 0.25));
        keptNodes.splice(keptNodes.length - dropCount, dropCount);
        omittedNoise.truncatedNodes += dropCount;
      } else {
        break;
      }
      out = buildPayload();
    }
  }

  return out;
}

export function formatCompactMcpNodes(
  nodes: Array<Record<string, any>>,
  options?: { verbose?: boolean; limit?: number },
): Array<Record<string, any>> {
  if (options?.verbose) return nodes;

  let candidateNodes = nodes;
  if (
    typeof options?.limit === "number" &&
    options.limit > 0 &&
    nodes.length > options.limit
  ) {
    const nodePriority = (n: Record<string, any>): number => {
      if (n.type === "CONTRACT" && n.entityType !== "EXPORTED_TYPE") return 0;
      if (n.type === "BOUNDARY") return 1;
      if (n.entityType === "EXPORTED_TYPE") return 2;
      return 3;
    };
    candidateNodes = nodes
      .map((n, idx) => ({ n, idx, pri: nodePriority(n) }))
      .sort((a, b) => a.pri - b.pri || a.idx - b.idx)
      .slice(0, options.limit)
      .map((item) => item.n);
  }

  const compactEvidence = (
    ev: any,
  ): { evidence?: any; evidenceCount?: number } => {
    if (!ev) return {};
    if (Array.isArray(ev)) {
      const cleaned = ev.slice(0, 3).map((r) => ({
        filePath: r.filePath,
        ...(typeof r.lineNumber === "number" ? { lineNumber: r.lineNumber } : {}),
      }));
      return {
        evidence: cleaned,
        ...(ev.length > 3 ? { evidenceCount: ev.length } : {}),
      };
    }
    return {
      evidence: {
        filePath: ev.filePath,
        ...(typeof ev.lineNumber === "number" ? { lineNumber: ev.lineNumber } : {}),
      },
    };
  };

  const compactMetadata = (rawMeta: any): Record<string, any> | undefined => {
    if (!rawMeta || typeof rawMeta !== "object") return undefined;
    const {
      analyzedFiles,
      bodyHash: _bodyHash,
      portValves,
      unresolvedOutgoing,
      ...rest
    } = rawMeta;
    const out: Record<string, any> = { ...rest };
    if (Array.isArray(analyzedFiles)) {
      out.analyzedFileCount = analyzedFiles.length;
    }
    if (Array.isArray(unresolvedOutgoing) && unresolvedOutgoing.length > 0) {
      out.unresolvedCount = unresolvedOutgoing.length;
    }
    if (portValves && typeof portValves === "object") {
      const inputs = Array.isArray(portValves.inputs)
        ? portValves.inputs.map(
            (inp: any) =>
              `${inp.name ?? "arg"}${inp.optional ? "?" : ""}: ${inp.type ?? "unknown"}`,
          )
        : undefined;
      const rawOut =
        portValves.output?.type ?? portValves.outputType ?? rawMeta.outputType;
      const output =
        rawOut && portValves.output?.async ? `Promise<${rawOut}>` : rawOut;
      if ((inputs && inputs.length > 0) || output) {
        out.signature = {
          ...(inputs && inputs.length > 0 ? { inputs } : {}),
          ...(output ? { output } : {}),
        };
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  return candidateNodes.map((n) => {
    const evPart = compactEvidence(n.evidence);
    const metaPart = compactMetadata(n.metadata);
    return {
      id: n.id,
      name: n.name,
      type: n.type,
      entityType: n.entityType,
      ...(n.parentBoundaryId ? { parentBoundaryId: n.parentBoundaryId } : {}),
      ...evPart,
      ...(metaPart ? { metadata: metaPart } : {}),
      ...(n.overlays !== undefined ? { overlays: n.overlays } : {}),
    };
  });
}

export function formatCompactMcpEdges(
  edges: Array<Record<string, any>>,
  options?: { verbose?: boolean; includeBuiltins?: boolean },
): Array<Record<string, any>> {
  if (options?.verbose) return edges;
  const includeBuiltins = Boolean(options?.includeBuiltins);

  return edges
    .filter((e) => {
      if (includeBuiltins || e.targetId) return true;
      return e.metadata?.resolutionClass !== "BUILTIN_OR_PLATFORM";
    })
    .map((e) => {
      const ev = e.evidence;
      const compactEv = Array.isArray(ev)
        ? ev.slice(0, 3).map((r: any) => ({
            filePath: r.filePath,
            ...(typeof r.lineNumber === "number" ? { lineNumber: r.lineNumber } : {}),
          }))
        : ev
          ? {
              filePath: ev.filePath,
              ...(typeof ev.lineNumber === "number"
                ? { lineNumber: ev.lineNumber }
                : {}),
            }
          : undefined;
      const meta = e.metadata;
      const compactMeta =
        meta && typeof meta === "object"
          ? Object.fromEntries(
              Object.entries({
                resolutionClass: meta.resolutionClass,
                targetSymbol: meta.targetSymbol,
                viaHelper: meta.viaHelper,
              }).filter(([, v]) => v !== undefined),
            )
          : undefined;
      return {
        id: e.id,
        name: e.name,
        entityType: e.entityType,
        ...(e.confidence ? { confidence: e.confidence } : {}),
        sourceId: e.sourceId,
        ...(e.targetId ? { targetId: e.targetId } : { unresolved: true }),
        ...(compactEv ? { evidence: compactEv } : {}),
        ...(Array.isArray(ev) && ev.length > 3 ? { evidenceCount: ev.length } : {}),
        ...(compactMeta && Object.keys(compactMeta).length > 0
          ? { metadata: compactMeta }
          : {}),
      };
    });
}

export async function runMcpServer(
  targetPath?: string,
  options?: RunMcpServerOptions,
) {
  const hasExplicitTarget =
    typeof targetPath === "string" && targetPath.trim().length > 0;
  const isSessionPinned =
    options?.pinned ??
    (hasExplicitTarget || isInsideRealWorkspaceDirectory(process.cwd()));
  const initialRepo = resolveActiveMcpRepo(targetPath, {
    pinned: isSessionPinned,
  });
  const resolveSessionRepo = () =>
    isSessionPinned
      ? initialRepo
      : resolveActiveMcpRepo(targetPath, {
          pinned: false,
          allowGlobalContextOverride: true,
        });
  const repoLocalPluginsDir = resolve(initialRepo.repoPath, ".chomp", "plugins");
  if (existsSync(repoLocalPluginsDir)) {
    await discoverPluginsInDir(repoLocalPluginsDir);
  }

  const server = new McpServer({
    name: "chomp-mcp-server",
    version: "0.1.0",
  });

  server.tool(
    "chomp_get_nodes",
    "MANDATORY FIRST STEP (MAP-FIRST NAVIGATION): Retrieves structural nodes from the persisted Chomp graph. Batch multiple queries into a SINGLE call using `search_terms: [...]` (or `file_paths: [...]` / `packageName`) BEFORE reading any files to resolve the exact node IDs of target Services, Routes, Components, and Functions in one round-trip. When the user requests a visual walkthrough of a flow, author or update a Guided flow via `chomp_manage_stories`. Files and directories are not graph nodes: each node's source file and line live in its evidence records, and BOUNDARY nodes are only DEPLOYMENT_UNIT, CLASS, NAMESPACE or INIT_BLOCK.",
    {
      search_term: z.string().optional().describe("Fast-path case-insensitive search term matching node name, id, humanLabel, domain, summary, or evidence filePath (use this to quickly resolve target node IDs)"),
      searchTerm: z.string().optional().describe("Alias for search_term (camelCase)"),
      search_terms: z.array(z.string()).optional().describe("Batched list of case-insensitive search terms matched with OR semantics in a single call, ranked by match count and symbol exactness (preferred over multiple single-term calls)"),
      searchTerms: z.array(z.string()).optional().describe("Alias for search_terms (camelCase)"),
      packageName: z.string().optional().describe("Optional filter by owning package / DEPLOYMENT_UNIT name (e.g., 'mcp', '@getchomp/mcp', 'core', 'web', 'cli', 'db')"),
      package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
      type: z.string().optional().describe("Optional filter by node type (e.g., BOUNDARY, CONTRACT, OPEN_CONNECTOR)"),
      entityType: z.string().optional().describe("Optional filter by entity type (e.g., DEPLOYMENT_UNIT, CLASS, NAMESPACE, INIT_BLOCK, EXPORTED_FUNCTION, PUBLIC_METHOD, EXPORTED_MODULE, HTTP_ENDPOINT, MIDDLEWARE, EXTERNAL_PACKAGE)"),
      entity_type: z.string().optional().describe("Alias for entityType (snake_case)"),
      parent_boundary_id: z.string().optional().describe("Optional filter by parent boundary ID (the owning DEPLOYMENT_UNIT, CLASS, or NAMESPACE node ID — never a file)"),
      parentBoundaryId: z.string().optional().describe("Alias for parent_boundary_id (camelCase)"),
      name: z.string().optional().describe("Optional case-insensitive substring filter on node name (e.g., 'visitContract', 'SQLiteStorage', '/api/layout')"),
      file_path: z.string().optional().describe("Optional case-insensitive substring filter on the node's evidence filePath (e.g., 'contractVisitor.ts', 'packages/core')"),
      filePath: z.string().optional().describe("Alias for file_path (camelCase)"),
      file_paths: z.array(z.string()).optional().describe("Batched list of case-insensitive evidence filePath substrings matched in a single call"),
      filePaths: z.array(z.string()).optional().describe("Alias for file_paths (camelCase)"),
      include_overlays: z.boolean().optional().describe("When true, attaches entity_overlays records onto each returned node. Defaults to false unless layers/layer is specified, keeping structural queries compact."),
      includeOverlays: z.boolean().optional().describe("Alias for include_overlays (camelCase)"),
      layers: z.array(z.string()).optional().describe("Optional list of overlay layers to hydrate on returned nodes (e.g. ['L1_SEMANTIC', 'L1_DESIGN_SYSTEM']). Implicitly enables overlay hydration for those layers."),
      layer: z.string().optional().describe("Optional single overlay layer to hydrate on returned nodes"),
      enrichment_status: z
        .enum(["enriched", "unenriched", "stale"])
        .optional()
        .describe("Optional filter by L1_SEMANTIC enrichment status ('enriched', 'unenriched', or 'stale')"),
      enrichmentStatus: z
        .enum(["enriched", "unenriched", "stale"])
        .optional()
        .describe("Alias for enrichment_status (camelCase)"),
      limit: z
        .number()
        .optional()
        .describe("Maximum nodes to return (default: 50, or up to 80 for batched search_terms)"),
      verbose: z
        .boolean()
        .optional()
        .describe("When true, returns full raw AST snippets, analyzedFiles, and expanded portValves field trees (default: false)")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      if (!existsSync(dbPath)) {
        throw new Error(`Chomp database not found at ${dbPath}. Please ask the user to run 'chomp analyze .' in the repository root first.`);
      }

      const requestedLayers = [
        ...(args.layers ?? []),
        ...(args.layer ? [args.layer] : []),
      ]
        .map((l) => l.trim())
        .filter(Boolean);
      const includeOverlays =
        args.include_overlays ?? args.includeOverlays ?? (requestedLayers.length > 0);
      const searchTerm = args.search_term ?? args.searchTerm;
      const searchTerms = args.search_terms ?? args.searchTerms;
      const filePaths = args.file_paths ?? args.filePaths;
      const hasAnySearch = Boolean(searchTerm) || Boolean(searchTerms && searchTerms.length > 0);
      const enrichmentStatus = args.enrichment_status ?? args.enrichmentStatus;
      const needsSemanticFilter = Boolean(enrichmentStatus);
      const overlayLayerFilter =
        requestedLayers.length > 0 && !hasAnySearch && !needsSemanticFilter
          ? requestedLayers
          : needsSemanticFilter && !includeOverlays && !hasAnySearch
            ? [SEMANTIC_OVERLAY_LAYER]
            : undefined;

      const graph = await loadActiveGraphWithShims(repoPath, dbPath, repoId);
      const overlays =
        includeOverlays || hasAnySearch || needsSemanticFilter
          ? await withStorage(dbPath, (storage) =>
              storage.getEntityOverlays(
                repoId,
                overlayLayerFilter ? { layers: overlayLayerFilter } : undefined
              )
            )
          : [];

      if (!graph) {
        throw new Error(`Graph data for repository '${repoId}' not found in the database. Please run 'chomp analyze .' first.`);
      }

      const overlaysByEntityId = new Map<string, any[]>();
      for (const ov of overlays) {
        let list = overlaysByEntityId.get(ov.entityId);
        if (!list) {
          list = [];
          overlaysByEntityId.set(ov.entityId, list);
        }
        list.push(ov);
      }

      let matchedNodes = filterNodesForMcp(graph, {
        type: args.type,
        entityType: args.entityType ?? args.entity_type,
        parentBoundaryId: args.parent_boundary_id ?? args.parentBoundaryId,
        name: args.name,
        filePath: args.file_path ?? args.filePath,
        filePaths,
        searchTerm,
        searchTerms,
        packageName: args.packageName ?? args.package_name,
        overlaysByEntityId,
      });

      if (enrichmentStatus) {
        const semMap = classifySemanticOverlayMap(graph, overlays, true);
        matchedNodes = matchedNodes.filter((n) => {
          if (!isEnrichmentTargetNode(n, true)) return false;
          const sem = semMap.get(n.id);
          if (enrichmentStatus === "unenriched") return !sem;
          if (enrichmentStatus === "stale") return Boolean(sem?.stale);
          return Boolean(sem);
        });
      }

      const filteredNodes = hydrateNodeOverlays(matchedNodes, overlays, {
        includeOverlays,
        layers: requestedLayers,
      });
      const batchFactor = Math.max(searchTerms?.length ?? 1, filePaths?.length ?? 1);
      const defaultLimit = batchFactor > 1 ? Math.min(80, Math.max(50, batchFactor * 15)) : 50;
      const responseNodes = formatCompactMcpNodes(filteredNodes, {
        verbose: args.verbose,
        limit: args.limit ?? defaultLimit,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(responseNodes, null, 2) }]
      };
    })
  );

  server.tool(
    "chomp_get_edges",
    "Use this tool to trace execution paths. If you need to know what a function calls, or what calls a function, pass the node ID here instead of using global text search. Edges originate from contracts, classes, public methods, or INIT_BLOCKs (top-level code run on module load) — never from files or DEPLOYMENT_UNITs — and calls into imported packages target `Package: X` OPEN_CONNECTORs.",
    {
      source_id: z.string().optional().describe("Optional filter by the source node ID"),
      sourceId: z.string().optional().describe("Alias for source_id (camelCase)"),
      target_id: z.string().optional().describe("Optional filter by the target node ID"),
      targetId: z.string().optional().describe("Alias for target_id (camelCase)"),
      name: z.string().optional().describe("Optional case-insensitive substring filter on the edge name (e.g., 'visitContract', 'INTERCEPTS', 'db.prepare')"),
      resolved_only: z.boolean().optional().describe("When true, returns only edges with a resolved targetId, suppressing unresolved LOW-confidence platform method calls"),
      resolvedOnly: z.boolean().optional().describe("Alias for resolved_only (camelCase)"),
      min_confidence: z.enum(["LOW", "MEDIUM", "HIGH"]).optional().describe("Optional minimum confidence threshold (LOW, MEDIUM, or HIGH). DETERMINISTIC edges always count as HIGH."),
      minConfidence: z.enum(["LOW", "MEDIUM", "HIGH"]).optional().describe("Alias for min_confidence (camelCase)"),
      include_builtins: z.boolean().optional().describe("When true, includes unresolved BUILTIN_OR_PLATFORM calls (e.g. Array.map, String.trim; default: false)"),
      includeBuiltins: z.boolean().optional().describe("Alias for include_builtins (camelCase)"),
      verbose: z.boolean().optional().describe("When true, returns full raw AST edge snippets and metadata (default: false)")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      if (!existsSync(dbPath)) {
        throw new Error(`Chomp database not found at ${dbPath}. Please ask the user to run 'chomp analyze .' in the repository root first.`);
      }

      const graph = await loadActiveGraphWithShims(repoPath, dbPath, repoId);

      if (!graph) {
        throw new Error(`Graph data for repository '${repoId}' not found in the database. Please run 'chomp analyze .' first.`);
      }

      const sourceFilter = args.source_id ?? args.sourceId;
      const targetFilter = args.target_id ?? args.targetId;
      const nameFilter = args.name?.toLowerCase();
      const resolvedOnly = args.resolved_only ?? args.resolvedOnly;
      const minConfidence = args.min_confidence ?? args.minConfidence;

      const confidenceRank: Record<string, number> = {
        LOW: 1,
        MEDIUM: 2,
        HIGH: 3,
      };

      let filteredEdges = graph.edges;
      if (sourceFilter) {
        filteredEdges = filteredEdges.filter((e: any) => e.sourceId === sourceFilter);
      }
      if (targetFilter) {
        filteredEdges = filteredEdges.filter((e: any) => e.targetId === targetFilter);
      }
      if (nameFilter) {
        filteredEdges = filteredEdges.filter((e: any) =>
          typeof e.name === "string" && e.name.toLowerCase().includes(nameFilter)
        );
      }
      if (resolvedOnly) {
        filteredEdges = filteredEdges.filter((e: any) => Boolean(e.targetId));
      }
      if (minConfidence) {
        const minRank = confidenceRank[minConfidence] ?? 1;
        filteredEdges = filteredEdges.filter((e: any) => {
          const edgeRank =
            e.entityType === "DETERMINISTIC" || e.confidence === "HIGH"
              ? 3
              : e.confidence === "MEDIUM"
              ? 2
              : 1;
          return edgeRank >= minRank;
        });
      }

      const responseEdges = formatCompactMcpEdges(filteredEdges, {
        verbose: args.verbose,
        includeBuiltins: args.include_builtins ?? args.includeBuiltins,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(responseEdges, null, 2) }]
      };
    })
  );

  server.tool(
    "chomp_get_diff",
    "UNIFIED POST-EDIT VERIFICATION GATE & STRUCTURAL DIFF: Compares two git branches/commits (baseRef -> targetRef) or the live dirty working tree against the saved base graph in .chomp/graph.db. Returns a top-level `gateStatus` ('PASS' | 'WARN'), inline `architecturalGate` (newly introduced pass-through middlemen, duplicate flows/symbols, upward boundary violations, and cycles), inline `designSystemGate` (when a design-system baseline exists), and compact ADDED/REMOVED/MODIFIED production entities. Call this ONCE after editing; if `gateStatus` is 'PASS', stop immediately without calling separate boundary/redundancy/design-system diff tools.",
    {
      baseRef: z.string().optional().describe("Optional base git branch or commit SHA (e.g. 'main')"),
      base_ref: z.string().optional().describe("Alias for baseRef (snake_case)"),
      targetRef: z.string().optional().describe("Optional target git branch, commit SHA, or 'WORKING_TREE' (defaults to 'WORKING_TREE' when uncommitted edits exist, or current branch vs main when clean)"),
      target_ref: z.string().optional().describe("Alias for targetRef (snake_case)"),
      include_lexical_shift: z.boolean().optional().describe("When true, includes LEXICAL_SHIFT entries (line-number-only shifts) in nodes/edges"),
      includeLexicalShift: z.boolean().optional().describe("Alias for include_lexical_shift (camelCase)"),
      include_unchanged: z.boolean().optional().describe("When true, includes UNCHANGED entries in nodes/edges"),
      includeUnchanged: z.boolean().optional().describe("Alias for include_unchanged (camelCase)"),
      verbose: z.boolean().optional().describe("When true, returns full raw base/target AST node and edge records instead of compact summaries (default: false)")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      const requestedBase = args.baseRef ?? args.base_ref;
      const requestedTarget = args.targetRef ?? args.target_ref;
      const gitState = inspectMcpRepoGitBranches(repoPath);
      const shouldUseRefDiff =
        Boolean(requestedBase || requestedTarget) ||
        !existsSync(dbPath) ||
        (!gitState.workingTreeDirty &&
          gitState.currentBranch !== "HEAD" &&
          gitState.currentBranch !== gitState.defaultBaseBranch &&
          gitState.hasDefaultBase);

      let delta: GraphDelta & {
        baseRef?: string;
        targetRef?: string;
        isWorkingTreeSnapshot?: boolean;
        snapshotAt?: string;
        gateStatus?: "PASS" | "WARN";
        architecturalGate?: ArchitecturalDiffGate;
        designSystemGate?: CompactDesignSystemDiffGate;
      };

      if (shouldUseRefDiff) {
        delta = await computeGitRefDeltaWithShims(repoPath, {
          baseRef: requestedBase,
          targetRef: requestedTarget,
          dbPath,
        });
      } else {
        delta = await computeGraphDeltaWithShims(repoPath, dbPath, repoId);
        if (delta.baseStatus === "STALE" && resolveMcpGitCommitSha(repoPath, "HEAD")) {
          delta = await computeGitRefDeltaWithShims(repoPath, {
            baseRef: "HEAD",
            targetRef: "WORKING_TREE",
            dbPath,
          });
        }
      }

      if (delta.baseStatus === "STALE") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "STALE_BASE_UNKNOWN",
                  baseStatus: "STALE",
                  stale: true,
                  baseCommitSha: delta.baseCommitSha,
                  headCommitSha: delta.headCommitSha,
                  baseExtractorVersion: delta.baseExtractorVersion,
                  targetExtractorVersion: delta.targetExtractorVersion,
                  stalenessReasons: delta.stalenessReasons ?? [],
                  remediation:
                    "Base graph in .chomp/graph.db is stale or was captured from a dirty working tree. Run 'chomp analyze .' on a clean HEAD to refresh the baseline, or pass baseRef/targetRef to chomp_get_diff.",
                  summary: null,
                  nodes: {},
                  edges: {},
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const compactDelta = formatCompactMcpDiff(delta, {
        includeLexicalShift: Boolean(args?.include_lexical_shift ?? args?.includeLexicalShift),
        includeUnchanged: Boolean(args?.include_unchanged ?? args?.includeUnchanged),
        verbose: Boolean(args?.verbose),
      });

      return {
        content: [{ type: "text", text: JSON.stringify(compactDelta, null, 2) }]
      };
    })
  );

  server.tool(
    "chomp_manage_stories",
    "GUIDED FLOWS AUTHORING & VALIDATION: Lists, upserts, deletes, or validates curated, branch-compatible Guided Flows playlists stored in `.chomp/stories.json` (git-ignored inside `.chomp/`, `scope: 'local'` default) or committed `chomp.stories.json` (`scope: 'repo'` opt-in for team-shared flows). Automatically validates every step against the live RepresentationGraph and populates BOTH `nodeId` AND branch-resilient `selector: { packageName, symbolName, filePath }` on upsert so flows survive future branch/commit hash shifts, returning a one-click shareable URL (`?flow=<id>&focus=1`).",
    {
      action: z
        .enum(["list", "upsert", "delete", "validate"])
        .describe("Operation: 'list', 'upsert', 'delete', or 'validate'."),
      scope: z
        .enum(["repo", "local"])
        .optional()
        .describe("Manifest target: 'local' (.chomp/stories.json, git-ignored default) or 'repo' (committed chomp.stories.json, opt-in)."),
      flowId: z
        .string()
        .optional()
        .describe("Flow slug to delete or validate (used with action 'delete' or 'validate')."),
      flow_id: z.string().optional().describe("Alias for flowId (snake_case)."),
      repositoryUrl: z
        .string()
        .optional()
        .describe("Optional repository GitHub/GitLab web URL stored in manifest for zero-backend source deep-links."),
      featuredFlowId: z
        .string()
        .nullable()
        .optional()
        .describe("Optional featured flow ID to highlight in the launcher (pass null to clear)."),
      flow: z
        .object({
          id: z.string().describe("URL-safe slug (e.g. 'realtime-sync-pipeline')"),
          title: z.string().describe("Human-readable flow title"),
          summary: z.string().describe("Executive overview summary rendered on step 01 (Overview)"),
          tags: z.array(z.string()).optional(),
          branches: z.array(z.string()).optional().describe("Optional branch names or glob patterns (e.g. ['main', 'feat/sync-*'])"),
          defaultViewLevel: z
            .enum(["system", "package"])
            .optional()
            .describe("Starting altitude for step 01 (Overview). Flows spanning multiple packages may use 'system' (default) or 'package'; single-package flows always render in 'package' view."),
          defaultFocusMode: z.enum(["all", "isolate"]).optional(),
          layer: z.string().optional(),
          updatedAt: z.string().optional(),
          steps: z.array(
            z.object({
              id: z.string().optional(),
              nodeId: z.string().optional(),
              selector: z
                .object({
                  packageName: z.string().optional(),
                  symbolName: z.string().optional(),
                  filePath: z.string().optional(),
                })
                .optional(),
              title: z.string().optional(),
              narrative: z.string().optional(),
              badge: z.string().optional(),
              data: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
              codeSample: z.string().optional(),
            })
          ),
        })
        .optional()
        .describe("Guided flow specification (required for action 'upsert', optional for 'validate')."),
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      let resolvedGraph: RepresentationGraph | null = null;
      if (existsSync(dbPath)) {
        resolvedGraph = await loadActiveGraphWithShims(repoPath, dbPath, repoId);
      }
      const activeBranch = resolveRepoGitBranch(repoPath, resolvedGraph?.branchName);
      const baseUrl = resolveActiveUiBaseUrl(repoPath);

      const result = manageGuidedStories({
        repoPath,
        action: args.action,
        scope: args.scope ?? "repo",
        graph: resolvedGraph,
        activeBranch,
        baseUrl,
        flow: args.flow,
        flowId: args.flowId ?? args.flow_id,
        repositoryUrl: args.repositoryUrl,
        featuredFlowId: args.featuredFlowId,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    })
  );

  server.tool(
    "chomp_plan_architecture",
    "ARCHITECTURAL BLUEPRINT SCAFFOLDING, PLAN-TO-IMPLEMENTATION BRANCHING & GRADUATION: Plans greenfield or cross-package features directly in TypeScript and `package.json` manifests (zero speculative JSON sidecars) using a two-branch `plan/<slug>` -> `feat/<slug>` workflow. Supports four actions: (1) `status` lists planned/empty-scaffold packages, `@chomp-planned` contracts (`readyToGraduate` AST check), `@spec` document links, and planned workspace links; (2) `scaffold` switches/creates `plan/<slug>` (carrying the `plan/` flag), auto-discovers `.kiro/specs/<slug>/requirements.md` (writing `package.json#chomp.spec` and `@spec <path>` JSDocs), creates `tsc`-valid `@chomp-planned` TypeScript contract stubs with typed Port Valve signatures and deterministic planned call edges (`sk1/CALL/Import/Id`), and seeds a Guided flow in `.chomp/stories.json`; (3) `start` branches `feat/<slug>` from `plan/<slug>` so the Explorer Branch Picker compares Plan (`plan/<slug>`) vs. Reality (`feat/<slug>`); (4) `graduate` cleanly strips `@chomp-planned` comments, stub guards, and `package.json#chomp.planned` flags (preserving `@spec` links) once contracts are implemented.",
    {
      action: z
        .enum(["status", "scaffold", "start", "graduate"])
        .describe("Operation: 'status', 'scaffold', 'start', or 'graduate'."),
      slug: z
        .string()
        .optional()
        .describe("Feature/plan slug (e.g. 'core-formula-engine') used to derive 'plan/<slug>' and 'feat/<slug>' branches, auto-discover '.kiro/specs/<slug>/requirements.md', and seed a Guided flow."),
      specPath: z
        .string()
        .optional()
        .describe("Optional repo-relative spec document path (e.g. '.kiro/specs/core-formula-engine/requirements.md') written to package.json#chomp.spec and @spec JSDocs."),
      spec_path: z
        .string()
        .optional()
        .describe("Alias for specPath (snake_case)."),
      title: z
        .string()
        .optional()
        .describe("Optional human-readable plan title used for the auto-seeded Guided flow."),
      createBranch: z
        .string()
        .optional()
        .describe("Optional git branch name to create or switch to before scaffolding (normalized to carry the 'plan/' flag prefix, e.g. 'plan/<slug>')."),
      create_branch: z
        .string()
        .optional()
        .describe("Alias for createBranch (snake_case)."),
      implementationBranch: z
        .string()
        .optional()
        .describe("For action 'start': implementation branch name to create from 'plan/<slug>' (defaults to 'feat/<slug>')."),
      implementation_branch: z
        .string()
        .optional()
        .describe("Alias for implementationBranch (snake_case)."),
      createGuidedFlow: z
        .boolean()
        .optional()
        .describe("For action 'scaffold': when true (default), upserts a Guided flow walking through the planned nodes."),
      create_guided_flow: z
        .boolean()
        .optional()
        .describe("Alias for createGuidedFlow (snake_case)."),
      guidedFlowScope: z
        .enum(["local", "repo"])
        .optional()
        .describe("Manifest target for the auto-seeded Guided flow: 'local' (.chomp/stories.json, default) or 'repo' (committed chomp.stories.json)."),
      autoGraduateImplemented: z
        .boolean()
        .optional()
        .describe("For action 'graduate': automatically graduates @chomp-planned contracts whose bodies now contain real implementation statements and promotes packages once all stubs are implemented (default: true when no explicit targets are given)."),
      packages: z
        .array(
          z.union([
            z.string().describe("Package name or path to graduate (e.g. '@acme/billing' or 'packages/billing')"),
            z.object({
              path: z.string().describe("Workspace-relative package directory (e.g. 'packages/billing')"),
              name: z.string().describe("Package manifest name (e.g. '@acme/billing')"),
              summary: z.string().optional().describe("Architectural summary stored in package.json#chomp.summary"),
              specPath: z.string().optional().describe("Optional repo-relative spec document path stored in package.json#chomp.spec"),
              workspaceDependencies: z
                .array(z.string())
                .optional()
                .describe("Workspace package names to declare as workspace:* dependencies"),
            }),
          ])
        )
        .optional()
        .describe("Packages to scaffold (objects on action 'scaffold') or graduate (names/paths on action 'graduate')."),
      contracts: z
        .array(
          z.union([
            z.string().describe("Symbol name or node ID to graduate (action 'graduate')"),
            z.object({
              packagePath: z.string().optional().describe("Optional owning package directory (e.g. 'packages/billing')"),
              filePath: z.string().optional().describe("Repo-relative or package-relative TypeScript file path (required for 'scaffold', optional selector for 'graduate')"),
              symbolName: z.string().describe("Exported function, class, component, or route handler symbol name"),
              kind: z.enum(["function", "class", "component", "route"]).optional(),
              summary: z.string().optional().describe("Architectural intent written into the leading /** @chomp-planned ... */ JSDoc"),
              specPath: z.string().optional().describe("Optional repo-relative spec document path written as @spec <path> in the leading JSDoc"),
              params: z
                .array(
                  z.object({
                    name: z.string(),
                    type: z.string(),
                  })
                )
                .optional(),
              returnType: z.string().optional(),
              methods: z
                .array(
                  z.object({
                    name: z.string(),
                    summary: z.string().optional(),
                    specPath: z.string().optional(),
                    params: z
                      .array(
                        z.object({
                          name: z.string(),
                          type: z.string(),
                        })
                      )
                      .optional(),
                    returnType: z.string().optional(),
                    plannedCalls: z
                      .array(
                        z.object({
                          importFrom: z.string(),
                          symbolName: z.string(),
                        })
                      )
                      .optional(),
                  })
                )
                .optional(),
              plannedCalls: z
                .array(
                  z.object({
                    importFrom: z.string().describe("Module specifier to import from (e.g. '@acme/db' or './repo.js')"),
                    symbolName: z.string().describe("Target exported symbol name to invoke"),
                  })
                )
                .optional(),
            }),
          ])
        )
        .optional()
        .describe("Contracts to scaffold (action 'scaffold') or graduate (action 'graduate')."),
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, repoName, dbPath } = resolveSessionRepo();
      const normalizedContracts = (args.contracts ?? []).map((item) => {
        if (typeof item === "string") return item;
        if (args.action === "scaffold") {
          if (!item.filePath) {
            throw new Error(
              `Contract '${item.symbolName}' requires 'filePath' when action is 'scaffold'.`,
            );
          }
          return {
            ...item,
            filePath: item.filePath,
          };
        }
        return {
          ...(item.filePath ? { filePath: item.filePath } : {}),
          symbolName: item.symbolName,
        };
      });

      const result = await planArchitecture({
        repoPath,
        dbPath,
        repoId,
        repoName,
        action: args.action,
        slug: args.slug,
        specPath: args.specPath ?? args.spec_path,
        title: args.title,
        createBranch: args.createBranch ?? args.create_branch,
        implementationBranch: args.implementationBranch ?? args.implementation_branch,
        createGuidedFlow: args.createGuidedFlow ?? args.create_guided_flow,
        guidedFlowScope: args.guidedFlowScope,
        autoGraduateImplemented: args.autoGraduateImplemented,
        packages: args.packages,
        contracts: normalizedContracts as any,
        onGraphPersisted: (persistedDb) => invalidateMcpGraphCache(persistedDb),
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    })
  );

  server.tool(
    "chomp_visualizer_audit",
    "Compares the raw Chomp database graph against the final visual LayoutData to identify where the visualizer is dropping data, misrepresenting packages, or failing the Circuit Board ideal.",
    withMcpToolErrorBoundary(async () => {
      const { repoPath } = resolveSessionRepo();
      const globalResearchBin = resolve(homedir(), ".local", "bin", "chomp-research");
      const monoRoot = resolve(MCP_THIS_DIR, "../../..");
      const researchEntry = resolve(monoRoot, "fixtures/research/research-cli/src/index.ts");
      const tsxBin = findTsxBinary();
      const cmd = existsSync(globalResearchBin)
        ? `"${globalResearchBin}" audit-visualizer "${repoPath}"`
        : tsxBin && existsSync(researchEntry)
          ? `"${tsxBin}" "${researchEntry}" audit-visualizer "${repoPath}"`
          : `pnpm chomp-research audit-visualizer "${repoPath}"`;
      try {
        const output = execSync(cmd, { cwd: repoPath, encoding: "utf8" });
        return { content: [{ type: "text", text: output }] };
      } catch (e: any) {
        return {
          isError: true,
          content: [{ type: "text", text: "Error running visualizer audit:\n" + (e.stdout || e.message) }]
        };
      }
    })
  );

  server.tool(
    "chomp_audit_health",
    "ARCHITECTURAL INTELLIGENCE & AGENT-READINESS AUDIT: Synthesizes system and per-package health metrics (connectivity rate, entity type coverage, parent coverage, scope purity) and surfaces self-diagnostic graph & seam signals: (1) unresolved call hotspots (`? N unresolved` bespoke indirection candidates), (2) opaque node bodies (`astCallCount > 0 && resolvedOutDegree === 0`), (3) dead-end entry points, (4) uncalled exported functions, and (5) cross-package seam & missing-link diagnostics (`ISOLATED_DEPLOYMENT_UNITS`, `UNSTITCHED_PROTOCOL_SEAM`, `INIT_BLOCK_CONNECTOR_LEAK`). Frames findings as Map Visibility opportunities with concrete refactor or Bridge guidance.",
    {
      packageName: z.string().optional().describe("Optional filter by package / DEPLOYMENT_UNIT name (e.g., 'core', 'cli', 'mcp', 'web', 'db')"),
      package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
      limit: z.number().optional().describe("Maximum diagnostic entries per category (default: 25)"),
      create_view: z.boolean().optional().describe("Deprecated no-op retained for backward compatibility; use chomp_manage_stories for Guided flows."),
      createView: z.boolean().optional().describe("Deprecated alias for create_view.")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      if (!existsSync(dbPath)) {
        throw new Error(`Chomp database not found at ${dbPath}. Please run 'chomp analyze .' first.`);
      }

      const graph = await loadActiveGraphWithShims(repoPath, dbPath, repoId);

      if (!graph) {
        throw new Error(`Graph data for repository '${repoId}' not found in the database. Please run 'chomp analyze .' first.`);
      }

      const pkgName = args.packageName ?? args.package_name;
      const report = auditGraphHealth(graph, {
        packageName: pkgName,
        limit: args.limit,
        repoPath,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(report, null, 2) }]
      };
    })
  );

  server.tool(
    "chomp_find_redundancies",
    "ARCHITECTURAL REDUNDANCY & PATTERN ALIGNMENT DETECTOR: Scans the structural graph (automatically evaluating the live dirty working tree when uncommitted edits exist) for (1) 1-to-1 pass-through wrapper functions that add indirection without branching or side effects, (2) parallel/duplicate call flows where multiple nodes invoke the exact same downstream target set, (3) duplicate symbol names across files/packages, and (4) outlier routes/endpoints that deviate from their package's dominant canonical wiring pattern. Pass `only_new: true` (`diff_only: true`) during post-edit verification to report only newly introduced redundancies.",
    {
      packageName: z.string().optional().describe("Optional filter by package / DEPLOYMENT_UNIT name (e.g., 'core', 'cli', 'mcp', 'web', 'db')"),
      package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
      limit: z.number().optional().describe("Maximum entries per redundancy category (default: 25)"),
      only_new: z.boolean().optional().describe("When true, compares against the saved baseline graph and returns only newly introduced redundancies (default: false)"),
      onlyNew: z.boolean().optional().describe("Alias for only_new (camelCase)"),
      diff_only: z.boolean().optional().describe("Alias for only_new"),
      diffOnly: z.boolean().optional().describe("Alias for only_new (camelCase)")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      const onlyNew = Boolean(
        args.only_new ?? args.onlyNew ?? args.diff_only ?? args.diffOnly,
      );
      const pkgFilter = args.packageName ?? args.package_name;

      const { targetGraph, baseGraph, evaluatedSource } =
        await resolveLiveAndBaseGraphsForMcp(repoPath, dbPath, repoId, {
          needBaseGraph: onlyNew,
        });

      if (onlyNew && baseGraph) {
        const gate = computeArchitecturalDiffGate(baseGraph, targetGraph, {
          repoPath,
          packageName: pkgFilter,
          limit: args.limit,
        });
        const deltaReport = {
          evaluatedSource,
          diffOnly: true,
          gateStatus:
            gate.summary.newPassThroughWrapperCount +
              gate.summary.newDuplicateSymbolCount ===
            0
              ? "PASS"
              : "WARN",
          summary: {
            passThroughMiddlemenCount: gate.summary.newPassThroughWrapperCount,
            duplicateStorySequenceGroups: gate.summary.newDuplicateFlowCount,
            duplicateSymbolCount: gate.summary.newDuplicateSymbolCount,
            patternAlignmentOpportunityCount: 0,
          },
          passThroughMiddlemen: gate.newPassThroughWrappers,
          duplicateStorySequences: gate.newDuplicateFlows,
          duplicateSymbols: gate.newDuplicateSymbols,
          patternAlignmentOpportunities: [],
        };
        return {
          content: [{ type: "text", text: JSON.stringify(deltaReport, null, 2) }],
        };
      }

      const report = findGraphRedundancies(targetGraph, {
        packageName: pkgFilter,
        limit: args.limit,
        repoPath,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ evaluatedSource, ...report }, null, 2),
          },
        ],
      };
    })
  );

  server.tool(
    "chomp_check_boundaries",
    "BOUNDARY & TOPOLOGICAL LAYER CHECKER: Analyzes cross-package dependency topology (automatically evaluating the live dirty working tree when uncommitted edits exist), assigns each DEPLOYMENT_UNIT to an architectural tier (ENTRY_APPLICATION, SERVICE_ORCHESTRATOR, INFRASTRUCTURE_ADAPTER, FOUNDATION_CORE, ISOLATED_PACKAGE), detects package-level and node-level circular dependencies and self-loops, flags boundary isolation or upward layer violations, and surfaces cross-package seam & missing-link diagnostics (`ISOLATED_DEPLOYMENT_UNITS`, `UNSTITCHED_PROTOCOL_SEAM`, `INIT_BLOCK_CONNECTOR_LEAK`). Pass `only_new: true` (`diff_only: true`) during post-edit verification to report only newly introduced boundary violations or cycles.",
    {
      packageName: z.string().optional().describe("Optional filter by package / DEPLOYMENT_UNIT name (e.g., 'core', 'cli', 'mcp', 'web', 'db')"),
      package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
      only_new: z.boolean().optional().describe("When true, compares against the saved baseline graph and returns only newly introduced boundary violations and cycles (default: false)"),
      onlyNew: z.boolean().optional().describe("Alias for only_new (camelCase)"),
      diff_only: z.boolean().optional().describe("Alias for only_new"),
      diffOnly: z.boolean().optional().describe("Alias for only_new (camelCase)")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      const onlyNew = Boolean(
        args.only_new ?? args.onlyNew ?? args.diff_only ?? args.diffOnly,
      );
      const pkgFilter = args.packageName ?? args.package_name;

      const { targetGraph, baseGraph, evaluatedSource } =
        await resolveLiveAndBaseGraphsForMcp(repoPath, dbPath, repoId, {
          needBaseGraph: onlyNew,
        });

      if (onlyNew && baseGraph) {
        const gate = computeArchitecturalDiffGate(baseGraph, targetGraph, {
          repoPath,
          packageName: pkgFilter,
          isTargetOnDisk: true,
        });
        const hardCount = gate.newBoundaryViolations.length;
        const advCount = gate.newBoundaryAdvisories?.length ?? 0;
        const deltaReport = {
          evaluatedSource,
          diffOnly: true,
          status:
            hardCount > 0 || gate.newCycles.packageCycles.length > 0
              ? "VIOLATION"
              : advCount > 0 || gate.newCycles.contractCycles.length > 0
                ? "ADVISORY"
                : "CLEAN",
          summary: {
            packageCycleCount: gate.newCycles.packageCycles.length,
            contractCycleCount: gate.newCycles.contractCycles.length,
            boundaryViolationCount: hardCount,
            boundaryAdvisoryCount: advCount,
          },
          circularDependencies: gate.newCycles,
          boundaryViolations: [
            ...gate.newBoundaryViolations,
            ...(gate.newBoundaryAdvisories ?? []),
          ],
        };
        return {
          content: [{ type: "text", text: JSON.stringify(deltaReport, null, 2) }],
        };
      }

      const report = checkGraphBoundaries(targetGraph, {
        packageName: pkgFilter,
        repoPath,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ evaluatedSource, ...report }, null, 2),
          },
        ],
      };
    })
  );

  server.tool(
    "chomp_get_blast_radius",
    "MANDATORY PRE-EDIT IMPACT ANALYSIS: Call this tool BEFORE modifying or refactoring a function, class, route, or package boundary to compute its upstream dependent callers, downstream dependencies, external OPEN_CONNECTOR side effects, affected entry points, affected packages, and input/output type schemas.",
    {
      node_id: z.string().optional().describe("Target node ID to compute the blast radius for"),
      nodeId: z.string().optional().describe("Alias for node_id (camelCase)"),
      node_ids: z.array(z.string()).optional().describe("Optional list of target node IDs to compute combined blast radius for"),
      nodeIds: z.array(z.string()).optional().describe("Alias for node_ids (camelCase)"),
      search_term: z.string().optional().describe("Case-insensitive search term to resolve target node(s) if node_id is not yet known (e.g., 'runStoryTracer', 'SQLiteStorage')"),
      searchTerm: z.string().optional().describe("Alias for search_term (camelCase)"),
      packageName: z.string().optional().describe("Optional package filter when resolving target node(s) via search_term"),
      package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
      max_depth: z.number().optional().describe("Maximum BFS traversal depth upstream and downstream (default: 4)"),
      maxDepth: z.number().optional().describe("Alias for max_depth (camelCase)"),
      create_view: z.boolean().optional().describe("Deprecated no-op retained for backward compatibility; use chomp_manage_stories for Guided flows."),
      createView: z.boolean().optional().describe("Deprecated alias for create_view.")
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath, repoId, dbPath } = resolveSessionRepo();
      if (!existsSync(dbPath)) {
        throw new Error(`Chomp database not found at ${dbPath}. Please run 'chomp analyze .' first.`);
      }

      const graph = await loadActiveGraphWithShims(repoPath, dbPath, repoId);

      if (!graph) {
        throw new Error(`Graph data for repository '${repoId}' not found in the database. Please run 'chomp analyze .' first.`);
      }

      const portOverlays = await withStorage(dbPath, (s) =>
        s.getEntityOverlays(repoId, { layer: "L1_PORTS" })
      ).catch(() => []);

      const report = computeBlastRadius(
        graph,
        {
          nodeId: args.node_id ?? args.nodeId,
          nodeIds: args.node_ids ?? args.nodeIds,
          searchTerm: args.search_term ?? args.searchTerm,
          packageName: args.packageName ?? args.package_name,
          maxDepth: args.max_depth ?? args.maxDepth,
        },
        portOverlays
      );

      return {
        content: [{ type: "text", text: JSON.stringify(report, null, 2) }]
      };
    })
  );

  // Auto-register MCP tools owned by discovered plugins (`packages/mcp/src/plugins/<name>/` & `.chomp/plugins/<name>/`)
  const registeredToolNames = new Set<string>();
  for (const plugin of listChompPlugins()) {
    for (const pluginTool of plugin.mcpTools ?? []) {
      if (registeredToolNames.has(pluginTool.name)) continue;
      registeredToolNames.add(pluginTool.name);
      server.tool(
        pluginTool.name,
        pluginTool.description,
        pluginTool.inputSchema,
        withMcpToolErrorBoundary(async (args) => {
          const { repoPath, repoName, repoId, dbPath } = resolveSessionRepo();
          const settings = loadPluginSettings(repoPath, plugin);
          const ctx: ChompPluginToolContext = {
            repoPath,
            repoName,
            repoId,
            dbPath,
            settings,
            resolveSecret: (key) => resolvePluginSecret(plugin, settings, key),
            loadRawGraph: () => loadActiveGraphCached(dbPath, repoId),
            loadProjectedGraph: () => loadActiveGraphWithShims(repoPath, dbPath, repoId),
            withStorage: (fn) => withStorage(dbPath, fn),
            invalidateCache: () => invalidateMcpGraphCache(dbPath),
            runSelf: (opts) =>
              runChompPlugin(plugin, {
                repoPath,
                repoId,
                repoName,
                dbPath,
                persist: existsSync(dbPath),
                ...opts,
              }),
            setActiveView: (spec) =>
              writePluginActiveView(
                {
                  repoPath,
                  repoId,
                  repoName,
                  pluginName: plugin.name,
                  layer: plugin.layer,
                },
                spec
              ),
          };

          const out = await pluginTool.handler(args, ctx);
          if (
            out &&
            typeof out === "object" &&
            "content" in out &&
            Array.isArray((out as any).content)
          ) {
            return out as any;
          }
          const text = typeof out === "string" ? out : JSON.stringify(out, null, 2);
          return {
            content: [{ type: "text" as const, text }],
          };
        })
      );
    }
  }

  server.tool(
    "chomp_get_conventions",
    "PAVED-ROAD CONVENTION DISCOVERY & `chomp.config.json` SCHEMA REFERENCE: Pure MCP reference tool for coding agents (works even before `chomp analyze` has run). Returns: (1) Chomp's built-in framework conventions (`nextjs`, `react`, `express`, `mcp`, `drizzle`, `payload`, `core`) so new code aligns to deterministic zero-config patterns, (2) active custom conventions & validation diagnostics from `chomp.config.json#conventions`, (3) remediation playbooks mapping `chomp_audit_health` signals (`UNRESOLVED_CALL`, `ORPHAN_CONTRACT`, `OPAQUE_BODY`, `DARK_FILE`) and `sk1/...` shape keys to either paved-road code alignment, declarative `chomp.config.json#conventions` rules, or `chomp_local_shims` Bridges, and (4) the complete `NodeMatcher` / `EdgeMatcher` / `EmitTemplate` schema and copy-ready config templates.",
    {
      framework: z
        .string()
        .optional()
        .describe(
          "Optional filter by framework name (e.g., 'nextjs', 'react', 'express', 'mcp', 'drizzle', 'payload', 'core')"
        ),
      entity_type: z
        .string()
        .optional()
        .describe(
          "Optional filter by produced entityType or primitive type (e.g., 'HTTP_ENDPOINT', 'REACT_COMPONENT', 'DB_QUERY', 'OPEN_CONNECTOR', 'RELATIONSHIP')"
        ),
      entityType: z.string().optional().describe("Alias for entity_type (camelCase)"),
      signal_kind: z
        .enum(["UNRESOLVED_CALL", "ORPHAN_CONTRACT", "OPAQUE_BODY", "DARK_FILE"])
        .optional()
        .describe(
          "Optional filter by self-diagnostic graph signal from chomp_audit_health"
        ),
      signalKind: z
        .enum(["UNRESOLVED_CALL", "ORPHAN_CONTRACT", "OPAQUE_BODY", "DARK_FILE"])
        .optional()
        .describe("Alias for signal_kind (camelCase)"),
      shape_key: z
        .string()
        .optional()
        .describe(
          "Optional sk1/... call shapeKey from chomp_audit_health signalClusters to receive targeted matcher vs. local-shim guidance"
        ),
      shapeKey: z.string().optional().describe("Alias for shape_key (camelCase)"),
      search_term: z
        .string()
        .optional()
        .describe(
          "Optional case-insensitive search term across rule id, description, entityType, patternId, and specRef"
        ),
      searchTerm: z.string().optional().describe("Alias for search_term (camelCase)"),
      include_schema: z
        .boolean()
        .optional()
        .describe(
          "When true, includes the full NodeMatcher / EdgeMatcher / EmitTemplate schema reference and config templates (default: false; pass true only when authoring chomp.config.json#conventions)."
        ),
      includeSchema: z.boolean().optional().describe("Alias for include_schema (camelCase)"),
      verbose: z
        .boolean()
        .optional()
        .describe(
          "When true, returns full raw `when` AST matcher objects and rules for frameworks not installed in this repo (default: false)."
        ),
    },
    withMcpToolErrorBoundary(async (args) => {
      const { repoPath } = resolveSessionRepo();
      const includeSchema = Boolean(args.include_schema ?? args.includeSchema ?? false);
      const hasExplicitFilter = Boolean(
        args.framework ||
          args.entity_type ||
          args.entityType ||
          args.signal_kind ||
          args.signalKind ||
          args.search_term ||
          args.searchTerm,
      );
      const report = getConventionsReference({
        repoPath,
        framework: args.framework,
        entityType: args.entity_type ?? args.entityType,
        signalKind: args.signal_kind ?? args.signalKind,
        shapeKey: args.shape_key ?? args.shapeKey,
        searchTerm: args.search_term ?? args.searchTerm,
        includeSchema,
      });

      const payload = formatCompactConventionsReference(report, {
        verbose: Boolean(args.verbose),
        hasExplicitFilter,
        includeSchema,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    })
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
