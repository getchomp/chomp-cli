/**
 * packages/mcp/src/plugins/enrich-nodes/index.ts
 *
 * Self-contained `enrich-nodes` plugin module (`L1_SEMANTIC`).
 * Auto-discovered from `packages/mcp/src/plugins/` with zero external plumbing:
 *   - State & settings folder: `.chomp/plugins/enrich-nodes/` (`settings.json`)
 *   - Declarative Settings UI (`settingsSchema`)
 *   - Inspector & HUD Presentation (`PluginPresentation` v1, including honest `Un-enriched` state)
 *   - Active View Spotlight (`ctx.setActiveView` + per-domain `summary.views`)
 *   - Owned MCP tool (`chomp_enrich_nodes`)
 *   - Owned CLI summary formatter (`formatCliSummary`)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import {
  ENRICH_NODES_PLUGIN_NAME,
  SEMANTIC_OVERLAY_LAYER,
  SEMANTIC_PRODUCER_SOURCE,
  SEMANTIC_SIDECAR_FILE_REL,
  buildEnrichmentQueue,
  buildEnrichmentStatus,
  enrichNodesPlugin,
  mergeNodesIntoSemanticSidecar,
  readSemanticSidecar,
} from "../../enrichNodesPlugin.js";
import { formatEnrichNodesSummary } from "../../intelligence.js";
import { defineChompPlugin } from "../../pluginRunner.js";

export const enrichNodesPluginModule = defineChompPlugin({
  ...enrichNodesPlugin,
  defaultEnabled: true,
  scanRepoFiles: false,
  settingsSchema: [
    {
      key: "flagStaleDrift",
      label: "Flag stale summaries",
      description: "Warn when code changes after a summary was generated.",
      kind: "boolean",
      defaultValue: true,
    },
    {
      key: "hideHudWhenEnriched",
      label: "Hide HUD row when complete",
      description: "Hide Summaries in the HUD when all nodes are summarized.",
      kind: "boolean",
      defaultValue: false,
    },
    {
      key: "persistSidecar",
      label: "Sync semantic sidecar",
      description:
        "Save semantic labels to .chomp/plugins/enrich-nodes/semantic.json so enrichments survive database rebuilds.",
      kind: "boolean",
      defaultValue: true,
    },
    {
      key: "includeExportedTypes",
      label: "Include exported types",
      description:
        "Count TypeScript interfaces and type aliases in enrichment coverage and priority queue targets.",
      kind: "boolean",
      defaultValue: true,
    },
  ],
  formatCliSummary: (res, ansi) => {
    const s = res.summary ?? {};
    if (typeof s.totalContracts !== "number") return [];
    const pct = s.coveragePct === null || s.coveragePct === undefined ? "N/A" : `${s.coveragePct}%`;
    return [
      `${ansi.dim("Summaries:")}     ${ansi.bold(pct)} summarized (${s.enrichedContracts ?? 0}/${s.totalContracts} nodes)  ·  ${
        (s.staleContracts ?? 0) === 0
          ? ansi.green("0 stale")
          : ansi.yellow(`${s.staleContracts} stale`)
      }`,
    ];
  },
  mcpTools: [
    {
      name: "chomp_enrich_nodes",
      description:
        "SUMMARIES PLUGIN: Supports prioritized work-queue inspection (`action: 'queue'` with inline JSDoc & code context + existing domain taxonomy), coverage reporting (`action: 'status'`), sidecar persistence (`action: 'export' | 'import'`), Summaries presentation refresh (`action: 'refresh'`), AND batch node summaries/overlays + `.chomp/rules.json` classification rules (`action: 'upsert'`, default when `nodes`/`overlays`/`rules`/`defaults` are passed; supports `defer_refresh: true` during bulk runs).",
      inputSchema: {
        action: z
          .enum(["upsert", "queue", "status", "refresh", "export", "import"])
          .optional()
          .describe(
            "Operation: 'queue' (prioritized unenriched/stale nodes with code context & domain taxonomy), 'status' (coverage & domain summary), 'upsert' (write nodes/overlays/rules), 'refresh' (recompute enrich-nodes presentation), 'export' (sync DB semantic overlays to semantic.json), or 'import' (hydrate from semantic.json)."
          ),
        packageName: z
          .string()
          .optional()
          .describe("Optional package filter for 'queue' or 'status' (e.g., 'core', '@chomp/web')"),
        package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
        status: z
          .enum(["needs_enrichment", "unenriched", "stale", "all"])
          .optional()
          .describe("Target filter for action 'queue' (default: 'needs_enrichment')"),
        includeTypes: z
          .boolean()
          .optional()
          .describe("Whether to include EXPORTED_TYPE nodes in 'queue' (defaults to plugin setting includeExportedTypes)"),
        include_types: z.boolean().optional().describe("Alias for includeTypes (snake_case)"),
        limit: z
          .number()
          .optional()
          .describe("Maximum queue items per page for action 'queue' (default: 40, max: 100)"),
        cursor: z
          .number()
          .optional()
          .describe("Zero-based pagination offset for action 'queue' (default: 0)"),
        includeContext: z
          .boolean()
          .optional()
          .describe("Include adjacent JSDoc summary and source code slice in action 'queue' (default: true)"),
        include_context: z.boolean().optional().describe("Alias for includeContext (snake_case)"),
        contextLines: z
          .number()
          .optional()
          .describe("Number of source lines after node start line to include in 'queue' (default: 18, max: 60)"),
        context_lines: z.number().optional().describe("Alias for contextLines (snake_case)"),
        deferRefresh: z
          .boolean()
          .optional()
          .describe("When true on 'upsert', skips recomputing package presentation overlays until a final 'refresh' call (faster & race-free for parallel/batched runs)"),
        defer_refresh: z.boolean().optional().describe("Alias for deferRefresh (snake_case)"),
        overwrite: z
          .boolean()
          .optional()
          .describe("When true on action 'import', overwrites existing DB semantic overlays from semantic.json (default: false)"),
        nodes: z
          .array(
            z.object({
              nodeId: z.string(),
              domain: z.string().optional(),
              humanLabel: z.string().optional(),
              summary: z.string().optional(),
              rationale: z.string().optional(),
              action: z
                .enum(["middleware_badge", "component_badge", "micro_node", "station_node"])
                .optional()
                .describe(
                  "Optional classification rule action for this node (`middleware_badge` = ◆ diamond badge, `component_badge` = ❖ 4-diamond badge, `micro_node` = ● internal helper, `station_node` = show as full node)"
                ),
              badgeLabel: z
                .string()
                .optional()
                .describe(
                  "Optional badge label when action is `middleware_badge` or `component_badge` (e.g. 'auth', 'protected', 'rate-limited')"
                ),
              badgeMode: z
                .enum(["fold_into_callers", "badge_on_node"])
                .optional()
                .describe(
                  "`fold_into_callers` folds leaf guards/components into callers; `badge_on_node` attaches the badge directly onto the matched node"
                ),
            })
          )
          .optional()
          .describe("Array of nodes to enrich or classify"),
        overlays: z
          .array(
            z.object({
              entityId: z.string().describe("Target node or edge ID"),
              layer: z
                .string()
                .default("L1_SEMANTIC")
                .describe(
                  "Overlay layer: L1_PORTS, L1_SEMANTIC, L1_DESIGN_SYSTEM, L2_RUNTIME, L3_INFRA, or PLUGIN:<name>"
                ),
              source: z
                .string()
                .default("agent")
                .describe(
                  "Overlay producer/plugin identifier (e.g. 'chomp_enrich_nodes', 'datadog', 'design-system', 'openapi')"
                ),
              environment: z
                .string()
                .default("default")
                .describe("Target environment (e.g. 'default', 'production', 'staging', 'local')"),
              payload: z
                .record(z.any())
                .describe(
                  "Structured JSON overlay payload (e.g. { p95Ms, errorRate, rps }, { inputTypes, outputType }, { title, kv, metrics, tags })"
                ),
              bodyHash: z
                .string()
                .nullable()
                .optional()
                .describe("Optional AST bodyHash at time of analysis for staleness tracking"),
              derivation: z
                .enum(["EXTRACTED", "INFERRED", "AI_HYPOTHESIS"])
                .optional()
                .describe("Epistemic provenance: EXTRACTED, INFERRED, or AI_HYPOTHESIS"),
              inputs: z
                .array(
                  z.object({
                    path: z.string(),
                    hash: z.string(),
                  })
                )
                .optional()
                .describe("Optional list of external non-AST input files ({ path, hash }) that this overlay depends on"),
              evidence: z
                .array(
                  z.object({
                    filePath: z.string(),
                    lineNumber: z.number().optional(),
                    snippet: z.string().optional(),
                    evidenceRole: z.string().optional(),
                  })
                )
                .optional()
                .describe("Optional source file and line evidence references"),
              runId: z.string().optional().describe("Optional run/commit identifier for prune-on-recommit"),
              pruneStaleBySource: z
                .boolean()
                .optional()
                .describe("When true, prunes obsolete rows from prior runs for this (layer, source, environment)"),
              merge: z
                .boolean()
                .optional()
                .describe("When true (default), merges payload into existing overlay for the same key"),
            })
          )
          .optional()
          .describe("Extensible multi-layer and plugin overlays to upsert into `entity_overlays`"),
        runId: z
          .string()
          .optional()
          .describe("Optional batch run identifier applied to all overlays in this call for prune-on-recommit"),
        pruneStaleBySource: z
          .boolean()
          .optional()
          .describe(
            "When true (default when runId is provided), prunes obsolete overlay rows from prior runs for each affected (layer, source, environment)"
          ),
        rules: z
          .array(
            z.object({
              id: z.string().optional(),
              name: z.string(),
              description: z.string().optional(),
              enabled: z.boolean().optional(),
              match: z.object({
                nodeId: z.string().optional(),
                namePattern: z.string().optional(),
                entityType: z.string().optional(),
                patternId: z.string().optional(),
                packageLabel: z.string().optional(),
                filePathPattern: z.string().optional(),
                overlayLayer: z.string().optional(),
                overlaySource: z.string().optional(),
                overlayField: z.string().optional(),
                overlayValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
              }),
              action: z.enum(["middleware_badge", "component_badge", "micro_node", "station_node"]),
              badgeLabel: z.string().optional(),
              badgeMode: z.enum(["fold_into_callers", "badge_on_node"]).optional(),
            })
          )
          .optional()
          .describe("Custom classification & folding rules to add or update in `.chomp/rules.json`"),
        defaults: z
          .object({
            foldMiddleware: z.boolean().optional(),
            foldComponents: z.boolean().optional(),
            foldMicroNodes: z.boolean().optional(),
          })
          .optional()
          .describe("Optional toggle overrides for the 3 built-in classification rules"),
        create_view: z
          .boolean()
          .optional()
          .describe(
            "When true, updates .chomp/current_view.json to highlight the enriched nodes in the UI. Leave false (default) during coding tasks; pass true only when answering user questions or walkthrough requests."
          ),
        createView: z.boolean().optional().describe("Alias for create_view (camelCase)"),
      },
      handler: async (args, ctx) => {
        const hasWriteArgs =
          Boolean(args.nodes && args.nodes.length > 0) ||
          Boolean(args.overlays && args.overlays.length > 0) ||
          Boolean(args.rules && args.rules.length > 0) ||
          Boolean(args.defaults);
        const action = args.action ?? (hasWriteArgs ? "upsert" : "refresh");
        const pkgName = args.packageName ?? args.package_name;

        const requireDbAndGraph = async () => {
          if (!existsSync(ctx.dbPath)) {
            throw new Error(`Chomp database not found at ${ctx.dbPath}.`);
          }
          const rawGraph = await ctx.loadRawGraph();
          if (!rawGraph) {
            throw new Error(
              `Graph data for repository '${ctx.repoId}' not found in the database. Please run 'chomp analyze .' first.`
            );
          }
          return rawGraph;
        };

        if (action === "status") {
          const rawGraph = await requireDbAndGraph();
          const existingOverlays = await ctx.withStorage((s) =>
            s.getEntityOverlays(ctx.repoId, { layers: [SEMANTIC_OVERLAY_LAYER] })
          );
          return buildEnrichmentStatus({
            graph: rawGraph,
            existingOverlays,
            repoPath: ctx.repoPath,
            settings: ctx.settings,
            packageName: pkgName,
          });
        }

        if (action === "queue") {
          const rawGraph = await requireDbAndGraph();
          const existingOverlays = await ctx.withStorage((s) =>
            s.getEntityOverlays(ctx.repoId, { layers: [SEMANTIC_OVERLAY_LAYER] })
          );
          return buildEnrichmentQueue({
            graph: rawGraph,
            existingOverlays,
            repoPath: ctx.repoPath,
            settings: ctx.settings,
            packageName: pkgName,
            status: args.status,
            includeTypes: args.includeTypes ?? args.include_types,
            limit: args.limit,
            cursor: args.cursor,
            includeContext: args.includeContext ?? args.include_context,
            contextLines: args.contextLines ?? args.context_lines,
          });
        }

        if (action === "export") {
          await requireDbAndGraph();
          const existingOverlays = await ctx.withStorage((s) =>
            s.getEntityOverlays(ctx.repoId, { layers: [SEMANTIC_OVERLAY_LAYER] })
          );
          const dbUpdates: Array<{
            nodeId: string;
            domain?: string;
            humanLabel?: string;
            summary?: string;
            rationale?: string;
            bodyHash?: string | null;
          }> = [];
          for (const ov of existingOverlays) {
            if (ov.source === ENRICH_NODES_PLUGIN_NAME) continue;
            const p = ov.payload ?? {};
            const domain =
              typeof p.domain === "string" && p.domain.trim() ? p.domain.trim() : undefined;
            const humanLabel =
              typeof p.humanLabel === "string" && p.humanLabel.trim()
                ? p.humanLabel.trim()
                : undefined;
            const summary =
              typeof p.summary === "string" && p.summary.trim() ? p.summary.trim() : undefined;
            const rationale =
              typeof p.rationale === "string" && p.rationale.trim()
                ? p.rationale.trim()
                : undefined;
            if (!domain && !humanLabel && !summary && !rationale) continue;
            dbUpdates.push({
              nodeId: ov.entityId,
              ...(domain ? { domain } : {}),
              ...(humanLabel ? { humanLabel } : {}),
              ...(summary ? { summary } : {}),
              ...(rationale ? { rationale } : {}),
              bodyHash: ov.bodyHash ?? null,
            });
          }
          const synced = mergeNodesIntoSemanticSidecar(ctx.repoPath, dbUpdates, existingOverlays);
          return {
            action: "export",
            path: synced.path,
            exportedCount: dbUpdates.length,
            totalSidecarNodes: synced.totalNodes,
            domains: synced.domains,
          };
        }

        if (action === "import") {
          const rawGraph = await requireDbAndGraph();
          const sidecar = readSemanticSidecar(ctx.repoPath);
          if (!sidecar) {
            return {
              action: "import",
              path: SEMANTIC_SIDECAR_FILE_REL,
              sidecarExists: false,
              importedCount: 0,
              skippedExistingCount: 0,
              unknownNodeIds: [],
            };
          }
          const nodeById = new Map(rawGraph.nodes.map((n) => [n.id, n]));
          const existingOverlays = await ctx.withStorage((s) =>
            s.getEntityOverlays(ctx.repoId, { layers: [SEMANTIC_OVERLAY_LAYER] })
          );
          const existingSemanticIds = new Set<string>();
          for (const ov of existingOverlays) {
            if (ov.source === ENRICH_NODES_PLUGIN_NAME) continue;
            const p = ov.payload ?? {};
            if (p.domain || p.humanLabel || p.summary || p.rationale) {
              existingSemanticIds.add(ov.entityId);
            }
          }

          const batch: any[] = [];
          const unknownNodeIds: string[] = [];
          let skippedExistingCount = 0;

          for (const [nodeId, entry] of Object.entries(sidecar.nodes)) {
            const node = nodeById.get(nodeId);
            if (!node) {
              unknownNodeIds.push(nodeId);
              continue;
            }
            if (!args.overwrite && existingSemanticIds.has(nodeId)) {
              skippedExistingCount++;
              continue;
            }
            const currentBodyHash =
              typeof node.metadata?.bodyHash === "string" ? node.metadata.bodyHash : null;
            batch.push({
              repositoryId: ctx.repoId,
              entityId: nodeId,
              layer: SEMANTIC_OVERLAY_LAYER,
              source: SEMANTIC_PRODUCER_SOURCE,
              environment: "default",
              derivation: "AI_HYPOTHESIS",
              ...(entry.bodyHash !== undefined
                ? { bodyHash: entry.bodyHash }
                : currentBodyHash
                  ? { bodyHash: currentBodyHash }
                  : {}),
              payload: {
                ...(entry.domain ? { domain: entry.domain } : {}),
                ...(entry.humanLabel ? { humanLabel: entry.humanLabel } : {}),
                ...(entry.summary ? { summary: entry.summary } : {}),
                ...(entry.rationale ? { rationale: entry.rationale } : {}),
              },
              merge: true,
            });
          }

          let refreshSummary: Record<string, any> = {};
          await ctx.withStorage(async (storage) => {
            if (batch.length > 0) {
              await storage.upsertEntityOverlays(batch, { repositoryId: ctx.repoId });
            }
            const runRes = await ctx.runSelf({ storage, graph: rawGraph, persist: true });
            refreshSummary = runRes.summary ?? {};
          });
          ctx.invalidateCache();

          return {
            action: "import",
            path: SEMANTIC_SIDECAR_FILE_REL,
            sidecarExists: true,
            importedCount: batch.length,
            skippedExistingCount,
            unknownNodeIds,
            remainingUnenriched: refreshSummary.unenrichedContracts ?? null,
            remainingStale: refreshSummary.staleContracts ?? null,
            coveragePct: refreshSummary.coveragePct ?? null,
          };
        }

        if (action === "refresh") {
          const rawGraph = existsSync(ctx.dbPath) ? await ctx.loadRawGraph() : null;
          let refreshSummary: Record<string, any> = {};
          if (existsSync(ctx.dbPath)) {
            await ctx.withStorage(async (storage) => {
              const runRes = await ctx.runSelf({
                storage,
                ...(rawGraph ? { graph: rawGraph } : {}),
                persist: true,
              });
              refreshSummary = runRes.summary ?? {};
            });
            ctx.invalidateCache();
          }
          return {
            action: "refresh",
            summary: formatEnrichNodesSummary({}, 0),
            ...refreshSummary,
          };
        }

        // action === "upsert"
        const layerCounts: Record<string, number> = {};
        let rulesAddedOrUpdated = 0;
        const unknownNodeIds: string[] = [];
        const newDomains: string[] = [];
        const deferRefresh = Boolean(args.deferRefresh ?? args.defer_refresh);
        let sidecarSynced = false;
        let refreshSummary: Record<string, any> | null = null;
        const validNodesForRules: any[] = [];

        if ((args.nodes && args.nodes.length > 0) || (args.overlays && args.overlays.length > 0)) {
          const rawGraph = await requireDbAndGraph();
          const nodeById = new Map((rawGraph.nodes ?? []).map((n) => [n.id, n]));
          const knownEntityIds = new Set<string>([
            ...(rawGraph.nodes ?? []).map((n) => n.id),
            ...(rawGraph.edges ?? []).map((e) => e.id),
          ]);

          const needsSidecar = ctx.settings.persistSidecar !== false && (args.nodes?.length ?? 0) > 0;
          const batchOverlays: any[] = [];
          const sidecarUpdates: Array<{
            nodeId: string;
            domain?: string;
            humanLabel?: string;
            summary?: string;
            rationale?: string;
            bodyHash?: string | null;
          }> = [];
          const submittedDomains: string[] = [];

          for (const node of args.nodes ?? []) {
            const targetNode = nodeById.get(node.nodeId);
            if (!targetNode) {
              if (!unknownNodeIds.includes(node.nodeId)) {
                unknownNodeIds.push(node.nodeId);
              }
              continue;
            }
            validNodesForRules.push(node);

            if (node.domain || node.humanLabel || node.summary || node.rationale) {
              const trimmedDomain = node.domain?.trim();
              if (trimmedDomain) {
                submittedDomains.push(trimmedDomain);
              }

              const currentBodyHash =
                typeof targetNode.metadata?.bodyHash === "string"
                  ? targetNode.metadata.bodyHash
                  : null;
              batchOverlays.push({
                repositoryId: ctx.repoId,
                entityId: node.nodeId,
                layer: SEMANTIC_OVERLAY_LAYER,
                source: SEMANTIC_PRODUCER_SOURCE,
                environment: "default",
                derivation: "AI_HYPOTHESIS",
                ...(currentBodyHash ? { bodyHash: currentBodyHash } : {}),
                payload: {
                  ...(trimmedDomain ? { domain: trimmedDomain } : {}),
                  ...(node.humanLabel?.trim() ? { humanLabel: node.humanLabel.trim() } : {}),
                  ...(node.summary?.trim() ? { summary: node.summary.trim() } : {}),
                  ...(node.rationale?.trim() ? { rationale: node.rationale.trim() } : {}),
                },
                merge: true,
              });
              sidecarUpdates.push({
                nodeId: node.nodeId,
                ...(trimmedDomain ? { domain: trimmedDomain } : {}),
                ...(node.humanLabel?.trim() ? { humanLabel: node.humanLabel.trim() } : {}),
                ...(node.summary?.trim() ? { summary: node.summary.trim() } : {}),
                ...(node.rationale?.trim() ? { rationale: node.rationale.trim() } : {}),
                bodyHash: currentBodyHash,
              });
              layerCounts[SEMANTIC_OVERLAY_LAYER] =
                (layerCounts[SEMANTIC_OVERLAY_LAYER] ?? 0) + 1;
            }
          }

          for (const ov of args.overlays ?? []) {
            if (!knownEntityIds.has(ov.entityId)) {
              if (!unknownNodeIds.includes(ov.entityId)) {
                unknownNodeIds.push(ov.entityId);
              }
              continue;
            }
            const layerName = (ov.layer || SEMANTIC_OVERLAY_LAYER).trim();
            batchOverlays.push({
              repositoryId: ctx.repoId,
              entityId: ov.entityId,
              layer: layerName,
              source: ov.source || "agent",
              environment: ov.environment || "default",
              payload: ov.payload || {},
              ...(ov.bodyHash !== undefined ? { bodyHash: ov.bodyHash } : {}),
              ...(ov.derivation ? { derivation: ov.derivation } : {}),
              ...(ov.inputs ? { inputs: ov.inputs } : {}),
              ...(ov.evidence ? { evidence: ov.evidence } : {}),
              ...(ov.runId ?? args.runId ? { runId: ov.runId ?? args.runId } : {}),
              ...(ov.pruneStaleBySource !== undefined
                ? { pruneStaleBySource: ov.pruneStaleBySource }
                : {}),
              merge: ov.merge ?? true,
            });
            layerCounts[layerName] = (layerCounts[layerName] ?? 0) + 1;
          }

          if (batchOverlays.length > 0) {
            let existingSemanticOverlays: any[] = [];
            refreshSummary = await ctx.withStorage<Record<string, any> | null>(async (storage) => {
              if (submittedDomains.length > 0 || needsSidecar) {
                existingSemanticOverlays = await storage.getEntityOverlays(ctx.repoId, {
                  layers: [SEMANTIC_OVERLAY_LAYER],
                });
                const existingDomainSet = new Set<string>();
                for (const ov of existingSemanticOverlays) {
                  if (ov.source === ENRICH_NODES_PLUGIN_NAME) continue;
                  const d = ov.payload?.domain;
                  if (typeof d === "string" && d.trim()) {
                    existingDomainSet.add(d.trim());
                  }
                }
                if (existingDomainSet.size > 0) {
                  const seenNew = new Set<string>();
                  for (const d of submittedDomains) {
                    if (!existingDomainSet.has(d) && !seenNew.has(d)) {
                      seenNew.add(d);
                      newDomains.push(d);
                    }
                  }
                }
              }

              await storage.upsertEntityOverlays(batchOverlays, {
                repositoryId: ctx.repoId,
                ...(args.runId ? { runId: args.runId } : {}),
                ...(args.pruneStaleBySource !== undefined
                  ? { pruneStaleBySource: args.pruneStaleBySource }
                  : {}),
              });
              if (!deferRefresh && layerCounts[SEMANTIC_OVERLAY_LAYER]) {
                const runRes = await ctx.runSelf({
                  storage,
                  graph: rawGraph,
                  persist: true,
                });
                return runRes.summary ?? {};
              }
              return null;
            });
            if (needsSidecar && sidecarUpdates.length > 0) {
              mergeNodesIntoSemanticSidecar(
                ctx.repoPath,
                sidecarUpdates,
                existingSemanticOverlays
              );
              sidecarSynced = true;
            }
            ctx.invalidateCache();
          }
        }

        const nodeRules = validNodesForRules
          .filter((n: any) => Boolean(n.action || n.badgeLabel))
          .map((n: any) => ({
            id: `agent-node-${n.nodeId}`,
            name: n.humanLabel
              ? `${n.humanLabel} (${n.action ?? "middleware_badge"})`
              : `Node ${n.nodeId} (${n.badgeLabel || n.action || "middleware_badge"})`,
            description: n.summary || `Agent rule for node ${n.nodeId}`,
            enabled: true,
            match: { nodeId: n.nodeId },
            action: n.action ?? ("middleware_badge" as const),
            ...(n.badgeLabel ? { badgeLabel: n.badgeLabel } : {}),
            badgeMode:
              n.badgeMode ??
              (n.badgeLabel ? ("badge_on_node" as const) : ("fold_into_callers" as const)),
          }));

        const allIncomingRules = [...nodeRules, ...(args.rules ?? [])];

        if (allIncomingRules.length > 0 || args.defaults) {
          const rulesPath = resolve(ctx.repoPath, ".chomp", "rules.json");
          let currentConfig: any = {
            version: 1,
            defaults: {
              foldMiddleware: true,
              foldComponents: true,
              foldMicroNodes: true,
            },
            customRules: [],
          };
          if (existsSync(rulesPath)) {
            try {
              currentConfig = JSON.parse(readFileSync(rulesPath, "utf8"));
            } catch {
              // Keep default structure if file was malformed
            }
          }
          if (!currentConfig.defaults || typeof currentConfig.defaults !== "object") {
            currentConfig.defaults = {
              foldMiddleware: true,
              foldComponents: true,
              foldMicroNodes: true,
            };
          }
          if (args.defaults) {
            if (typeof args.defaults.foldMiddleware === "boolean") {
              currentConfig.defaults.foldMiddleware = args.defaults.foldMiddleware;
            }
            if (typeof args.defaults.foldComponents === "boolean") {
              currentConfig.defaults.foldComponents = args.defaults.foldComponents;
            }
            if (typeof args.defaults.foldMicroNodes === "boolean") {
              currentConfig.defaults.foldMicroNodes = args.defaults.foldMicroNodes;
            }
          }
          if (!Array.isArray(currentConfig.customRules)) {
            currentConfig.customRules = [];
          }

          const nowIso = new Date().toISOString();
          for (const r of allIncomingRules) {
            const ruleId =
              r.id ||
              `agent-rule-${r.name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "")
                .slice(0, 32)}-${Date.now().toString(36).slice(-4)}`;
            const newEntry = {
              id: ruleId,
              name: r.name,
              ...(r.description ? { description: r.description } : {}),
              enabled: r.enabled ?? true,
              match: r.match,
              action: r.action,
              ...(r.badgeLabel ? { badgeLabel: r.badgeLabel } : {}),
              badgeMode: r.badgeMode ?? "fold_into_callers",
              createdBy: "agent",
              createdAt: nowIso,
            };
            const existingIdx = currentConfig.customRules.findIndex(
              (existing: any) => existing.id === ruleId
            );
            if (existingIdx >= 0) {
              currentConfig.customRules[existingIdx] = newEntry;
            } else {
              currentConfig.customRules.push(newEntry);
            }
            rulesAddedOrUpdated++;
          }

          mkdirSync(dirname(rulesPath), { recursive: true });
          writeFileSync(rulesPath, JSON.stringify(currentConfig, null, 2), "utf8");
        }

        if (args.create_view ?? args.createView) {
          const unknownSet = new Set(unknownNodeIds);
          const highlightIds = Array.from(
            new Set([
              ...validNodesForRules.map((n: any) => n.nodeId),
              ...(args.overlays ?? [])
                .map((o: any) => o.entityId)
                .filter((id: string) => !unknownSet.has(id)),
            ])
          ).slice(0, 40);
          if (highlightIds.length > 0) {
            const projected = await ctx.loadProjectedGraph();
            const annotations: Record<string, string> = {};
            for (const n of validNodesForRules) {
              if (n.summary || n.humanLabel || n.domain) {
                annotations[n.nodeId] = [n.domain, n.humanLabel, n.summary]
                  .filter(Boolean)
                  .join(" — ");
              }
            }
            ctx.setActiveView({
              title: "Updated node summaries",
              description: `Summarized ${highlightIds.length} node(s)`,
              highlightNodeIds: highlightIds,
              ...(Object.keys(annotations).length > 0 ? { nodeAnnotations: annotations } : {}),
              ...(projected ? { graph: projected } : {}),
            });
          }
        }

        return {
          action: "upsert",
          summary: formatEnrichNodesSummary(layerCounts, rulesAddedOrUpdated),
          writtenByLayer: layerCounts,
          rulesAddedOrUpdated,
          unknownNodeIds,
          newDomains,
          deferredRefresh: deferRefresh && Boolean(layerCounts[SEMANTIC_OVERLAY_LAYER]),
          sidecarSynced,
          ...(refreshSummary
            ? {
                remainingUnenriched: refreshSummary.unenrichedContracts ?? null,
                remainingStale: refreshSummary.staleContracts ?? null,
                coveragePct: refreshSummary.coveragePct ?? null,
              }
            : {}),
        };
      },
    },
  ],
});

export default enrichNodesPluginModule;
export { ENRICH_NODES_PLUGIN_NAME };
