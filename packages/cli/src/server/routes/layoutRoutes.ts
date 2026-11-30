import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Express } from "express";
import {
  CORE_EXTRACTOR_VERSION,
  compareGraphs,
  type LayoutData,
  type RepresentationGraph,
} from "@getchomp/core";
import { createSQLiteStorage } from "@getchomp/db";
import { applyActivePluginProjections } from "@getchomp/mcp";
import { ansi } from "../../utils/branding.js";
import {
  getGitInfoAsync,
  listGitBranchesAndWorktrees,
  resolveGitRefInfo,
  resolveRepoName,
} from "../../utils/git.js";
import { stripEvidenceSnippetsFromGraph } from "../../visualizer/cloudLayoutClient.js";
import {
  clearDiskLayoutCache,
  computeWorkingTreeFingerprintAsync,
  readDiskDiffLayoutCache,
  readDiskLayoutCache,
  writeDiskDiffLayoutCache,
  writeDiskLayoutCache,
} from "../../visualizer/layoutCache.js";
import { computePluginFingerprint } from "../../visualizer/pluginPresentationApi.js";
import {
  getRulesFingerprint,
  loadRulesConfig,
} from "../../visualizer/rulesConfig.js";
import {
  buildLayout,
  extractFilteredLiveUserGraph,
  getActiveUiTarget,
  getAuthModeFingerprint,
  getCurrentDbMtime,
  getLocalShimsFileFp,
  getPluginRegistryMeta,
  hasGitCommitForDiff,
  hydratePluginRunsForRepo,
  invalidateAllServerCaches,
  loadBaseGraphCached,
  readGitBlobForDiff,
  resolveCommittedRefGraph,
  resolveScopedDiffPaths,
  resolveWorkingTreeSnapshotGraph,
  scheduleBackgroundPortHydration,
  triggerInitialPortHydrationAfterLayout,
  type BuildLayoutDiffOptions,
  type InMemoryBaseGraphContext,
  type UiServerState,
} from "../graphLayoutState.js";
import { buildAuthStatusPayload } from "./authSourceRoutes.js";

/**
 * Coalesces concurrent layout computations for the same `cacheKey` onto a single
 * in-flight Promise and removes the entry inside `finally` once settled.
 */
export function runSingleFlightLayoutBuild<T>(
  inFlightMap: Map<string, Promise<T>>,
  cacheKey: string,
  factory: () => Promise<T>,
): Promise<T> {
  const existing = inFlightMap.get(cacheKey);
  if (existing) {
    return existing;
  }

  let settled = false;
  let promise: Promise<T> | undefined;
  promise = (async () => {
    try {
      return await factory();
    } finally {
      settled = true;
      if (promise && inFlightMap.get(cacheKey) === promise) {
        inFlightMap.delete(cacheKey);
      }
    }
  })();

  if (!settled) {
    inFlightMap.set(cacheKey, promise);
  }
  return promise;
}

