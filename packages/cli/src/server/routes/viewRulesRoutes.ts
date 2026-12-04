import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Express } from "express";
import { applyActivePluginProjections } from "@getchomp/mcp";
import { getGitInfoAsync, getGitInfoFromFs } from "../../utils/git.js";
import {
  loadRulesConfig,
  saveRulesConfig,
} from "../../visualizer/rulesConfig.js";
import {
  getActiveUiTarget,
  loadBaseGraphCached,
  type UiServerState,
} from "../graphLayoutState.js";

export function registerViewAndRulesRoutes(
  app: Express,
  state: UiServerState,
): void {
  // GET /api/view — read agentic view state (with repoId, branch-awareness + node-existence failsafe)
  app.get("/api/view", async (_req, res) => {
    try {
      const {
        target: activeTarget,
        repoName: activeRepoName,
        dbPath: activeDbPath,
      } = getActiveUiTarget(state);
      const viewPath = join(dirname(activeDbPath), "current_view.json");
      if (!existsSync(viewPath)) {
        state.viewValidationCache = null;
        return res.json(null);
      }
      const viewStat = statSync(viewPath);
      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res.json(null);
      }
      const repoPath = baseData.repo.path || activeTarget;
      const fsGit = getGitInfoFromFs(repoPath);
      const currentBranchName =
        fsGit.branchName ||
        baseData.repo.branchName ||
        baseData.graph.branchName;
      const viewCacheKey = `${viewPath}:${viewStat.mtimeMs}:${viewStat.size}:${baseData.key}:${currentBranchName ?? ""}`;
      if (
        state.viewValidationCache &&
        state.viewValidationCache.key === viewCacheKey
      ) {
        return res.json(state.viewValidationCache.payload);
      }

      const data = JSON.parse(readFileSync(viewPath, "utf-8"));
      if (!data || typeof data !== "object") {
        state.viewValidationCache = { key: viewCacheKey, payload: null };
        return res.json(null);
      }
      const rawSource = typeof data.source === "string" ? data.source.trim() : "";
      if (
        !rawSource ||
        rawSource === "custom_query" ||
        rawSource === "chomp_create_view"
      ) {
        state.viewValidationCache = { key: viewCacheKey, payload: null };
        return res.json(null);
      }
      const resolvedRepoName = baseData.repo.name || activeRepoName;
      const activeRepoId =
        baseData.repo.id ||
        resolvedRepoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");

      if (data.repoId && data.repoId !== activeRepoId) {
        state.viewValidationCache = { key: viewCacheKey, payload: null };
        return res.json(null);
      }
      if (
        data.repoName &&
        data.repoName !== resolvedRepoName &&
        data.repoName !== activeRepoName
      ) {
        state.viewValidationCache = { key: viewCacheKey, payload: null };
        return res.json(null);
      }

      const isBranchMismatch = Boolean(
        data.branchName &&
          currentBranchName &&
          data.branchName !== currentBranchName,
      );

      if (
        !isBranchMismatch &&
        Array.isArray(data.highlightNodeIds) &&
        data.highlightNodeIds.length > 0
      ) {
        const projectedForView = applyActivePluginProjections(baseData.graph, {
          repoPath,
          overlays: baseData.structuralOverlays,
        });
        const graphNodeIdSet = new Set(
          projectedForView.nodes.map(
            (n) => String(n.id).split("::")[0].split("@")[0],
          ),
        );
        const hasAnyMatchingNode = data.highlightNodeIds.some((rawId: any) =>
          graphNodeIdSet.has(String(rawId).split("::")[0].split("@")[0]),
        );
        if (!hasAnyMatchingNode) {
          state.viewValidationCache = { key: viewCacheKey, payload: null };
          return res.json(null);
        }
      }

      const payload = {
        ...data,
        repoId: activeRepoId,
        repoName: resolvedRepoName,
        ...(currentBranchName ? { currentBranchName } : {}),
        ...(isBranchMismatch
          ? { expired: true, expiredReason: "branch_mismatch" }
          : { expired: false }),
      };
      state.viewValidationCache = { key: viewCacheKey, payload };
      return res.json(payload);
    } catch (e) {
      console.error("Error reading view:", e);
      return res.json(null);
    }
  });

  // POST /api/view — activate an agentic or plugin spotlight view
  app.post("/api/view", async (req, res) => {
    try {
      const {
        target: activeTarget,
        repoName: activeRepoName,
        dbPath: activeDbPath,
      } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const resolvedRepoName = baseData?.repo.name || activeRepoName;
      const activeRepoId =
        baseData?.repo.id ||
        resolvedRepoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
      const repoPath = baseData?.repo.path || activeTarget;
      const liveGit = await getGitInfoAsync(repoPath, { includeCommitMessage: false });
      const currentBranchName =
        liveGit.branchName ||
        baseData?.repo.branchName ||
        baseData?.graph.branchName;

      const body = req.body ?? {};
      const payload = {
        title: typeof body.title === "string" ? body.title : "Spotlight View",
        description:
          typeof body.description === "string" ? body.description : "",
        highlightNodeIds: Array.isArray(body.highlightNodeIds)
          ? body.highlightNodeIds.filter(
              (id: unknown): id is string => typeof id === "string",
            )
          : [],
        ...(body.viewLevel === "package" || body.viewLevel === "system"
          ? { viewLevel: body.viewLevel }
          : {}),
        ...(typeof body.packageName === "string"
          ? { packageName: body.packageName }
          : {}),
        ...(body.nodeAnnotations && typeof body.nodeAnnotations === "object"
          ? { nodeAnnotations: body.nodeAnnotations }
          : {}),
        ...(typeof body.layer === "string" ? { layer: body.layer } : {}),
        ...(typeof body.source === "string" ? { source: body.source } : {}),
        repoId: activeRepoId,
        repoName: resolvedRepoName,
        ...(currentBranchName
          ? { branchName: currentBranchName, currentBranchName }
          : {}),
        createdAt: new Date().toISOString(),
        expired: false,
      };
      const viewPath = join(dirname(activeDbPath), "current_view.json");
      writeFileSync(viewPath, JSON.stringify(payload, null, 2), "utf-8");
      state.viewValidationCache = null;
      return res.json(payload);
    } catch (e) {
      console.error("Error writing view:", e);
      return res.status(500).json({ error: "Failed to save view" });
    }
  });

  // DELETE /api/view — clear agentic view state
  app.delete("/api/view", (_req, res) => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const viewPath = join(dirname(activeDbPath), "current_view.json");
      if (existsSync(viewPath)) {
        unlinkSync(viewPath);
      }
      state.viewValidationCache = null;
      return res.json({ success: true });
    } catch (e) {
      console.error("Error deleting view:", e);
      return res.status(500).json({ error: "Failed to delete view" });
    }
  });

  // GET /api/rules & PUT /api/rules — classification & folding rules (.chomp/rules.json)
  app.get("/api/rules", (_req, res) => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const config = loadRulesConfig(activeDbPath);
      return res.json(config);
    } catch (e) {
      console.error("Error reading rules config:", e);
      return res.status(500).json({ error: "Failed to read rules config" });
    }
  });

  app.put("/api/rules", (req, res) => {
    try {
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      const saved = saveRulesConfig(activeDbPath, req.body);
      state.layoutCache.clear();
      return res.json(saved);
    } catch (e) {
      console.error("Error saving rules config:", e);
      return res.status(500).json({ error: "Failed to save rules config" });
    }
  });
}
