/**
 * packages/mcp/src/plugins/design-system/index.ts
 *
 * Self-contained `design-system` plugin module (`L1_DESIGN_SYSTEM`).
 * Auto-discovered from `packages/mcp/src/plugins/` with zero external plumbing:
 *   - State & settings folder: `.chomp/plugins/design-system/` (`baseline.json`, `settings.json`)
 *   - Declarative Settings UI (`settingsSchema`)
 *   - Inspector & HUD Presentation (`PluginPresentation` v1)
 *   - Active View Spotlight (`ctx.setActiveView` + `summary.views`)
 *   - Owned MCP tools (`chomp_audit_design_system`, `chomp_diff_design_system`)
 *   - Owned CLI summary formatter (`formatCliSummary`)
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { CORE_EXTRACTOR_VERSION, analyzeTarget, type RepresentationGraph } from "@getchomp/core";
import { z } from "zod";
import {
  auditDesignSystem,
  createDesignSystemPlugin,
  diffDesignSystem,
  formatCompactDesignSystemAudit,
  type DesignSystemAnalysisReport,
} from "../../designSystemPlugin.js";
import { defineChompPlugin } from "../../pluginRunner.js";

function resolveLiveGraphIfDirty(
  repoPath: string,
  dbPath: string,
): RepresentationGraph | undefined {
  let needsLive = !existsSync(dbPath);
  if (!needsLive) {
    try {
      const status = execSync("git status --porcelain", {
        cwd: repoPath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      needsLive = status.trim().length > 0;
    } catch {
      needsLive = false;
    }
  }
  if (!needsLive) return undefined;

  let excludeWorkspaces = ["fixtures/cloned-repos", "fixtures/test-repos", "fixtures/research"];
  const cfgPath = resolve(repoPath, "chomp.config.json");
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      const ex = parsed.excludeWorkspaces ?? parsed.exclude_workspaces;
      if (Array.isArray(ex)) {
        excludeWorkspaces = ex.map(String);
      }
    } catch {
      // keep default exclusions on malformed config
    }
  }
  return analyzeTarget(repoPath, CORE_EXTRACTOR_VERSION, undefined, excludeWorkspaces);
}

const baseDesignSystemPlugin = createDesignSystemPlugin();

export const designSystemPluginModule = defineChompPlugin({
  ...baseDesignSystemPlugin,
  defaultEnabled: true,
  settingsSchema: [
    {
      key: "autoPinCleanBaseline",
      label: "Auto-pin clean baseline",
      description: "Save a baseline on first audit when the working tree is clean.",
      kind: "boolean",
      defaultValue: true,
    },
    {
      key: "maxDiagnosticsPerList",
      label: "Diagnostic limit",
      description: "Max items returned per list in chomp_audit_design_system.",
      kind: "number",
      defaultValue: 25,
      min: 5,
      max: 100,
      step: 5,
    },
  ],
  formatCliSummary: (res, ansi) => {
    const dsReport = res.summary?.report as DesignSystemAnalysisReport | undefined;
    if (!dsReport) return [];
    const lines: string[] = [];
    const s = dsReport.summary;
    const score = s.agentExtendabilityScore;
    const extColor =
      score === null ? ansi.dim : score >= 80 ? ansi.green : score >= 65 ? ansi.cyan : ansi.yellow;
    const m = dsReport.agentExtendability.measures;
    const pct = (v: number | null) => (v === null ? "n/a" : `${v}%`);
    const frontendCount = dsReport.system.packages.filter((p) => p.frontend).length;
    lines.push(
      `${ansi.dim("System:")}        ${ansi.bold(dsReport.system.mode)} mode  ·  ${frontendCount} frontend package(s) in scope  ·  ${ansi.dim(dsReport.system.modeReason)}`
    );
    if (frontendCount === 0) {
      lines.push(
        `${ansi.dim("Status:")}        ${ansi.dim("Not applicable — no frontend packages detected (set designSystem.scope.packages in chomp.config.json to opt packages in).")}`
      );
      return lines;
    }
    lines.push(
      `${ansi.dim("Extendability:")} ${extColor(score === null ? "N/A (insufficient evidence)" : `${score}/100 (${s.agentExtendabilityGrade})`)}  ·  ${ansi.dim("token adherence")} ${pct(m.tokenAdherence)}  ·  ${ansi.dim("atom adoption")} ${pct(m.atomAdoption)}  ·  ${ansi.dim("dryness")} ${pct(m.dryness)}  ·  ${ansi.dim("encapsulation")} ${pct(m.encapsulation)}`
    );
    lines.push(
      `${ansi.dim("Hierarchy:")} ${s.routeCount} Route, ${s.templateCount} Template, ${s.organismCount} Organism, ${s.moleculeCount} Molecule, ${s.atomCount} Atom, ${s.utilityCount} Utility`
    );
    lines.push(
      `${ansi.dim("CSS Tokens:")}    ${ansi.bold(String(s.totalDefinedTokens))} (${s.primitiveTokenCount} primitive, ${s.semanticTokenCount} semantic, ${s.componentTokenCount} component, ${s.themeBridgeTokenCount} @theme)`
    );
    const candidateTotal = s.contrastCandidateCount ?? s.contrastPairsAudited;
    const passingContrast = s.contrastPairsAudited - s.contrastFailureCount;
    const contrastStatus =
      candidateTotal === 0
        ? ansi.yellow("0 of 0 candidate pairs audited (none discovered)")
        : s.contrastFailureCount === 0 && s.contrastPairsUnresolved === 0
          ? ansi.green(
              `${s.contrastPairsAudited} of ${candidateTotal} candidate pairs audited (${passingContrast}/${s.contrastPairsAudited} PASS)`
            )
          : ansi.yellow(
              `${s.contrastPairsAudited} of ${candidateTotal} candidate pairs audited (${passingContrast}/${s.contrastPairsAudited} PASS${s.contrastFailureCount > 0 ? `, ${s.contrastFailureCount} fail` : ""}${s.contrastPairsUnresolved > 0 ? `, ${s.contrastPairsUnresolved} unresolved` : ""})`
            );
    lines.push(
      `${ansi.dim("WCAG Contrast:")} ${contrastStatus}  ·  ${ansi.dim("Undefined var():")} ${
        s.undefinedTokenCount === 0 ? ansi.green("0") : ansi.yellow(String(s.undefinedTokenCount))
      }  ·  ${ansi.dim("Duplicate tokens:")} ${s.duplicateTokenCount}`
    );
    if (s.contrastPairsUnresolved > 0 || s.unsupportedFileCount > 0) {
      lines.push(
        `${ansi.yellow("Not evaluated:")} ${s.contrastPairsUnresolved} contrast pair/theme(s)  ·  ${s.unsupportedFileCount} unsupported file(s) (${dsReport.coverage.unsupportedFiles.map((u) => u.extension).join(", ") || "none"})`
      );
    }
    lines.push(
      `${ansi.dim("Hardcoded:")}     ${s.hardcodedLiteralCount} literal(s) → ${s.derivedTokenProposalCount} derived token proposal(s)  ·  ${s.invariantViolationCount} prop-literal violation(s)  ·  ${s.composabilityIssueCount} composability issue(s)`
    );
    lines.push(
      `${ansi.dim("Alignment/DRY:")} ${s.structuralJsxCloneCount} JSX clone pattern(s)  ·  ${s.bypassedAtomCount} bypassed atom(s)  ·  ${s.parallelTwinGroupCount} parallel twin group(s)  ·  ${s.callSiteOverrideCount} call-site override(s)`
    );
    lines.push(
      `${ansi.dim("UI Contracts:")}  ${s.componentsProfiled} profiled  ·  ${ansi.dim("Arbitrary Tailwind:")} ${s.arbitraryTailwindCount}  ·  ${ansi.dim("Canvas slots:")} ${s.canvasCssSlotCount} css / ${s.canvasTsConstSlotCount} tsConst / ${s.canvasLiteralSlotCount} lit`
    );
    if (dsReport.atomicConsolidation.length > 0) {
      const atoms = dsReport.atomicConsolidation
        .map(
          (a) =>
            `<${a.atomName}> (${a.instanceCount} raw${a.adoptionRate !== null ? `, ${a.adoptionRate}% adopted` : ""})`
        )
        .join(", ");
      lines.push(`${ansi.dim("Atomic Targets:")} ${atoms}`);
    }
    return lines;
  },
  mcpTools: [
    {
      name: "chomp_audit_design_system",
      description:
        "QUERY BEFORE WRITE — DESIGN SYSTEM & FRONTEND AGENT HARNESS: Call this tool BEFORE authoring or refactoring frontend CSS, Tailwind, or React/TSX components. Deterministically extracts and returns: (1) the repository's CSS custom property token catalog across primitive, semantic, and component tiers (:root, [data-theme], @theme), (2) atomic component consolidation targets (<Switch>, <Drawer>, <Badge>, <Banner>, <Button>, <KeyValueList>, <Tooltip>), (3) undefined var(--*) leaks, duplicate/forked token declarations, unused tokens, and computed WCAG 2.1 contrast ratios across Dark and Light themes, and (4) per-component styling convention mix, arbitrary Tailwind bracket values, primitive scale skips, and canvas styling slot provenance. Refreshes EXTRACTED L1_DESIGN_SYSTEM display overlays in .chomp/graph.db; the diff baseline (.chomp/plugins/design-system/baseline.json) is created if absent and clean, and replaced only with set_baseline.",
      inputSchema: {
        packageName: z
          .string()
          .optional()
          .describe("Optional filter by frontend package name (e.g., 'web', '@acme/web')"),
        package_name: z.string().optional().describe("Alias for packageName (snake_case)"),
        search_term: z
          .string()
          .optional()
          .describe(
            "Optional case-insensitive filter on component name, file path, or atomic primitive candidate (e.g., 'Button', 'Dialog', 'Badge')"
          ),
        searchTerm: z.string().optional().describe("Alias for search_term (camelCase)"),
        limit: z
          .number()
          .optional()
          .describe("Maximum entries per diagnostic/component list (default: 25)"),
        persist_overlays: z
          .boolean()
          .optional()
          .describe(
            "When true (default), persists EXTRACTED L1_DESIGN_SYSTEM overlays into .chomp/graph.db with runId prune-on-recommit"
          ),
        persistOverlays: z.boolean().optional().describe("Alias for persist_overlays (camelCase)"),
        set_baseline: z
          .boolean()
          .optional()
          .describe(
            "When true, (re)pins the current working tree as the diff baseline snapshot (.chomp/plugins/design-system/baseline.json)."
          ),
        setBaseline: z.boolean().optional().describe("Alias for set_baseline (camelCase)"),
        create_view: z
          .boolean()
          .optional()
          .describe(
            "When true, updates .chomp/current_view.json with L1_DESIGN_SYSTEM Spotlight highlights. Leave false (default) during coding tasks; pass true only when answering user questions or visual walkthrough requests."
          ),
        createView: z.boolean().optional().describe("Alias for create_view (camelCase)"),
        verbose: z
          .boolean()
          .optional()
          .describe(
            "When true, returns the full raw tokenRegistry, routeComposition, atomicHierarchy, and per-component AST profiles instead of the compact orientation summary (default: false)."
          ),
      },
      handler: async (args, ctx) => {
        const persistOverlays =
          args.persist_overlays ?? args.persistOverlays ?? existsSync(ctx.dbPath);
        const defaultLimit =
          typeof ctx.settings.maxDiagnosticsPerList === "number"
            ? ctx.settings.maxDiagnosticsPerList
            : 25;
        const liveGraph = resolveLiveGraphIfDirty(ctx.repoPath, ctx.dbPath);
        const report = await auditDesignSystem({
          repoPath: ctx.repoPath,
          repoId: ctx.repoId,
          repoName: ctx.repoName,
          dbPath: ctx.dbPath,
          ...(liveGraph ? { graph: liveGraph } : {}),
          packageName: args.packageName ?? args.package_name,
          searchTerm: args.search_term ?? args.searchTerm,
          limit: args.limit ?? defaultLimit,
          persistOverlays,
          setBaseline: args.set_baseline ?? args.setBaseline,
          autoPinCleanBaseline: ctx.settings.autoPinCleanBaseline !== false,
        });
        if (persistOverlays) {
          ctx.invalidateCache();
        }

        if ((args.create_view ?? args.createView) && report.recommendedHighlightNodeIds.length > 0) {
          const pkgFilter =
            args.packageName ??
            args.package_name ??
            report.system.packages
              .filter((p) => p.frontend)
              .map(
                (p) =>
                  p.name?.replace(/^@[^/]+\//, "") ??
                  (p.dir === "." ? ctx.repoName : basename(p.dir))
              )[0] ??
            ctx.repoName;

          ctx.setActiveView({
            title: "Frontend token & contrast audit",
            description: `${report.summary.totalDefinedTokens} tokens | ${report.summary.componentsProfiled} components | ${report.summary.undefinedTokenCount} undefined var() | ${report.summary.contrastFailureCount} contrast failures`,
            highlightNodeIds: report.recommendedHighlightNodeIds,
            viewLevel: "package",
            packageName: pkgFilter,
            pills: [
              `${report.summary.totalDefinedTokens} tokens`,
              `${report.summary.contrastPairsAudited - report.summary.contrastFailureCount}/${report.summary.contrastCandidateCount ?? report.summary.contrastPairsAudited} contrast pass (${report.summary.contrastPairsAudited}/${report.summary.contrastCandidateCount ?? report.summary.contrastPairsAudited} audited)`,
              `${report.summary.arbitraryTailwindCount} arbitrary Tw`,
            ],
            metrics: {
              tokens: report.summary.totalDefinedTokens,
              undefinedVars: report.summary.undefinedTokenCount,
              arbitraryTw: report.summary.arbitraryTailwindCount,
              contrastFails: report.summary.contrastFailureCount,
            },
          });
        }

        return formatCompactDesignSystemAudit(report, {
          verbose: Boolean(args.verbose),
          hasSearchTerm: Boolean(args.search_term ?? args.searchTerm),
        });
      },
    },
    {
      name: "chomp_diff_design_system",
      description:
        "VERIFY AFTER WRITE — CLOSED-LOOP FRONTEND DESIGN DIFF GATE: Call this tool AFTER modifying CSS or React/TSX components to compare your dirty working tree against the pinned baseline snapshot (default .chomp/plugins/design-system/baseline.json; created by chomp_audit_design_system, never moved by a re-audit). Flags newly introduced undefined var(--*) tokens, arbitrary Tailwind values, primitive skips, hardcoded color/length literals, prop-literal violations, raw elements bypassing shared atoms, composability issues, and WCAG 2.1 contrast regressions.",
      inputSchema: {
        package_name: z
          .string()
          .optional()
          .describe("Optional frontend package to focus the Spotlight view on."),
        packageName: z.string().optional().describe("Alias for package_name (camelCase)"),
        create_view: z
          .boolean()
          .optional()
          .describe(
            "When true, updates .chomp/current_view.json to highlight components with design system changes. Leave false (default) during coding tasks."
          ),
        createView: z.boolean().optional().describe("Alias for create_view (camelCase)"),
      },
      handler: async (args, ctx) => {
        const liveGraph = resolveLiveGraphIfDirty(ctx.repoPath, ctx.dbPath);
        const diffResult = await diffDesignSystem({
          repoPath: ctx.repoPath,
          repoId: ctx.repoId,
          repoName: ctx.repoName,
          dbPath: ctx.dbPath,
          ...(liveGraph ? { graph: liveGraph } : {}),
        });

        if ((args.create_view ?? args.createView) && diffResult.componentDeltas.length > 0) {
          const diffPkg =
            args.packageName ??
            args.package_name ??
            diffResult.frontendPackages[0] ??
            ctx.repoName;
          ctx.setActiveView({
            title: `Working tree diff (${diffResult.gateStatus})`,
            description: `New undefined vars: ${diffResult.summary.newUndefinedTokenCount} | New arbitrary Tw: ${diffResult.summary.newArbitraryTailwindCount} | Contrast fails: ${diffResult.summary.newContrastFailureCount}`,
            highlightNodeIds: diffResult.componentDeltas.flatMap((d) =>
              d.entityId ? [d.entityId] : []
            ),
            viewLevel: "package",
            packageName: diffPkg,
          });
        }

        return diffResult;
      },
    },
  ],
});

export default designSystemPluginModule;