export function registerLayoutRoutes(app: Express, state: UiServerState): void {
  // GET /api/status — JSON snapshot or Server-Sent Events stream
  app.get("/api/status", (req, res) => {
    const { repoName: activeRepoName } = getActiveUiTarget(state);
    const current = state.statusTracker.getSnapshot();
    const enriched =
      current.state === "idle" && current.repoName !== activeRepoName
        ? { ...current, repoName: activeRepoName }
        : current;

    const wantsStream =
      req.query.stream === "true" ||
      (typeof req.headers.accept === "string" &&
        req.headers.accept.includes("text/event-stream"));

    if (!wantsStream) {
      return res.json(enriched);
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify(enriched)}\n\n`);

    const unsubscribe = state.statusTracker.subscribe((nextSnap) => {
      try {
        res.write(`data: ${JSON.stringify(nextSnap)}\n\n`);
      } catch {
        // Client disconnected
      }
    });
    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // Ignore write error on closed socket
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  });

  // GET /api/layout/fingerprint — decoupled structural vs plugin revalidation ([PAT-VIS-36])
  app.get("/api/layout/fingerprint", async (_req, res) => {
    try {
      const { target: activeTarget, dbPath: activeDbPath } =
        getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const dbMtime = baseData?.mtime ?? getCurrentDbMtime(activeDbPath);
      const repoPath = baseData?.repo?.path || activeTarget;
      const shimsFp = getLocalShimsFileFp(repoPath);
      const rulesFp = `${activeDbPath}:${getRulesFingerprint(activeDbPath)}:${shimsFp}:${getAuthModeFingerprint(state)}`;
      const wtFingerprint = await computeWorkingTreeFingerprintAsync(repoPath);
      return res.json({
        dbMtime,
        rulesFp,
        wtFingerprint,
        portsHydrating: Boolean(
          state.portHydrationInFlight || state.portHydrationQueued,
        ),
        structureFp: baseData?.structureFp ?? "",
        pluginFp: computePluginFingerprint(
          baseData?.pluginOverlays ?? [],
          hydratePluginRunsForRepo(state, repoPath),
          getPluginRegistryMeta(repoPath),
        ),
      });
    } catch (error: any) {
      return res.status(500).json({
        error: error?.message || "Failed to compute fingerprint",
      });
    }
  });

  // GET /api/git/branches — discover local branches, worktrees & dirty state
  app.get("/api/git/branches", async (_req, res) => {
    try {
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo?.path || activeTarget;
      const targets = await listGitBranchesAndWorktrees(repoPath);
      return res.json(targets);
    } catch (error: any) {
      return res.status(500).json({
        error: error?.message || "Failed to list git branches",
      });
    }
  });

  // POST /api/diff/refresh — manually refresh point-in-time working-tree snapshot
  app.post("/api/diff/refresh", (_req, res) => {
    state.workingTreeSnapshotCache = null;
    for (const key of Array.from(state.layoutCache.keys())) {
      if (key.includes(":diff")) {
        state.layoutCache.delete(key);
      }
    }
    return res.json({ ok: true, refreshedAt: new Date().toISOString() });
  });

  // GET /api/layout — primary Topological Unrolling layout endpoint
  app.get("/api/layout", async (req, res) => {
    try {
      const {
        target: activeTarget,
        repoName: activeRepoName,
        dbPath: activeDbPath,
      } = getActiveUiTarget(state);
      const diffMode = req.query.diff === "true" || req.query.diff === "1";
      const forceRefresh =
        req.query.refresh === "true" || req.query.refresh === "1";
      const rawBaseParam =
        typeof req.query.base === "string" && req.query.base.trim()
          ? req.query.base.trim()
          : undefined;
      const rawTargetParamRaw =
        typeof req.query.target === "string" && req.query.target.trim()
          ? req.query.target.trim()
          : undefined;
      const rawTargetParam =
        rawTargetParamRaw &&
        rawTargetParamRaw.toUpperCase() === "WORKING_TREE"
          ? "WORKING_TREE"
          : rawTargetParamRaw?.toLowerCase() === "working-tree"
            ? "WORKING_TREE"
            : rawTargetParamRaw;

      if (forceRefresh && (!diffMode || rawTargetParam !== "WORKING_TREE")) {
        clearDiskLayoutCache(activeDbPath);
        invalidateAllServerCaches(state);
      } else if (forceRefresh && diffMode && rawTargetParam === "WORKING_TREE") {
        state.workingTreeSnapshotCache = null;
        for (const key of Array.from(state.layoutCache.keys())) {
          if (key.includes(":diff")) state.layoutCache.delete(key);
        }
      }

      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res.status(404).json({
          error: "No repositories or graph found in database.",
          code: "NO_GRAPH",
        });
      }

      const {
        mtime: dbMtime,
        repo,
        graph,
        structuralOverlays: overlays,
        structureFp,
      } = baseData;
      const repoPath = repo.path || activeTarget;
      const liveGit = await getGitInfoAsync(repoPath);
      const activeBranchName =
        liveGit.branchName || repo.branchName || graph.branchName;
      const activeCommitSha =
        liveGit.commitSha || repo.commitSha || graph.commitSha;
      const activeCommitMessage = liveGit.commitMessage;
      const resolvedRemoteUrl = liveGit.remoteUrl;
      const resolvedUpdatedAt = dbMtime || Date.now();
      const shimsFp = getLocalShimsFileFp(repoPath);
      const rulesFp = `${getRulesFingerprint(activeDbPath)}:${shimsFp}`;
      const authModeFp = getAuthModeFingerprint(state);

      let resolvedBranchName = activeBranchName;
      let resolvedCommitSha = activeCommitSha;
      let resolvedCommitMessage = activeCommitMessage;
      let effectiveGraphForLayout: RepresentationGraph = graph;
      let diffOptions: BuildLayoutDiffOptions | undefined;
      let isCustomBranchView = false;
      let cacheKey: string;
      let diskCacheSeed = `${structureFp}:${rulesFp}:${authModeFp}`;
      let committedDiffBaseSha: string | undefined;
      let committedDiffTargetSha: string | undefined;
      let hydrateRefGraphsForBuild: (() => Promise<void>) | undefined;

      if (diffMode && repoPath && existsSync(repoPath)) {
        const gitTargets = await listGitBranchesAndWorktrees(repoPath);
        const inMemoryBase: InMemoryBaseGraphContext = {
          activeDbPath,
          baseData,
          activeCommitSha,
          workingTreeDirty: gitTargets.workingTreeDirty,
        };
        const currentBranch =
          activeBranchName || gitTargets.currentBranch || "HEAD";
        const defaultBase = gitTargets.defaultBaseBranch || currentBranch;
        const hasDefaultBaseBranch = gitTargets.branches.some(
          (b) => b.name === defaultBase,
        );

        const effectiveBaseRef =
          rawBaseParam ??
          (rawTargetParam === "WORKING_TREE"
            ? currentBranch
            : currentBranch !== defaultBase && hasDefaultBaseBranch
              ? defaultBase
              : currentBranch);

        const effectiveTargetRef =
          rawTargetParam ??
          (currentBranch && currentBranch !== effectiveBaseRef
            ? currentBranch
            : "WORKING_TREE");

        const baseRefInfo = await resolveGitRefInfo(
          repoPath,
          effectiveBaseRef,
          gitTargets,
        );
        if (baseRefInfo) {
          resolvedBranchName = effectiveBaseRef;
          resolvedCommitSha = baseRefInfo.fullCommitSha;
          resolvedCommitMessage =
            baseRefInfo.commitMessage ?? activeCommitMessage;
        }

        if (effectiveTargetRef !== "WORKING_TREE") {
          const targetRefInfo = await resolveGitRefInfo(
            repoPath,
            effectiveTargetRef,
            gitTargets,
          );
          if (!targetRefInfo) {
            return res.status(404).json({
              error: `Unable to resolve git ref '${effectiveTargetRef}' in ${repoPath}`,
              code: "UNKNOWN_GIT_REF",
            });
          }
          const baseShaFull =
            baseRefInfo?.fullCommitSha ?? activeCommitSha ?? "base";
          const targetShaFull = targetRefInfo.fullCommitSha;
          committedDiffBaseSha = baseShaFull;
          committedDiffTargetSha = targetShaFull;
          cacheKey = `${activeDbPath}:${rulesFp}:${authModeFp}:diff-ref:${baseShaFull}:${targetShaFull}:${effectiveBaseRef}:${effectiveTargetRef}`;
          diffOptions = {
            baseCommitSha: baseRefInfo?.commitSha ?? activeCommitSha?.slice(0, 7),
            baseFullCommitSha: baseRefInfo?.fullCommitSha ?? activeCommitSha,
            baseRef: effectiveBaseRef,
            baseCommitMessage: baseRefInfo?.commitMessage ?? activeCommitMessage,
            targetCommitSha: targetRefInfo.commitSha,
            targetFullCommitSha: targetRefInfo.fullCommitSha,
            targetRef: effectiveTargetRef,
            targetCommitMessage: targetRefInfo.commitMessage,
            isWorkingTreeSnapshot: false,
          };
          hydrateRefGraphsForBuild = async () => {
            const [baseResolved, targetResolved] = await Promise.all([
              resolveCommittedRefGraph(repoPath, effectiveBaseRef, {
                dbPath: activeDbPath,
                forceRefresh,
                resolvedRef: baseRefInfo,
                inMemoryBase,
              }).catch(() => null),
              resolveCommittedRefGraph(repoPath, effectiveTargetRef, {
                dbPath: activeDbPath,
                forceRefresh,
                resolvedRef: targetRefInfo,
                inMemoryBase,
              }),
            ]);
            if (baseResolved?.commitMessage) {
              resolvedCommitMessage = baseResolved.commitMessage;
            }
            diffOptions = {
              ...diffOptions,
              baseGraph: baseResolved?.graph ?? graph,
              ...(baseResolved?.commitMessage
                ? { baseCommitMessage: baseResolved.commitMessage }
                : {}),
              targetGraph: targetResolved.graph,
              ...(targetResolved.commitMessage
                ? { targetCommitMessage: targetResolved.commitMessage }
                : {}),
            };
          };
        } else {
          const wtFingerprint =
            await computeWorkingTreeFingerprintAsync(repoPath);
          const snap = resolveWorkingTreeSnapshotGraph(
            state,
            repoPath,
            wtFingerprint,
            forceRefresh,
          );
          const baseShaFull =
            baseRefInfo?.fullCommitSha ?? activeCommitSha ?? String(dbMtime);
          cacheKey = `${activeDbPath}:${rulesFp}:${authModeFp}:diff-wt:${baseShaFull}:${snap.snapshotAt}:${effectiveBaseRef}`;
          diffOptions = {
            baseCommitSha: baseRefInfo?.commitSha ?? activeCommitSha?.slice(0, 7),
            baseFullCommitSha: baseRefInfo?.fullCommitSha ?? activeCommitSha,
            baseRef: effectiveBaseRef,
            baseCommitMessage: baseRefInfo?.commitMessage ?? activeCommitMessage,
            targetGraph: snap.liveGraph,
            targetRef: "WORKING_TREE",
            isWorkingTreeSnapshot: true,
            snapshotAt: snap.snapshotAt,
          };
          hydrateRefGraphsForBuild = async () => {
            const baseResolved = await resolveCommittedRefGraph(
              repoPath,
              effectiveBaseRef,
              {
                dbPath: activeDbPath,
                forceRefresh,
                resolvedRef: baseRefInfo,
                inMemoryBase,
              },
            ).catch(() => null);
            if (baseResolved?.commitMessage) {
              resolvedCommitMessage = baseResolved.commitMessage;
            }
            diffOptions = {
              ...diffOptions,
              baseGraph: baseResolved?.graph ?? graph,
              ...(baseResolved?.commitMessage
                ? { baseCommitMessage: baseResolved.commitMessage }
                : {}),
            };
          };
        }
      } else if (
        !diffMode &&
        rawBaseParam &&
        repoPath &&
        existsSync(repoPath) &&
        rawBaseParam !== activeBranchName
      ) {
        const switchedRefInfo = await resolveGitRefInfo(repoPath, rawBaseParam);
        if (switchedRefInfo) {
          resolvedBranchName = rawBaseParam;
          resolvedCommitSha = switchedRefInfo.fullCommitSha;
          resolvedCommitMessage = switchedRefInfo.commitMessage;
          isCustomBranchView = true;
          diskCacheSeed = `branch:${switchedRefInfo.fullCommitSha}:${CORE_EXTRACTOR_VERSION}:${rulesFp}:${authModeFp}`;
          cacheKey = `${activeDbPath}:${rulesFp}:${authModeFp}:branch:${switchedRefInfo.fullCommitSha}:${rawBaseParam}`;
          hydrateRefGraphsForBuild = async () => {
            const switched = await resolveCommittedRefGraph(
              repoPath,
              rawBaseParam,
              {
                dbPath: activeDbPath,
                forceRefresh,
                resolvedRef: switchedRefInfo,
                inMemoryBase: { activeDbPath, baseData, activeCommitSha },
              },
            );
            effectiveGraphForLayout = switched.graph;
            if (switched.commitMessage) {
              resolvedCommitMessage = switched.commitMessage;
            }
          };
        } else {
          cacheKey = `${activeDbPath}:${structureFp || dbMtime}:${rulesFp}:${authModeFp}:normal`;
        }
      } else {
        cacheKey = diffMode
          ? `${activeDbPath}:${structureFp || dbMtime}:${rulesFp}:${authModeFp}:diff:fallback`
          : `${activeDbPath}:${structureFp || dbMtime}:${rulesFp}:${authModeFp}:normal`;
      }

      const stampLiveGitMetadata = (targetLayout: LayoutData) => {
        if (
          !diffMode &&
          !isCustomBranchView &&
          !targetLayout.diffSummary &&
          state.latestDiffSummary
        ) {
          targetLayout.diffSummary = state.latestDiffSummary.summary;
        }
        if (diffMode && targetLayout.diffSummary && diffOptions) {
          targetLayout.diffSummary = {
            ...targetLayout.diffSummary,
            ...(diffOptions.baseCommitSha
              ? { baseCommitSha: diffOptions.baseCommitSha }
              : {}),
            ...(diffOptions.baseRef ? { baseRef: diffOptions.baseRef } : {}),
            ...(diffOptions.baseCommitMessage
              ? { baseCommitMessage: diffOptions.baseCommitMessage }
              : {}),
            ...(diffOptions.targetCommitSha
              ? { targetCommitSha: diffOptions.targetCommitSha }
              : {}),
            ...(diffOptions.targetRef ? { targetRef: diffOptions.targetRef } : {}),
            ...(diffOptions.targetCommitMessage
              ? { targetCommitMessage: diffOptions.targetCommitMessage }
              : {}),
            ...(diffOptions.isWorkingTreeSnapshot !== undefined
              ? { isWorkingTreeSnapshot: diffOptions.isWorkingTreeSnapshot }
              : {}),
            ...(diffOptions.snapshotAt
              ? { snapshotAt: diffOptions.snapshotAt }
              : {}),
          };
        }
        if (resolvedBranchName) {
          targetLayout.branchName = resolvedBranchName;
          if (targetLayout.healthSummary) {
            targetLayout.healthSummary.branchName = resolvedBranchName;
          }
        }
        if (resolvedCommitSha) {
          targetLayout.commitSha = resolvedCommitSha;
          if (targetLayout.healthSummary) {
            targetLayout.healthSummary.commitSha = resolvedCommitSha;
          }
        }
        if (resolvedCommitMessage) {
          targetLayout.commitMessage = resolvedCommitMessage;
          if (targetLayout.healthSummary) {
            targetLayout.healthSummary.commitMessage = resolvedCommitMessage;
          }
        }
        if (resolvedRemoteUrl) {
          targetLayout.remoteUrl = resolvedRemoteUrl;
        }
        targetLayout.updatedAt = resolvedUpdatedAt;
        if (targetLayout.healthSummary) {
          targetLayout.healthSummary.updatedAt = resolvedUpdatedAt;
        }
        if (targetLayout.entitlement) {
          state.latestEntitlement = targetLayout.entitlement;
        }
      };

      if (state.layoutCache.has(cacheKey)) {
        const cached = state.layoutCache.get(cacheKey)!;
        stampLiveGitMetadata(cached);
        triggerInitialPortHydrationAfterLayout(state);
        return res.json(cached);
      }

      if (
        diffMode &&
        committedDiffBaseSha &&
        committedDiffTargetSha &&
        !forceRefresh
      ) {
        const diffDiskSeed = `${CORE_EXTRACTOR_VERSION}:${rulesFp}:${authModeFp}`;
        const diffDiskHit = readDiskDiffLayoutCache(
          activeDbPath,
          committedDiffBaseSha,
          committedDiffTargetSha,
          diffDiskSeed,
        );
        if (diffDiskHit) {
          stampLiveGitMetadata(diffDiskHit);
          state.layoutCache.set(cacheKey, diffDiskHit);
          state.statusTracker.complete(1);
          triggerInitialPortHydrationAfterLayout(state);
          return res.json(diffDiskHit);
        }
      }

      if (!diffMode && !forceRefresh) {
        const diskHit = readDiskLayoutCache(activeDbPath, diskCacheSeed);
        if (diskHit) {
          if (diskHit.entitlement) {
            state.latestEntitlement = diskHit.entitlement;
          }
          stampLiveGitMetadata(diskHit);
          state.layoutCache.set(cacheKey, diskHit);
          state.statusTracker.complete(1);
          triggerInitialPortHydrationAfterLayout(state);
          return res.json(diskHit);
        }
      }

      const resultLayout = await runSingleFlightLayoutBuild(
        state.layoutInFlight,
        cacheKey,
        async () => {
          if (hydrateRefGraphsForBuild) {
            await hydrateRefGraphsForBuild();
          }

          if (state.debug) {
            console.log(
              `\n📐 Layout request — ${effectiveGraphForLayout.nodes.length} nodes, ${effectiveGraphForLayout.edges.length} edges` +
                (diffMode
                  ? ` [diff mode · ${diffOptions?.baseRef ?? "base"} -> ${diffOptions?.targetRef ?? "target"}]`
                  : ""),
            );
          }

          const canonicalRepoName = repoPath
            ? resolveRepoName(repoPath)
            : activeRepoName;
          const resolvedRepoName =
            repo.name && (!repoPath || repo.name !== basename(repoPath))
              ? repo.name
              : canonicalRepoName || repo.name || activeRepoName || "repository";
          const resolvedRepoId =
            repo.id || resolvedRepoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
          const rulesConfig = loadRulesConfig(activeDbPath);
          const contractCount =
            effectiveGraphForLayout.nodes.filter((n) => n.type === "CONTRACT")
              .length || effectiveGraphForLayout.nodes.length;
          const packageCount =
            effectiveGraphForLayout.nodes.filter(
              (n) => n.entityType === "DEPLOYMENT_UNIT",
            ).length || 1;
          const buildStartMs = Date.now();
          state.statusTracker.begin({
            repoName: resolvedRepoName,
            branchName: resolvedBranchName,
            diffMode,
            contractCount,
            packageCount,
          });
          let layout: LayoutData;
          let liveGraph: RepresentationGraph | undefined;
          try {
            const built = await buildLayout(
              effectiveGraphForLayout,
              repoPath,
              diffMode,
              resolvedRepoName,
              diffOptions?.targetGraph,
              rulesConfig,
              isCustomBranchView ? undefined : overlays,
              Boolean(state.debug),
              state.cloudUrl,
              (stage) => state.statusTracker.advance(stage),
              Boolean(state.remote),
              diffOptions,
            );
            layout = built.layout;
            liveGraph = built.liveGraph;
          } catch (buildErr: any) {
            state.statusTracker.fail(buildErr?.message || "Layout build failed");
            throw buildErr;
          }
          state.statusTracker.complete(Date.now() - buildStartMs);
          (layout as any).repoId = resolvedRepoId;
          if (layout.entitlement) {
            state.latestEntitlement = layout.entitlement;
          }
          stampLiveGitMetadata(layout);

          if (diffMode && liveGraph && diffOptions?.isWorkingTreeSnapshot) {
            state.liveGraphCache = { key: cacheKey, liveGraph };
          }
          if (diffMode && layout.diffSummary) {
            state.latestDiffSummary = {
              fingerprintKey: cacheKey,
              summary: layout.diffSummary,
            };
            if (committedDiffBaseSha && committedDiffTargetSha) {
              const diffDiskSeed = `${CORE_EXTRACTOR_VERSION}:${rulesFp}:${authModeFp}`;
              writeDiskDiffLayoutCache(
                activeDbPath,
                committedDiffBaseSha,
                committedDiffTargetSha,
                diffDiskSeed,
                layout,
              );
            }
          } else if (!diffMode) {
            writeDiskLayoutCache(activeDbPath, diskCacheSeed, layout);
          }

          if (state.layoutCache.size >= 8) {
            const oldestKey = state.layoutCache.keys().next().value;
            if (oldestKey) state.layoutCache.delete(oldestKey);
          }
          state.layoutCache.set(cacheKey, layout);

          const revisionLogKey = `${activeDbPath}:${structureFp || dbMtime}:${rulesFp}:${authModeFp}`;
          if (state.debug || process.env.CHOMP_DEBUG_LAYOUT === "1") {
            console.log(
              `✅  Layout complete — ${layout.nodes.length} positioned nodes, ` +
                `${layout.islandNodes.length} islands, ${layout.badgeNodes.length} badge hubs`,
            );
          } else if (!state.loggedBoardRevisions.has(revisionLogKey)) {
            state.loggedBoardRevisions.add(revisionLogKey);
            const pkgCount = Object.keys(layout.packageBounds ?? {}).length || 1;
            console.log(
              `  ${ansi.green("✓")} ${ansi.bold("Chomp Map ready")} ${ansi.dim(`— mapped ${layout.nodes.length} nodes across ${pkgCount} package${pkgCount === 1 ? "" : "s"}`)}`,
            );
            if (!state.isMasterLocalMode && layout.entitlement) {
              const ent = layout.entitlement;
              const authStatus = buildAuthStatusPayload(state);
              const handleTag = ent.githubHandle
                ? `@${ent.githubHandle.replace(/^@+/, "")}`
                : authStatus.githubHandle
                  ? `@${authStatus.githubHandle}`
                  : "";
              if (ent.previewMode) {
                const isExpired =
                  ent.gatingMode === "enforced" && ent.tier === "trial_expired";
                const lockDetail = ent.lockedStationCount
                  ? ` (${ent.unlockedStationCount ?? 100} stations shown · ${ent.lockedStationCount} locked)`
                  : "";
                const actionHint = isExpired
                  ? "upgrade at https://getchomp.dev/account"
                  : ent.gatingMode === "enforced"
                    ? "sign in with GitHub in browser for 14-day full trial"
                    : "sign in with GitHub in browser for free Early Access";
                console.log(
                  `  ${ansi.yellowBold("↳")} ${ansi.dim("Visualizer Access:")} ${isExpired ? "14-Day Trial Ended" : "Preview Mode"}${lockDetail} — ${actionHint}`,
                );
              } else {
                const tierText =
                  ent.tier === "early_access" ||
                  (ent.gatingMode !== "enforced" && ent.tier === "trial")
                    ? "Early Access (Full repo unlocked)"
                    : ent.tier === "trial"
                      ? `14-Day Trial (${ent.trialDaysRemaining ? `${ent.trialDaysRemaining}d remaining · ` : ""}Full repo unlocked)`
                      : ent.tier === "team"
                        ? "Team Plan (Full repo unlocked)"
                        : ent.tier === "pro"
                          ? "Solo Pro (Full repo unlocked)"
                          : ent.tier === "vip"
                            ? "VIP Partner (Full repo unlocked)"
                            : "Full repo unlocked";
                console.log(
                  `  ${ansi.cyan("↳")} ${ansi.dim("Visualizer Access:")} ${tierText}${handleTag ? ` ${ansi.dim(`· ${handleTag}`)}` : ""}`,
                );
              }
            }
          }

          return layout;
        },
      );
      triggerInitialPortHydrationAfterLayout(state);
      return res.json(resultLayout);
    } catch (error: any) {
      console.error("Layout error:", error);
      if (error.lintErrors) {
        return res.status(500).json({
          error: error.message,
          details: error.lintErrors,
        });
      }
      return res.status(500).json({
        error: error.message || "Internal server error",
        ...(error.code ? { code: String(error.code) } : {}),
        ...(typeof error.upstreamStatus === "number"
          ? { upstreamStatus: error.upstreamStatus }
          : {}),
        ...(error.rayId ? { rayId: String(error.rayId) } : {}),
        ...(error.upstreamUrl ? { upstreamUrl: String(error.upstreamUrl) } : {}),
      });
    }
  });

  // GET /api/graph — raw sanitized graph + structural overlays for inspector evidence
  app.get("/api/graph", async (req, res) => {
    try {
      const { target: activeTarget, dbPath: activeDbPath } =
        getActiveUiTarget(state);
      const diffMode = req.query.diff === "true" || req.query.diff === "1";
      const rawBaseParam =
        typeof req.query.base === "string" && req.query.base.trim()
          ? req.query.base.trim()
          : undefined;
      const rawTargetParamRaw =
        typeof req.query.target === "string" && req.query.target.trim()
          ? req.query.target.trim()
          : undefined;
      const rawTargetParam =
        rawTargetParamRaw &&
        rawTargetParamRaw.toUpperCase() === "WORKING_TREE"
          ? "WORKING_TREE"
          : rawTargetParamRaw?.toLowerCase() === "working-tree"
            ? "WORKING_TREE"
            : rawTargetParamRaw;

      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res.status(404).json({
          error: "No repositories or graph found in database.",
          code: "NO_GRAPH",
        });
      }
      const { repo, graph, structuralOverlays: overlays } = baseData;
      const repoPath = repo.path || activeTarget;
      const overlayLayers = loadRulesConfig(activeDbPath).overlayLayers;

      let activeBaseGraph = graph;
      if (
        !diffMode &&
        rawBaseParam &&
        repoPath &&
        existsSync(repoPath)
      ) {
        try {
          const resolved = await resolveCommittedRefGraph(repoPath, rawBaseParam, {
            dbPath: activeDbPath,
          });
          activeBaseGraph = resolved.graph;
        } catch {
          activeBaseGraph = graph;
        }
      }

      let projectedGraph = applyActivePluginProjections(activeBaseGraph, {
        repoPath,
        overlays: activeBaseGraph === graph ? overlays : [],
        overlayLayers,
      });

      if (diffMode && repoPath && existsSync(repoPath)) {
        const gitTargets = await listGitBranchesAndWorktrees(repoPath);
        const liveGit = await getGitInfoAsync(repoPath);
        const currentBranch =
          liveGit.branchName ||
          repo.branchName ||
          graph.branchName ||
          gitTargets.currentBranch ||
          "HEAD";
        const defaultBase = gitTargets.defaultBaseBranch || currentBranch;
        const hasDefaultBaseBranch = gitTargets.branches.some(
          (b) => b.name === defaultBase,
        );
        const effectiveBaseRef =
          rawBaseParam ??
          (rawTargetParam === "WORKING_TREE"
            ? currentBranch
            : currentBranch !== defaultBase && hasDefaultBaseBranch
              ? defaultBase
              : currentBranch);
        const effectiveTargetRef =
          rawTargetParam ??
          (currentBranch && currentBranch !== effectiveBaseRef
            ? currentBranch
            : "WORKING_TREE");

        const inMemoryBase: InMemoryBaseGraphContext = {
          activeDbPath,
          baseData,
          activeCommitSha: liveGit.commitSha || repo.commitSha || graph.commitSha,
          workingTreeDirty: gitTargets.workingTreeDirty,
        };
        const baseRefInfo = await resolveGitRefInfo(
          repoPath,
          effectiveBaseRef,
          gitTargets,
        );
        const baseResolved = await resolveCommittedRefGraph(
          repoPath,
          effectiveBaseRef,
          {
            dbPath: activeDbPath,
            resolvedRef: baseRefInfo,
            inMemoryBase,
          },
        ).catch(() => null);
        const baseRaw = baseResolved?.graph ?? graph;
        const baseSha = baseResolved?.fullCommitSha ?? graph.commitSha;

        let targetRaw: RepresentationGraph;
        let targetSha: string | undefined;
        let isWorkingTree = true;
        if (effectiveTargetRef !== "WORKING_TREE") {
          const targetRefInfo = await resolveGitRefInfo(
            repoPath,
            effectiveTargetRef,
            gitTargets,
          );
          const targetResolved = await resolveCommittedRefGraph(
            repoPath,
            effectiveTargetRef,
            {
              dbPath: activeDbPath,
              resolvedRef: targetRefInfo,
              inMemoryBase,
            },
          );
          targetRaw = targetResolved.graph;
          targetSha = targetResolved.fullCommitSha;
          isWorkingTree = false;
        } else {
          const wtFingerprint =
            await computeWorkingTreeFingerprintAsync(repoPath);
          const snap = resolveWorkingTreeSnapshotGraph(
            state,
            repoPath,
            wtFingerprint,
            false,
          );
          targetRaw = snap.liveGraph;
        }

        const scopedDiffPaths = resolveScopedDiffPaths(
          repoPath,
          baseSha,
          targetSha,
          isWorkingTree,
        );
        const baseForDiff = hasGitCommitForDiff(repoPath, baseSha)
          ? applyActivePluginProjections(baseRaw, {
              repoPath,
              overlayLayers,
              readRepoFileOverride: (rel) =>
                readGitBlobForDiff(repoPath, baseSha.trim(), rel, scopedDiffPaths),
            })
          : baseRaw;
        const projectedLiveGraph =
          !isWorkingTree && hasGitCommitForDiff(repoPath, targetSha)
            ? applyActivePluginProjections(targetRaw, {
                repoPath,
                overlayLayers,
                readRepoFileOverride: (rel) =>
                  readGitBlobForDiff(
                    repoPath,
                    targetSha.trim(),
                    rel,
                    scopedDiffPaths,
                  ),
              })
            : applyActivePluginProjections(targetRaw, {
                repoPath,
                overlayLayers,
              });
        const diffDelta = compareGraphs(baseForDiff, projectedLiveGraph);
        const removedNodes = Object.values(diffDelta.nodes)
          .filter((entry) => entry.status === "REMOVED" && entry.base)
          .map((entry) => entry.base!);
        const removedEdges = Object.values(diffDelta.edges)
          .filter((entry) => entry.status === "REMOVED" && entry.base)
          .map((entry) => entry.base!);
        projectedGraph = {
          ...projectedLiveGraph,
          nodes: [...projectedLiveGraph.nodes, ...removedNodes],
          edges: [...projectedLiveGraph.edges, ...removedEdges],
        };
      }

      let gridLayout = null;
      const gridLayoutPath = join(dirname(activeDbPath), "grid_layout.json");
      if (existsSync(gridLayoutPath)) {
        try {
          gridLayout = JSON.parse(readFileSync(gridLayoutPath, "utf-8"));
        } catch {
          console.error("Failed to parse grid_layout.json");
        }
      }

      const sanitizedGraph = stripEvidenceSnippetsFromGraph(projectedGraph);
      return res.json({
        nodes: sanitizedGraph.nodes,
        edges: sanitizedGraph.edges,
        overlays,
        gridLayout,
      });
    } catch (error) {
      console.error("Error fetching graph:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET / POST / DELETE /api/overlays — dedicated entity_overlays storage ([PAT-DB-03])
  app.get("/api/overlays", async (req, res) => {
    try {
      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res.json([]);
      }
      const entityId =
        typeof req.query.entityId === "string" ? req.query.entityId : undefined;
      const layer =
        typeof req.query.layer === "string" ? req.query.layer : undefined;
      const source =
        typeof req.query.source === "string" ? req.query.source : undefined;
      const environment =
        typeof req.query.environment === "string"
          ? req.query.environment
          : undefined;
      const filtered = baseData.overlays.filter((ov) => {
        if (entityId && ov.entityId !== entityId) return false;
        if (layer && ov.layer !== layer) return false;
        if (source && ov.source !== source) return false;
        if (environment && ov.environment !== environment) return false;
        return true;
      });
      return res.json(filtered);
    } catch (e) {
      console.error("Error fetching overlays:", e);
      return res.status(500).json({ error: "Failed to fetch entity overlays" });
    }
  });

  app.post("/api/overlays", async (req, res) => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const storage = createSQLiteStorage(activeDbPath);
      const repos = await storage.listRepositories();
      if (repos.length === 0) {
        await storage.close();
        return res.status(404).json({ error: "No repository found in database" });
      }
      const repo = repos[0];
      const items = Array.isArray(req.body)
        ? req.body
        : req.body?.overlays
          ? req.body.overlays
          : [req.body];
      const valid = items.filter(
        (item: any) =>
          item &&
          typeof item.entityId === "string" &&
          typeof item.layer === "string",
      );
      const runId =
        typeof req.body?.runId === "string" ? req.body.runId : undefined;
      const pruneStaleBySource =
        typeof req.body?.pruneStaleBySource === "boolean"
          ? req.body.pruneStaleBySource
          : undefined;
      await storage.upsertEntityOverlays(valid, {
        repositoryId: repo.id,
        ...(runId ? { runId } : {}),
        ...(pruneStaleBySource !== undefined ? { pruneStaleBySource } : {}),
      });
      await storage.close();
      state.layoutCache.clear();
      state.baseGraphCache = null;
      return res.json({ success: true, count: valid.length });
    } catch (e) {
      console.error("Error saving overlays:", e);
      return res.status(500).json({ error: "Failed to save entity overlays" });
    }
  });

  app.delete("/api/overlays", async (req, res) => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const storage = createSQLiteStorage(activeDbPath);
      const repos = await storage.listRepositories();
      if (repos.length === 0) {
        await storage.close();
        return res.status(404).json({ error: "No repository found in database" });
      }
      const repo = repos[0];
      const entityId = (req.body?.entityId ?? req.query.entityId) as
        | string
        | undefined;
      const layer = (req.body?.layer ?? req.query.layer) as string | undefined;
      const source = (req.body?.source ?? req.query.source) as
        | string
        | undefined;
      const environment = (req.body?.environment ?? req.query.environment) as
        | string
        | undefined;
      const activeRunId = (req.body?.activeRunId ?? req.query.activeRunId) as
        | string
        | undefined;
      if (activeRunId && layer && source) {
        const pruned = await storage.pruneEntityOverlays({
          repositoryId: repo.id,
          layer,
          source,
          environment,
          activeRunId,
        });
        await storage.close();
        state.layoutCache.clear();
        state.baseGraphCache = null;
        return res.json({ success: true, pruned });
      }
      if (!entityId || !layer) {
        await storage.close();
        return res
          .status(400)
          .json({ error: "entityId and layer are required" });
      }
      await storage.deleteEntityOverlay({
        repositoryId: repo.id,
        entityId,
        layer,
        source,
        environment,
      });
      await storage.close();
      state.layoutCache.clear();
      state.baseGraphCache = null;
      return res.json({ success: true });
    } catch (e) {
      console.error("Error deleting overlay:", e);
      return res.status(500).json({ error: "Failed to delete entity overlay" });
    }
  });

  // POST /api/ports/verify — trigger Speed 2 port valve hydration
  app.post("/api/ports/verify", async (req, res) => {
    try {
      const force = Boolean(req.body?.force);
      const result = await scheduleBackgroundPortHydration(state, force);
      if (!result) {
        return res
          .status(404)
          .json({ error: "No repository graph available to verify ports." });
      }
      return res.json(result);
    } catch (e: any) {
      return res
        .status(500)
        .json({ error: e?.message || "Failed to verify port valves" });
    }
  });

  // POST /api/telemetry — debug telemetry snapshot
  app.post("/api/telemetry", (req, res) => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const telemetryPath = join(dirname(activeDbPath), "telemetry.json");
      writeFileSync(telemetryPath, JSON.stringify(req.body, null, 2));
      return res.json({ success: true });
    } catch (e) {
      console.error("Telemetry error:", e);
      return res.status(500).json({ error: "Failed to write telemetry" });
    }
  });
}
