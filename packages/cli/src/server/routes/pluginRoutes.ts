import { basename } from "node:path";
import type { Express } from "express";
import { CORE_EXTRACTOR_VERSION, analyzeTarget } from "@getchomp/core";
import {
  auditDesignSystem,
  getChompPlugin,
  getPluginEnvStatus,
  getPluginStateDirRel,
  loadPluginSettings,
  readMergeDecisions,
  readPluginLastRun,
  removeMergeDecision,
  runChompPlugin,
  savePluginSettings,
  upsertMergeDecision,
  type DesignSystemMergeKind,
} from "@getchomp/mcp";
import { loadExcludeWorkspaces } from "../../utils/branding.js";
import { resolveRepoName } from "../../utils/git.js";
import {
  buildEntityPresentations,
  buildPluginsOverview,
  computePluginFingerprint,
  failPluginRun,
  finishPluginRun,
  getPluginRun,
  isPluginRunning,
  startPluginRun,
} from "../../visualizer/pluginPresentationApi.js";
import {
  getActiveUiTarget,
  getPluginRegistryMeta,
  hydratePluginRunsForRepo,
  loadBaseGraphCached,
  type UiServerState,
} from "../graphLayoutState.js";

export function registerPluginRoutes(app: Express, state: UiServerState): void {
  app.get("/api/plugins", async (req, res) => {
    try {
      const requestedEnv =
        typeof req.query.environment === "string"
          ? req.query.environment.trim()
          : undefined;
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res.json({
          plugins: [],
          environment: requestedEnv || "default",
          fingerprint: {
            structureFp: "",
            pluginFp: computePluginFingerprint(
              [],
              hydratePluginRunsForRepo(state, activeTarget),
              getPluginRegistryMeta(activeTarget),
            ),
          },
        });
      }
      const repoPath = baseData.repo.path || activeTarget;
      return res.json(
        buildPluginsOverview({
          pluginOverlays: baseData.pluginOverlays,
          nodes: baseData.graph.nodes as any,
          registry: getPluginRegistryMeta(repoPath),
          runs: hydratePluginRunsForRepo(state, repoPath),
          structureFp: baseData.structureFp,
          environment: requestedEnv,
        }),
      );
    } catch (e) {
      console.error("Error building plugins overview:", e);
      return res.status(500).json({ error: "Failed to load plugin data" });
    }
  });

  app.get("/api/plugins/presentation", async (req, res) => {
    try {
      const entityId =
        typeof req.query.entityId === "string" ? req.query.entityId : "";
      if (!entityId) {
        return res.status(400).json({ error: "entityId is required" });
      }
      const requestedEnv =
        typeof req.query.environment === "string"
          ? req.query.environment.trim()
          : undefined;
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      if (!baseData) return res.json([]);
      const repoPath = baseData.repo.path || activeTarget;
      return res.json(
        buildEntityPresentations({
          pluginOverlays: baseData.pluginOverlays,
          entityId,
          registry: getPluginRegistryMeta(repoPath),
          nodes: baseData.graph.nodes as any,
          environment: requestedEnv,
        }),
      );
    } catch (e) {
      console.error("Error loading plugin presentation:", e);
      return res
        .status(500)
        .json({ error: "Failed to load plugin presentation" });
    }
  });

  app.get("/api/plugins/:name/settings", async (req, res) => {
    try {
      const name = String(req.params.name);
      const plugin = getChompPlugin(name);
      if (!plugin) {
        return res.status(404).json({ error: `Unknown plugin '${name}'` });
      }
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      const settings = loadPluginSettings(repoPath, plugin);
      const envStatus = getPluginEnvStatus(plugin, settings);
      return res.json({
        plugin: plugin.name,
        stateDir: getPluginStateDirRel(plugin.name),
        settingsSchema: plugin.settingsSchema ?? [],
        settings,
        ...(envStatus ? { envStatus } : {}),
      });
    } catch (e) {
      console.error("Error reading plugin settings:", e);
      return res.status(500).json({ error: "Failed to read plugin settings" });
    }
  });

  app.put("/api/plugins/:name/settings", async (req, res) => {
    try {
      const name = String(req.params.name);
      const plugin = getChompPlugin(name);
      if (!plugin) {
        return res.status(404).json({ error: `Unknown plugin '${name}'` });
      }
      const { target: activeTarget, dbPath: activeDbPath } =
        getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      const patch = req.body && typeof req.body === "object" ? req.body : {};
      const settings = savePluginSettings(repoPath, plugin, patch);
      const envStatus = getPluginEnvStatus(plugin, settings);
      state.layoutCache.clear();

      if (baseData && !isPluginRunning(state.pluginRuns, plugin.name)) {
        startPluginRun(state.pluginRuns, plugin.name);
        void (async () => {
          try {
            await runChompPlugin(plugin, {
              repoPath,
              repoId: baseData.repo.id,
              repoName:
                baseData.repo.name && baseData.repo.name !== basename(repoPath)
                  ? baseData.repo.name
                  : resolveRepoName(repoPath),
              dbPath: activeDbPath,
              graph: baseData.graph,
              excludeWorkspaces: loadExcludeWorkspaces(repoPath),
              persist: true,
            });
            finishPluginRun(state.pluginRuns, plugin.name);
          } catch (err: any) {
            failPluginRun(
              state.pluginRuns,
              plugin.name,
              err?.message ?? String(err),
            );
          } finally {
            state.baseGraphCache = null;
            state.layoutCache.clear();
          }
        })();
      }

      return res.json({
        plugin: plugin.name,
        stateDir: getPluginStateDirRel(plugin.name),
        settings,
        ...(envStatus ? { envStatus } : {}),
      });
    } catch (e) {
      console.error("Error saving plugin settings:", e);
      return res.status(500).json({ error: "Failed to save plugin settings" });
    }
  });

  app.get("/api/plugins/:name/status", async (req, res) => {
    const name = String(req.params.name);
    const mem = getPluginRun(state.pluginRuns, name);
    if (mem.state === "running") {
      return res.json(mem);
    }
    const { target: activeTarget } = getActiveUiTarget(state);
    const baseData = await loadBaseGraphCached(state);
    const repoPath = baseData?.repo.path || activeTarget;
    const disk = readPluginLastRun(repoPath, name);
    if (disk && (!mem.finishedAt || disk.finishedAt >= mem.finishedAt)) {
      return res.json({
        state: disk.status === "error" ? "error" : "idle",
        startedAt: disk.startedAt,
        finishedAt: disk.finishedAt,
        durationMs: disk.durationMs,
        ...(disk.presentationWarnings.length > 0
          ? { presentationWarnings: disk.presentationWarnings }
          : {}),
        ...(disk.error ? { error: disk.error } : {}),
      });
    }
    return res.json(mem);
  });

  app.post("/api/plugins/:name/run", async (req, res) => {
    try {
      const name = String(req.params.name);
      const plugin = getChompPlugin(name);
      if (!plugin) {
        return res.status(404).json({ error: `Unknown plugin '${name}'` });
      }
      if (isPluginRunning(state.pluginRuns, name)) {
        return res.status(202).json(getPluginRun(state.pluginRuns, name));
      }
      const runEnv =
        typeof req.body?.environment === "string" &&
        req.body.environment.trim()
          ? req.body.environment.trim()
          : undefined;
      const { target: activeTarget, dbPath: activeDbPath } =
        getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res
          .status(404)
          .json({ error: "No repositories or graph found in database." });
      }
      const repoPath = baseData.repo.path || activeTarget;
      const status = startPluginRun(state.pluginRuns, name);
      void (async () => {
        try {
          await runChompPlugin(plugin, {
            repoPath,
            repoId: baseData.repo.id,
            repoName:
              baseData.repo.name && baseData.repo.name !== basename(repoPath)
                ? baseData.repo.name
                : resolveRepoName(repoPath),
            dbPath: activeDbPath,
            graph: baseData.graph,
            excludeWorkspaces: loadExcludeWorkspaces(repoPath),
            environment: runEnv,
            persist: true,
          });
          finishPluginRun(state.pluginRuns, name);
        } catch (err: any) {
          failPluginRun(state.pluginRuns, name, err?.message ?? String(err));
        } finally {
          state.baseGraphCache = null;
          state.designSystemReportCache = null;
        }
      })();
      return res.status(202).json(status);
    } catch (e) {
      console.error("Error starting plugin run:", e);
      return res.status(500).json({ error: "Failed to start plugin run" });
    }
  });

  // Design System Evaluation Catalog API (Live Audit + Merge Tracker)
  app.get("/api/plugins/design-system/report", async (req, res) => {
    try {
      const refresh = req.query.refresh === "true";
      const { target: activeTarget, dbPath: activeDbPath } =
        getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      if (!baseData) {
        return res
          .status(404)
          .json({ error: "No repository graph found in database." });
      }
      const repoPath = baseData.repo.path || activeTarget;
      const cacheKey = `${repoPath}:${baseData.mtime ?? ""}`;
      if (
        !refresh &&
        state.designSystemReportCache &&
        state.designSystemReportCache.key === cacheKey
      ) {
        return res.json({
          ...state.designSystemReportCache.payload,
          mergeDecisions: readMergeDecisions(repoPath),
        });
      }
      const targetGraph = refresh
        ? analyzeTarget(
            repoPath,
            CORE_EXTRACTOR_VERSION,
            undefined,
            loadExcludeWorkspaces(repoPath),
          )
        : (baseData.graph as any);
      const payload = await auditDesignSystem({
        repoPath,
        repoId: baseData.repo.id,
        repoName:
          baseData.repo.name && baseData.repo.name !== basename(repoPath)
            ? baseData.repo.name
            : resolveRepoName(repoPath),
        dbPath: activeDbPath,
        graph: targetGraph,
        limit: 500,
        persistOverlays: false,
        autoPinCleanBaseline: false,
      });
      state.designSystemReportCache = { key: cacheKey, payload };
      return res.json({
        ...payload,
        mergeDecisions: readMergeDecisions(repoPath),
      });
    } catch (e: any) {
      console.error("Error running design-system catalog audit:", e);
      return res
        .status(500)
        .json({ error: e?.message || "Failed to audit design system" });
    }
  });

  app.get("/api/plugins/design-system/merges", async (_req, res) => {
    try {
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      return res.json({ mergeDecisions: readMergeDecisions(repoPath) });
    } catch (e: any) {
      return res
        .status(500)
        .json({ error: e?.message || "Failed to read merge decisions" });
    }
  });

  app.post("/api/plugins/design-system/merges", async (req, res) => {
    try {
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      const body = req.body ?? {};
      const kind = body.kind as DesignSystemMergeKind;
      if (kind !== "component" && kind !== "color" && kind !== "typography") {
        return res.status(400).json({
          error: "Invalid merge kind; expected component | color | typography.",
        });
      }
      if (
        !body.sourceId ||
        !body.sourceLabel ||
        !body.targetId ||
        !body.targetLabel
      ) {
        return res.status(400).json({
          error: "sourceId, sourceLabel, targetId, and targetLabel are required.",
        });
      }
      const { decision, decisions } = upsertMergeDecision(repoPath, {
        kind,
        sourceId: String(body.sourceId),
        sourceLabel: String(body.sourceLabel),
        ...(typeof body.sourceFilePath === "string"
          ? { sourceFilePath: body.sourceFilePath }
          : {}),
        ...(typeof body.sourceLineNumber === "number"
          ? { sourceLineNumber: body.sourceLineNumber }
          : {}),
        targetId: String(body.targetId),
        targetLabel: String(body.targetLabel),
        ...(typeof body.targetFilePath === "string"
          ? { targetFilePath: body.targetFilePath }
          : {}),
        ...(typeof body.similarity === "number"
          ? { similarity: body.similarity }
          : {}),
        ...(Array.isArray(body.sharedSignals)
          ? { sharedSignals: body.sharedSignals.map(String) }
          : {}),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
      });
      state.designSystemReportCache = null;
      return res.json({ decision, mergeDecisions: decisions });
    } catch (e: any) {
      return res
        .status(500)
        .json({ error: e?.message || "Failed to save merge decision" });
    }
  });

  app.delete("/api/plugins/design-system/merges", async (req, res) => {
    try {
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      const idOrSourceId = String(
        req.query.id ??
          req.body?.id ??
          req.query.sourceId ??
          req.body?.sourceId ??
          "",
      ).trim();
      const rawKind = req.query.kind ?? req.body?.kind;
      const kind =
        rawKind === "component" ||
        rawKind === "color" ||
        rawKind === "typography"
          ? rawKind
          : undefined;
      if (!idOrSourceId) {
        return res.status(400).json({ error: "id or sourceId is required" });
      }
      const { removed, decisions } = removeMergeDecision(
        repoPath,
        idOrSourceId,
        kind,
      );
      state.designSystemReportCache = null;
      return res.json({ removed, mergeDecisions: decisions });
    } catch (e: any) {
      return res
        .status(500)
        .json({ error: e?.message || "Failed to remove merge decision" });
    }
  });
}
