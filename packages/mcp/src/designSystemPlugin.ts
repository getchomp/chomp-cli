/**
 * packages/mcp/src/designSystemPlugin.ts
 *
 * Design System & Frontend Agent Plugin (`L1_DESIGN_SYSTEM` / `source: 'design-system'`)
 * Enforces [PAT-DB-03], [PAT-DB-05], [PAT-VIS-13], [PAT-VIS-21], [PAT-MCP-08], [PAT-MCP-09].
 *
 * Repo-agnostic, deterministic static analysis plugin for **frontend packages only** (detected
 * from `package.json` dependencies, or listed in `chomp.config.json` → `designSystem.scope`).
 *
 * Nothing here assumes a particular repo's naming. The system is either *derived from the code*
 * (`extract` mode) or *declared in `chomp.config.json`* (`adhere` mode) — see
 * `designSystem/config.ts`. Capabilities:
 *   1. Parses `.css` stylesheets (`:root`, theme selectors, `@theme`, `@property`, CSS nesting) to
 *      inventory tokens and derives their tiers from the token reference graph; detects undefined
 *      `var(--*)` leaks, duplicate/forked declarations, unused tokens, and WCAG 2.1 contrast across
 *      dark/light themes (hex, rgb, hsl, oklch…) — reporting un-evaluable pairs explicitly.
 *   2. Scans React/TSX/TS components for styling convention mix, arbitrary Tailwind, raw palette
 *      use, hardcoded color/length literals (CSS, TS, JSX props, inline styles) and **clusters them
 *      into candidate tokens**; checks prop-literal invariants and atom composability.
 *   3. Derives the atomic hierarchy, parallel-twin components (with a proposed merged prop API),
 *      structural/compositional JSX clones, and shared-atom adoption.
 *   4. Provides the Closed-Loop Frontend Agent Gate (`auditDesignSystem` and `diffDesignSystem`)
 *      against a pinned baseline snapshot ("Query Before Write, Diff After Write").
 */


import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, posix as posixPath, resolve } from "node:path";
import { analyzeTarget, type RepresentationGraph, type StructuralNode } from "@getchomp/core";
import {
  type EntityOverlayInput,
  type OverlayEvidenceItem,
  type OverlayInputDependency,
} from "@getchomp/db";
import { packageMatchesFilter } from "./intelligence.js";
import {
  createRepoWaiverMatcher,
  type RepoWaiverMatcher,
  type WaivedFinding,
} from "./waivers.js";
import {
  loadPluginSettings,
  registerChompPlugin,
  resolveRepoName,
  runChompPlugin,
  type ChompPlugin,
  type ChompPluginContext,
} from "./pluginRunner.js";
import {
  TAILWIND_DEFAULT_PALETTES,
  isTailwindUtilityToken,
  scanTsxOrTsFile,
  type ElementStyleSnapshot,
  type ScanOptions,
  type ScannedComponentBucket,
  type ScannedFileAstResult,
  type TailwindTypographyUsageGroup,
} from "./designSystem/astScanner.js";
import {
  checkWorkingTreeClean,
  countFindings,
  diffFindings,
  findingKey,
  readBaselineSnapshot,
  resolveBaselinePath,
  totalsByCategory,
  writeBaselineSnapshot,
  type DesignSystemBaselineSnapshot,
  type FindingRecord,
  type WorkingTreeCheck,
} from "./designSystem/baseline.js";
import {
  compositeOver,
  computeRelativeLuminance,
  computeWcagContrastRatio,
  parseCssColorString,
  rgbaToHex,
  toOklab,
  oklabDistance,
  type RgbaColor,
} from "./designSystem/color.js";
import {
  compileRegexes,
  detectFrontendPackagesInRepo,
  detectFrontendScope,
  globToRegExp,
  resolveDesignSystemConfig,
  type AtomDefinition,
  type DesignSystemConfig,
  type RepoFrontendDetectionResult,
  type ResolvedDesignSystemConfig,
} from "./designSystem/config.js";
import {
  CANVAS_TOKEN_PROBES,
  evaluateContrast,
  evaluateThemeContrastPairs,
  normalizeBareHsl,
  parseColorWithAlphaSyntax,
  resolveThemeTokenColor,
  substituteVars,
  type ContrastEvaluation,
  type ContrastEvaluationOptions,
  type TailwindClassPairCandidate,
} from "./designSystem/contrast.js";
import {
  classifyTokenTier,
  parseCssStylesheet,
  type ParseCssOptions,
  type ParsedCssRule,
  type ParsedCssStylesheet,
} from "./designSystem/cssParser.js";
import { readMergeDecisions } from "./designSystem/merges.js";
import {
  deriveComponentNameFromPath,
  detectStylesheetSyntax,
  extractEmbeddedStyleBlocks,
  isPreprocessedUiComponentFile,
  isSupportedStylesheetFile,
  preprocessUiComponentToTsx,
} from "./designSystem/preprocessors.js";
import { attachDesignSystemPresentations } from "./designSystem/presentation.js";
import {
  buildTokenLookupMaps,
  computeStyleVectorDeltas,
  resolveComponentStyleVector,
} from "./designSystem/styleVectors.js";
import {
  analyzeTokenLineageAndSymmetry,
  computeLiveReferencedTokens,
  deriveTokenTiers,
  isScaleStepTokenName,
} from "./designSystem/tokens.js";
import {
  UNSUPPORTED_UI_EXTENSIONS,
  classifyAtomicTier,
  cleanNodeDisplayLabel,
  computeSubtreeHealth,
  getPrimaryNodeEvidence,
  inferSuggestedComponentName,
  matchUiRoleConvention,
  matchesDynamicPrefix,
  resolveAtomCatalog,
  type AnalyzeDesignSystemOptions,
  type DirectHealthNode,
} from "./designSystem/topology.js";
import { analyzeTypographyAndContextualOverrides } from "./designSystem/typography.js";
import {
  analyzeUiShapesAndSiblingOverlaps,
  isAuthorizedAtomOwner,
  resolveCanonicalAtomsByTarget,
} from "./designSystem/uiShapes.js";
import {
  clusterLiteralValues,
  extractColorLiterals,
  extractLengthLiterals,
  parseCssLengthToPx,
  type DerivedTokenProposal,
  type LiteralValueOccurrence,
  type ResolvedTokenValue,
} from "./designSystem/valueClusters.js";
import type {
  AgentExtendabilityMeasures,
  AgentExtendabilitySection,
  AlignmentAuditSection,
  ArbitraryTailwindOccurrence,
  AtomicConsolidationCandidate,
  AtomicHierarchySummary,
  AtomicTier,
  BypassedAtomFinding,
  CallSiteOverrideFinding,
  CanvasLiteralOccurrence,
  ComponentDesignProfile,
  ComponentHealthSummary,
  ComponentPropSignature,
  ComposabilityIssue,
  CompositeTypeTuple,
  ContextualStyleOverrideFinding,
  ContrastAuditItem,
  ContrastUnresolvedItem,
  CoverageSection,
  CssTokenDeclaration,
  DesignSystemAnalysisReport,
  DesignSystemSourceInfo,
  DryAuditSection,
  DuplicateTokenDiagnostic,
  InboundCallSiteRecord,
  InlineStyleLiteralOccurrence,
  InvariantViolation,
  JsxCallSiteRecord,
  JsxSkeletonOccurrence,
  MagicSpacingOccurrence,
  NestedInteractiveFinding,
  ParallelTwinGroup,
  PrimitiveScaleSkipOccurrence,
  PropApiDriftGroup,
  RawDomPrimitiveOccurrence,
  RouteCompositionItem,
  RouteCompositionTreeNode,
  SiblingAtomOverlapFinding,
  SimilarComponentMatch,
  StructuralJsxCloneGroup,
  StylePropertyVector,
  StylingConvention,
  ThemeContext,
  ThemeSymmetryFinding,
  TokenCategory,
  TokenReferenceOccurrence,
  TokenRegistryEntry,
  TokenRegistryUsage,
  TokenSimilarMatch,
  TokenThemeResolvedValue,
  TokenTier,
  TypographyRoleCluster,
  TypographySubCategory,
  UnbackedSemanticTokenDiagnostic,
  UndefinedCssClassDiagnostic,
  UndefinedTokenDiagnostic,
  UnextractedUiShapeFinding,
} from "./designSystem/types.js";

export * from "./designSystem/types.js";
export {
  detectFrontendPackagesInRepo,
  type RepoFrontendDetectionResult,
} from "./designSystem/config.js";
export {
  classifyTokenTier,
  parseCssStylesheet,
  type ParseCssOptions,
  type ParsedCssRule,
  type ParsedCssStylesheet,
} from "./designSystem/cssParser.js";
export {
  computeRelativeLuminance,
  computeWcagContrastRatio,
  evaluateContrast,
  evaluateThemeContrastPairs,
  parseCssColorString,
  type ContrastEvaluation,
  type ContrastEvaluationOptions,
  type RgbaColor,
  type TailwindClassPairCandidate,
} from "./designSystem/contrast.js";
export {
  scanTsxOrTsFile,
  type ScanOptions,
  type ScannedFileAstResult,
} from "./designSystem/astScanner.js";
export {
  classifyAtomicTier,
  computeSubtreeHealth,
  matchUiRoleConvention,
  resolveAtomCatalog,
  type AnalyzeDesignSystemOptions,
} from "./designSystem/topology.js";
export {
  buildTokenLookupMaps,
  computeStyleVectorDeltas,
  resolveComponentStyleVector,
} from "./designSystem/styleVectors.js";
export { analyzeTypographyAndContextualOverrides } from "./designSystem/typography.js";
export {
  analyzeUiShapesAndSiblingOverlaps,
  isAuthorizedAtomOwner,
  resolveCanonicalAtomsByTarget,
} from "./designSystem/uiShapes.js";
export {
  analyzeTokenLineageAndSymmetry,
  computeLiveReferencedTokens,
  deriveTokenTiers,
  isScaleStepTokenName,
} from "./designSystem/tokens.js";

function isBareColorOrScaleValue(value: string): boolean {
  return parseCssColorString(value) !== null;
}

export function analyzeRepositoryDesignSystem(
  ctx: ChompPluginContext,
  analyzeOptions: AnalyzeDesignSystemOptions = {}
): {
  report: DesignSystemAnalysisReport;
  overlays: EntityOverlayInput[];
} {
  const resolved =
    analyzeOptions.resolvedConfig ??
    resolveDesignSystemConfig(ctx.repoPath, analyzeOptions.configOverrides);
  const config = resolved.config;
  const themeRes = {
    dark: compileRegexes(config.themes.dark),
    light: compileRegexes(config.themes.light),
  };

  // 0. Frontend scope: only frontend packages are audited (detected from package.json or configured)
  // Exclude planned packages (`package.json#chomp.planned: true`) from design-system scans.
  const plannedPkgDirs = new Set<string>();
  const plannedPkgLabelByDir = new Map<string, string>();
  const isGraphPlanBranch =
    !ctx.graph.branchName ||
    /^(?:refs\/heads\/)?(?:remotes\/[^/]+\/)?(?:chomp\/)?plan\/.+/i.test(
      ctx.graph.branchName.trim(),
    );
  if (isGraphPlanBranch) {
    for (const n of ctx.graph.nodes) {
      if (n.entityType === "DEPLOYMENT_UNIT" && n.metadata?.planned === true) {
        const ev = getPrimaryNodeEvidence(n);
        if (ev.filePath) {
          const normFp = ev.filePath.replace(/\\/g, "/").replace(/\/+$/, "");
          const dir =
            normFp === "package.json" || normFp === "."
              ? "."
              : normFp.endsWith("/package.json")
                ? dirname(normFp)
                : normFp;
          plannedPkgDirs.add(dir);
          const pkgLabel = n.name.replace(/^Deployment Unit:\s*/i, "").trim() || dir;
          plannedPkgLabelByDir.set(dir, pkgLabel);
        }
      }
    }
  }
  const isInsidePlannedPkgDir = (f: string): boolean => {
    for (const dir of plannedPkgDirs) {
      if (dir === "." || f === dir || f.startsWith(`${dir}/`)) return true;
    }
    return false;
  };
  const excludeFileRes = compileRegexes(config.scope.excludeFiles);
  const scope = detectFrontendScope(ctx.files, ctx.readFile, config);
  const prePlannedScopeFiles = ctx.files.filter(
    (f) => scope.includeFile(f) && !excludeFileRes.some((re) => re.test(f)),
  );
  const skippedPlannedFrontendPackages: string[] = [];
  if (plannedPkgDirs.size > 0) {
    const skippedSet = new Set<string>();
    for (const pkg of scope.packages) {
      if (!pkg.frontend) continue;
      const pkgDir = pkg.dir.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
      for (const plannedDir of plannedPkgDirs) {
        if (
          plannedDir === "." ||
          pkgDir === plannedDir ||
          pkgDir.startsWith(`${plannedDir}/`)
        ) {
          skippedSet.add(
            pkg.name ?? plannedPkgLabelByDir.get(plannedDir) ?? pkgDir,
          );
        }
      }
    }
    if (skippedSet.size === 0 && prePlannedScopeFiles.some((f) => isInsidePlannedPkgDir(f))) {
      for (const [dir, label] of plannedPkgLabelByDir.entries()) {
        if (
          prePlannedScopeFiles.some(
            (f) => dir === "." || f === dir || f.startsWith(`${dir}/`),
          )
        ) {
          skippedSet.add(label);
        }
      }
    }
    skippedPlannedFrontendPackages.push(
      ...[...skippedSet].sort((a, b) => a.localeCompare(b)),
    );
  }
  const skippedPlannedWarning =
    skippedPlannedFrontendPackages.length > 0
      ? `Skipped ${skippedPlannedFrontendPackages.length} planned frontend package(s) (${skippedPlannedFrontendPackages.map((p) => `\`${p}\``).join(", ")}) because \`package.json#chomp.planned\` is true — switch to an implementation branch (\`feat/<slug>\`) or run \`chomp_plan_architecture({ action: "graduate" })\` before setting a design-system baseline.`
      : undefined;
  const inScopeFiles = prePlannedScopeFiles.filter((f) => !isInsidePlannedPkgDir(f));
  const cssFiles = inScopeFiles.filter((f) => isSupportedStylesheetFile(f));
  const uiComponentFiles = inScopeFiles.filter((f) => isPreprocessedUiComponentFile(f));
  const codeFiles = inScopeFiles.filter(
    (f) =>
      (f.endsWith(".tsx") ||
        f.endsWith(".ts") ||
        f.endsWith(".jsx") ||
        f.endsWith(".js")) &&
      !f.endsWith(".d.ts")
  );
  const unsupportedByExt = new Map<string, string[]>();
  for (const f of inScopeFiles) {
    const ext = UNSUPPORTED_UI_EXTENSIONS.find((e) => f.endsWith(e));
    if (!ext) continue;
    let list = unsupportedByExt.get(ext);
    if (!list) {
      list = [];
      unsupportedByExt.set(ext, list);
    }
    list.push(f);
  }

  const atomDefinitions = resolveAtomCatalog(config);

  // 1. Parse all `.css` / `.scss` / `.less` files plus embedded `<style>` blocks in `.vue` / `.svelte` / `.astro` / `.mdx`
  const parsedCssList: ParsedCssStylesheet[] = [];
  const cssInputDeps: OverlayInputDependency[] = [];
  const seenCssDepPaths = new Set<string>();
  const addCssDep = (filePath: string) => {
    if (seenCssDepPaths.has(filePath)) return;
    const dep = ctx.hashFile(filePath);
    if (dep) {
      seenCssDepPaths.add(filePath);
      cssInputDeps.push(dep);
    }
  };

  for (const cssFile of cssFiles) {
    const content = ctx.readFile(cssFile);
    if (content === null) continue;
    parsedCssList.push(
      parseCssStylesheet(cssFile, content, {
        themes: themeRes,
        tiers: config.tokens.tiers,
        syntax: detectStylesheetSyntax(cssFile),
      })
    );
    addCssDep(cssFile);
  }

  const uiRawContents = new Map<string, string>();
  for (const uiFile of uiComponentFiles) {
    const content = ctx.readFile(uiFile);
    if (content === null) continue;
    uiRawContents.set(uiFile, content);
    const styleBlocks = extractEmbeddedStyleBlocks(uiFile, content);
    for (const block of styleBlocks) {
      parsedCssList.push(
        parseCssStylesheet(uiFile, block.paddedCssText, {
          themes: themeRes,
          tiers: config.tokens.tiers,
          syntax: block.syntax,
          defaultScoped: block.defaultScoped,
        })
      );
    }
    if (styleBlocks.length > 0) {
      addCssDep(uiFile);
    }
  }

  // Class names & Tailwind v4 `@theme` surface metadata derived from the repo's stylesheets
  const knownCssClasses = new Set<string>();
  const definedCssClasses = new Set<string>();
  const knownThemeColorSlugs = new Set<string>();
  const bridgeTextSizeCandidates = new Set<string>();
  const knownThemeSpacingSteps = new Set<string>();

  for (const sheet of parsedCssList) {
    for (const cls of sheet.definedClasses) {
      knownCssClasses.add(cls);
      definedCssClasses.add(cls);
    }
    for (const rule of sheet.styleRules) {
      for (const cls of rule.classesInSelector) {
        knownCssClasses.add(cls);
        definedCssClasses.add(cls);
      }
    }
    for (const decl of sheet.tokenDeclarations) {
      if (decl.scope === "scoped") continue;
      if (decl.name.startsWith("--text-color-")) {
        knownThemeColorSlugs.add(decl.name.slice("--text-color-".length));
      } else if (decl.name.startsWith("--background-color-")) {
        knownThemeColorSlugs.add(decl.name.slice("--background-color-".length));
      } else if (decl.name.startsWith("--color-")) {
        knownThemeColorSlugs.add(decl.name.slice("--color-".length));
      } else if (decl.themeContext === "theme-bridge" && decl.name.startsWith("--text-")) {
        bridgeTextSizeCandidates.add(decl.name.slice("--text-".length));
      } else if (decl.name.startsWith("--spacing-")) {
        knownThemeSpacingSteps.add(decl.name.slice("--spacing-".length));
      } else if (
        decl.name.startsWith("--") &&
        (isBareColorOrScaleValue(decl.value) || decl.referencedVars.length > 0) &&
        !/font|text-size|leading|tracking|radius|space|spacing|geom|width|height|shadow|z-/.test(decl.name)
      ) {
        knownThemeColorSlugs.add(decl.name.slice(2));
      }
    }
  }
  const nonColorThemeTextSlugs = new Set<string>(
    [...bridgeTextSizeCandidates].filter((slug) => !knownThemeColorSlugs.has(slug))
  );

  // 3. Scan all in-scope TS/TSX and preprocessed `.vue`/`.svelte`/`.astro`/`.mdx` files via AST
  const scanOpts: ScanOptions = {
    knownCssClasses,
    cssClassPrefixes: config.styling.cssClassPrefixes,
    atomDefinitions,
    colorPropPattern: config.invariants.colorPropPattern,
    canvasSlotRecorderFactories: config.styling.canvas.slotRecorderFactories,
    canvasCssValueHelpers: config.styling.canvas.cssValueHelpers,
    canvasTokenReaderHelpers: config.styling.canvas.tokenReaderHelpers,
    knownThemeColorSlugs,
    nonColorThemeTextSlugs,
    knownThemeSpacingSteps,
  };
  const scannedFiles = new Map<string, ScannedFileAstResult>();
  for (const file of codeFiles) {
    const content = ctx.readFile(file);
    if (content === null) continue;
    scannedFiles.set(file, scanTsxOrTsFile(file, content, scanOpts));
  }
  for (const [uiFile, rawContent] of uiRawContents.entries()) {
    const tsxSource = preprocessUiComponentToTsx(uiFile, rawContent);
    scannedFiles.set(uiFile, scanTsxOrTsFile(uiFile, tsxSource, scanOpts));
  }

  // 4. Aggregate all defined tokens (`.css` + JS/TS CSS custom property variables)
  const allTokenDecls: CssTokenDeclaration[] = [];
  for (const sheet of parsedCssList) {
    allTokenDecls.push(...sheet.tokenDeclarations);
  }
  for (const scanned of scannedFiles.values()) {
    for (const fv of scanned.definedFontVars) {
      allTokenDecls.push({
        name: fv.name,
        value: fv.fontFamily ?? "runtime-font",
        tier: fv.scope === "scoped" ? "component" : "primitive",
        themeContext: "root",
        selector: "js-variable",
        filePath: scanned.filePath,
        lineNumber: fv.lineNumber,
        referencedVars: [],
        scope: fv.scope ?? "global",
      });
    }
  }

  // 4a. Derive token tiers from the reference graph (explicit config regexes always win)
  const derivedTiers = deriveTokenTiers(allTokenDecls, config.tokens.tiers);
  const tierSources: DesignSystemSourceInfo["tierSources"] = {
    config: 0,
    derived: 0,
    scoped: 0,
    "theme-bridge": 0,
  };
  for (const [, t] of derivedTiers) tierSources[t.source]++;
  for (const d of allTokenDecls) {
    const t = derivedTiers.get(d.name);
    if (t) d.tier = t.tier;
  }

  const tokenLineage = analyzeTokenLineageAndSymmetry(allTokenDecls, derivedTiers);
  const tokenMaps = buildTokenLookupMaps(allTokenDecls);

  const definedTokenNames = new Set<string>(allTokenDecls.map((d) => d.name));
  const primitiveTokens = new Set<string>();
  const semanticTokens = new Set<string>();
  const componentTokens = new Set<string>();
  const themeBridgeTokens = new Set<string>();

  for (const decl of allTokenDecls) {
    if (decl.themeContext === "theme-bridge") {
      themeBridgeTokens.add(decl.name);
    } else if (decl.tier === "primitive") {
      primitiveTokens.add(decl.name);
    } else if (decl.tier === "component") {
      componentTokens.add(decl.name);
    } else {
      semanticTokens.add(decl.name);
    }
  }

  // 4b. Adhere mode: which tokens are declared inside / outside the declared system sources
  const tokenSourceRes = config.tokens.sources.map((g) => globToRegExp(g));
  const isSystemSourceFile = (f: string) => tokenSourceRes.some((re) => re.test(f));
  const tokensOutsideSystem: CoverageSection["tokensOutsideSystem"] = [];
  if (resolved.mode === "adhere" && tokenSourceRes.length > 0) {
    const systemNames = new Set(
      allTokenDecls.filter((d) => isSystemSourceFile(d.filePath)).map((d) => d.name)
    );
    const seenOutside = new Set<string>();
    for (const d of allTokenDecls) {
      if (systemNames.has(d.name) || d.scope === "scoped" || d.selector === "js-variable") continue;
      if (seenOutside.has(d.name)) continue;
      seenOutside.add(d.name);
      tokensOutsideSystem.push({ name: d.name, filePath: d.filePath, lineNumber: d.lineNumber });
    }
  }

  // 4c. Raw palettes, derived from the repo's own token layers: palette P is a "raw primitive" palette
  // when a semantic/component token aliases one of its steps (`--accent: var(--yellow-9)`), i.e. the
  // system routes P through a semantic layer. Config can add / remove palettes.
  const aliasedByHigherTier = new Map<string, string[]>();
  for (const d of allTokenDecls) {
    if (d.scope === "scoped" || d.tier === "primitive") continue;
    if (isScaleStepTokenName(d.name)) continue; // pass-through bridge (`--color-yellow-9: var(--yellow-9)`)
    for (const ref of d.referencedVars) {
      let list = aliasedByHigherTier.get(ref);
      if (!list) {
        list = [];
        aliasedByHigherTier.set(ref, list);
      }
      if (!list.includes(d.name)) list.push(d.name);
    }
  }
  const rawPalettes = new Set<string>();
  const primitiveColorTokenNames = new Set<string>();
  for (const d of allTokenDecls) {
    if (d.scope === "scoped" || d.tier !== "primitive") continue;
    const isExplicitScale = isScaleStepTokenName(d.name);
    if (!aliasedByHigherTier.has(d.name) && !isExplicitScale) continue;
    if (isBareColorOrScaleValue(d.value) || isExplicitScale) {
      const m = d.name.match(/^--(?:color-)?([a-z][a-z-]*?)-(\d{1,4})$/i);
      const isColorScale = isBareColorOrScaleValue(d.value);
      if (isColorScale || aliasedByHigherTier.has(d.name)) {
        primitiveColorTokenNames.add(d.name);
      }
      if (m && isColorScale) rawPalettes.add(m[1].toLowerCase());
    }
  }
  for (const p of config.styling.tailwind.rawPalettes) rawPalettes.add(p.toLowerCase());
  if (config.styling.tailwind.defaultPalette === "flag") {
    for (const p of TAILWIND_DEFAULT_PALETTES) rawPalettes.add(p);
  }
  for (const p of config.styling.tailwind.allowedPalettes) rawPalettes.delete(p.toLowerCase());

  const semanticSuggestionFor = (primitiveName: string | undefined): string | undefined => {
    if (!primitiveName) return undefined;
    const aliases = aliasedByHigherTier.get(primitiveName);
    return aliases && aliases.length > 0
      ? `${aliases.slice(0, 3).join(" / ")} (aliases ${primitiveName})`
      : undefined;
  };

  // 5. Aggregate all token references across CSS and TS/TSX (+ Tailwind v4 `@theme` utilities)
  const themeBridgeColorSlugs = new Map<string, string[]>();
  const themeBridgeTextColorSlugs = new Map<string, string[]>();
  const themeBridgeTextSizeSlugs = new Map<string, string[]>();
  const themeBridgeFontSlugs = new Map<string, string[]>();
  const themeBridgeRadiusSlugs = new Map<string, string[]>();
  const themeBridgeSpacingSlugs = new Map<string, string[]>();
  const themeBridgeShadowSlugs = new Map<string, string[]>();
  const addBridgeSlug = (map: Map<string, string[]>, slug: string, decl: CssTokenDeclaration) => {
    const tokens = [decl.name, ...decl.referencedVars.filter((r) => definedTokenNames.has(r))];
    const prev = map.get(slug) ?? [];
    for (const t of tokens) {
      if (!prev.includes(t)) prev.push(t);
    }
    map.set(slug, prev);
  };
  for (const decl of allTokenDecls) {
    if (decl.themeContext !== "theme-bridge") continue;
    if (decl.name.startsWith("--text-color-")) {
      addBridgeSlug(themeBridgeTextColorSlugs, decl.name.slice("--text-color-".length), decl);
    } else if (decl.name.startsWith("--text-")) {
      addBridgeSlug(themeBridgeTextSizeSlugs, decl.name.slice("--text-".length), decl);
    } else if (decl.name.startsWith("--color-")) {
      addBridgeSlug(themeBridgeColorSlugs, decl.name.slice("--color-".length), decl);
    } else if (decl.name.startsWith("--font-")) {
      addBridgeSlug(themeBridgeFontSlugs, decl.name.slice("--font-".length), decl);
    } else if (decl.name.startsWith("--radius-")) {
      addBridgeSlug(themeBridgeRadiusSlugs, decl.name.slice("--radius-".length), decl);
    } else if (decl.name.startsWith("--spacing-")) {
      addBridgeSlug(themeBridgeSpacingSlugs, decl.name.slice("--spacing-".length), decl);
    } else if (decl.name.startsWith("--shadow-")) {
      addBridgeSlug(themeBridgeShadowSlugs, decl.name.slice("--shadow-".length), decl);
    }
  }

  const resolveTailwindUtilityTokens = (rawClass: string): string[] => {
    const base = (rawClass.split(":").pop() ?? rawClass).split("/")[0];
    if (!base) return [];
    if (base.startsWith("text-")) {
      const slug = base.slice("text-".length);
      const tcHit = themeBridgeTextColorSlugs.get(slug);
      if (tcHit) return tcHit;
      const tsHit = themeBridgeTextSizeSlugs.get(slug);
      if (tsHit) return tsHit;
    }
    const colorMatch = base.match(
      /^(?:bg|text|border|border-[trblxy]|ring|outline|fill|stroke|from|via|to|divide|placeholder|caret|accent|decoration)-([a-z0-9-]+)$/
    );
    if (colorMatch) {
      const hit = themeBridgeColorSlugs.get(colorMatch[1]);
      if (hit) return hit;
    }
    if (base.startsWith("font-")) {
      const hit = themeBridgeFontSlugs.get(base.slice("font-".length));
      if (hit) return hit;
    }
    const radiusMatch = base.match(/^rounded(?:-[trblxy]|-[tb][lr])?-([a-z0-9-]+)$/);
    if (radiusMatch) {
      const hit = themeBridgeRadiusSlugs.get(radiusMatch[1]);
      if (hit) return hit;
    }
    const spaceMatch = base.match(
      /^(?:(?:min|max)-)?(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|space-x|space-y|w|h|size|inset|top|right|bottom|left)-([a-z0-9-]+)$/
    );
    if (spaceMatch) {
      const hit = themeBridgeSpacingSlugs.get(spaceMatch[1]);
      if (hit) return hit;
    }
    if (base.startsWith("shadow-")) {
      const hit = themeBridgeShadowSlugs.get(base.slice("shadow-".length));
      if (hit) return hit;
    }
    return [];
  };

  const bridgedTokensByBucket = new Map<string, Set<string>>();
  const allTokenRefs: TokenReferenceOccurrence[] = [];
  for (const sheet of parsedCssList) {
    allTokenRefs.push(...sheet.varReferences);
  }
  for (const scanned of scannedFiles.values()) {
    allTokenRefs.push(...scanned.tokenReferences);
    for (const bucket of scanned.functionsAndClasses.values()) {
      const bucketKey = `${scanned.filePath}::${bucket.name}`;
      let bSet = bridgedTokensByBucket.get(bucketKey);
      for (const tw of bucket.tailwindClassesUsed) {
        const matchedTokens = resolveTailwindUtilityTokens(tw.className);
        if (matchedTokens.length === 0) continue;
        if (!bSet) {
          bSet = new Set();
          bridgedTokensByBucket.set(bucketKey, bSet);
        }
        for (const tokName of matchedTokens) {
          bSet.add(tokName);
          allTokenRefs.push({
            name: tokName,
            filePath: scanned.filePath,
            lineNumber: tw.lineNumber,
            snippet: tw.snippet,
            kind: "tailwind-theme",
            consumerLabel: bucket.name === "__module__" ? undefined : bucket.name,
          });
        }
      }
    }
  }

  const externalPrefixes = config.tokens.externalPrefixes;

  // 6. Compute Undefined `var(--*)` Leaks
  const undefinedByName = new Map<
    string,
    Array<{ filePath: string; lineNumber: number; snippet: string }>
  >();
  for (const ref of allTokenRefs) {
    // `var(--x, fallback)` hooks and third-party-owned prefixes (`--tw-*`, `--radix-*`) are not leaks.
    if (ref.hasFallback) continue;
    if (externalPrefixes.some((p) => ref.name.startsWith(p))) continue;
    if (!definedTokenNames.has(ref.name)) {
      let list = undefinedByName.get(ref.name);
      if (!list) {
        list = [];
        undefinedByName.set(ref.name, list);
      }
      if (
        !list.some(
          (item) =>
            item.filePath === ref.filePath && item.lineNumber === ref.lineNumber
        )
      ) {
        list.push({
          filePath: ref.filePath,
          lineNumber: ref.lineNumber,
          snippet: ref.snippet,
        });
      }
    }
  }

  const undefinedTokens: UndefinedTokenDiagnostic[] = [
    ...undefinedByName.entries(),
  ]
    .map(([name, occurrences]) => ({
      name,
      occurrenceCount: occurrences.length,
      occurrences,
    }))
    .sort(
      (a, b) =>
        b.occurrenceCount - a.occurrenceCount || a.name.localeCompare(b.name)
    );

  // 7. Compute Duplicate / Forked Token Declarations across stylesheets
  const declsByTokenName = new Map<string, CssTokenDeclaration[]>();
  for (const d of allTokenDecls) {
    // Scoped declarations (`.card { --card-bg }`) legitimately re-declare names per component.
    if (d.selector === "js-variable" || d.scope === "scoped") continue;
    let list = declsByTokenName.get(d.name);
    if (!list) {
      list = [];
      declsByTokenName.set(d.name, list);
    }
    list.push(d);
  }

  const duplicateTokens: DuplicateTokenDiagnostic[] = [];
  for (const [name, decls] of declsByTokenName.entries()) {
    const distinctFiles = new Set(decls.map((d) => d.filePath));
    if (distinctFiles.size < 2) continue;

    const valuesByTheme = new Map<ThemeContext, Set<string>>();
    for (const d of decls) {
      let set = valuesByTheme.get(d.themeContext);
      if (!set) {
        set = new Set();
        valuesByTheme.set(d.themeContext, set);
      }
      set.add(d.value.replace(/\s+/g, " ").trim().toLowerCase());
    }
    const isForkedValue = [...valuesByTheme.values()].some((s) => s.size > 1);

    const uniqueDecls: DuplicateTokenDiagnostic["declarations"] = [];
    const seenDeclKey = new Set<string>();
    for (const d of decls) {
      const k = `${d.filePath}:${d.lineNumber}:${d.themeContext}`;
      if (seenDeclKey.has(k)) continue;
      seenDeclKey.add(k);
      uniqueDecls.push({
        filePath: d.filePath,
        lineNumber: d.lineNumber,
        selector: d.selector,
        themeContext: d.themeContext,
        value: d.value,
      });
    }

    duplicateTokens.push({
      name,
      tier: decls[0].tier,
      distinctFileCount: distinctFiles.size,
      isForkedValue,
      declarations: uniqueDecls,
    });
  }

  duplicateTokens.sort(
    (a, b) =>
      Number(b.isForkedValue) - Number(a.isForkedValue) ||
      b.distinctFileCount - a.distinctFileCount ||
      a.name.localeCompare(b.name)
  );

  // 8. Compute Unused Tokens via transitive liveness from actual consumer roots only
  const consumerRootTokenNames = new Set<string>();
  for (const sheet of parsedCssList) {
    for (const ref of sheet.styleRuleTokenRefs) consumerRootTokenNames.add(ref);
  }
  for (const ref of allTokenRefs) {
    if (ref.kind !== "css-var") consumerRootTokenNames.add(ref.name);
  }
  const { liveTokens: liveReferencedTokens } = computeLiveReferencedTokens(
    consumerRootTokenNames,
    allTokenDecls
  );

  const unusedTokens: DesignSystemAnalysisReport["diagnostics"]["unusedTokens"] =
    [];
  const seenUnused = new Set<string>();

  for (const d of allTokenDecls) {
    if (seenUnused.has(d.name)) continue;
    if (d.themeContext === "theme-bridge") continue;
    if (d.selector === "js-variable") continue;
    if (!liveReferencedTokens.has(d.name)) {
      seenUnused.add(d.name);
      unusedTokens.push({
        name: d.name,
        tier: d.tier,
        filePath: d.filePath,
        lineNumber: d.lineNumber,
      });
    }
  }
  unusedTokens.sort((a, b) => a.name.localeCompare(b.name));

  // 9. Compute WCAG 2.1 Theme Contrast Audits (`dark` vs `light`)
  const allStyleRules = parsedCssList.flatMap((s) => s.styleRules);
  const allTailwindClassPairs = [...scannedFiles.values()].flatMap(
    (s) => s.tailwindClassPairs
  );
  const contrastEvaluation = evaluateContrast(allTokenDecls, allStyleRules, {
    pairs: config.contrast.pairs,
    minRatio: config.contrast.minRatio,
    discoverFromRules: config.contrast.discoverFromRules,
    discoverFromNaming: config.contrast.discoverFromNaming,
    tailwindClassPairs: allTailwindClassPairs,
    canvasToken: config.contrast.canvasToken,
  });
  const contrastAudits = contrastEvaluation.audits;
  const contrastUnresolved = contrastEvaluation.unresolved;
  const contrastFailures = contrastAudits.filter((c) => !c.passesAll);
  const contrastCandidateCount = new Set<string>([
    ...contrastAudits.map((a) => a.pairId),
    ...contrastUnresolved.map((u) => u.pairId),
  ]).size;

  // 10. Map CSS classes to the tokens they consume & index rules by class for StylePropertyVector resolution
  const tokensByCssClass = new Map<string, Set<string>>();
  const cssRulesByClass = new Map<string, ParsedCssRule[]>();
  for (const rule of allStyleRules) {
    for (const cls of rule.classesInSelector) {
      let set = tokensByCssClass.get(cls);
      if (!set) {
        set = new Set();
        tokensByCssClass.set(cls, set);
      }
      for (const tok of rule.tokensConsumed) {
        set.add(tok);
      }
      let ruleList = cssRulesByClass.get(cls);
      if (!ruleList) {
        ruleList = [];
        cssRulesByClass.set(cls, ruleList);
      }
      ruleList.push(rule);
    }
  }

  const allUsedCssClasses = new Set<string>();
  const allDynamicClassPrefixes = new Set<string>();
  for (const scanned of scannedFiles.values()) {
    for (const b of scanned.functionsAndClasses.values()) {
      for (const c of b.cssClassesUsed) allUsedCssClasses.add(c);
      for (const p of b.dynamicClassPrefixes) allDynamicClassPrefixes.add(p);
    }
  }

  const unusedCssSelectors: Array<{
    selector: string;
    filePath: string;
    lineNumber: number;
  }> = [];
  for (const rule of allStyleRules) {
    if (rule.classesInSelector.length === 0) continue;
    const anyClassUsed = rule.classesInSelector.some((cls) => {
      if (allUsedCssClasses.has(cls)) return true;
      if (matchesDynamicPrefix(cls, allDynamicClassPrefixes)) return true;
      const baseBem = cls.split("--")[0];
      if (
        baseBem !== cls &&
        allUsedCssClasses.has(baseBem) &&
        matchesDynamicPrefix(cls, allDynamicClassPrefixes)
      ) {
        return true;
      }
      return false;
    });
    if (!anyClassUsed) {
      unusedCssSelectors.push({
        selector: rule.selector,
        filePath: rule.filePath,
        lineNumber: rule.lineNumber,
      });
    }
  }

  // 11. Build Per-Component `ComponentDesignProfile`s anchored to `graph.nodes`
  const nodeById = new Map<string, StructuralNode>();
  const deploymentUnitsById = new Map<string, StructuralNode>();
  for (const n of ctx.graph.nodes) {
    nodeById.set(n.id, n);
    if (n.entityType === "DEPLOYMENT_UNIT") {
      deploymentUnitsById.set(n.id, n);
    }
  }

  const resolvePackageLabel = (node: StructuralNode): string => {
    let curr: StructuralNode | undefined = node;
    const visited = new Set<string>();
    while (curr && !visited.has(curr.id)) {
      visited.add(curr.id);
      if (curr.entityType === "DEPLOYMENT_UNIT") {
        return cleanNodeDisplayLabel(curr.name).replace(/^@[^/]+\//, "");
      }
      curr = curr.parentBoundaryId
        ? nodeById.get(curr.parentBoundaryId)
        : undefined;
    }
    const ev = getPrimaryNodeEvidence(node);
    if (ev.filePath) {
      const owning = scope.packages
        .filter((p) => p.dir !== "." && ev.filePath!.startsWith(`${p.dir}/`))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
      if (owning) {
        return owning.name?.replace(/^@[^/]+\//, "") ?? basename(owning.dir);
      }
    }
    return ctx.repoName;
  };

  const realGraphNodeIds = new Set<string>(ctx.graph.nodes.map((n) => n.id));

  // Group graph CONTRACT / CLASS nodes by their source file (skipping @chomp-planned stubs)
  const contractsByFile = new Map<string, StructuralNode[]>();
  for (const n of ctx.graph.nodes) {
    if (
      n.metadata?.planned === true ||
      n.entityType === "DEPLOYMENT_UNIT" ||
      n.entityType === "INIT_BLOCK" ||
      n.entityType === "EXTERNAL_PACKAGE" ||
      n.entityType === "NODE_BUILTIN" ||
      n.entityType === "EXPORTED_TYPE" ||
      n.entityType === "NEXTJS_METADATA"
    ) {
      continue;
    }
    const ev = getPrimaryNodeEvidence(n);
    if (!ev.filePath || !scannedFiles.has(ev.filePath)) continue;
    let list = contractsByFile.get(ev.filePath);
    if (!list) {
      list = [];
      contractsByFile.set(ev.filePath, list);
    }
    list.push(n);
  }

  // Synthesize internal file-level component contracts for preprocessed UI files (e.g. `.svelte`,
  // or `.vue`/`.astro`/`.mdx` when invoked without L0 contracts) so they participate in profiling
  // and `UI_ROLE_CONVENTIONS` without writing unanchored overlays to `entity_overlays`.
  for (const uiFile of uiComponentFiles) {
    if (contractsByFile.has(uiFile) || !scannedFiles.has(uiFile)) continue;
    let owningBoundaryId: string | undefined;
    let bestDirLen = -1;
    for (const du of deploymentUnitsById.values()) {
      const duEv = getPrimaryNodeEvidence(du);
      const duDir = duEv.filePath ? dirname(duEv.filePath) : ".";
      const matches =
        duDir === "." ? true : uiFile === duDir || uiFile.startsWith(`${duDir}/`);
      if (matches && duDir.length > bestDirLen) {
        bestDirLen = duDir.length;
        owningBoundaryId = du.id;
      }
    }
    const syntheticName = deriveComponentNameFromPath(uiFile);
    const syntheticId = `ui-file:${createHash("sha256").update(uiFile).digest("hex").slice(0, 12)}`;
    const syntheticNode: StructuralNode = {
      id: syntheticId,
      name: `Exported Function: ${syntheticName}`,
      type: "CONTRACT",
      entityType: "EXPORTED_FUNCTION",
      patternId: "contract.exported-function",
      ...(owningBoundaryId ? { parentBoundaryId: owningBoundaryId } : {}),
      scope: "USER",
      evidence: { filePath: uiFile, lineNumber: 1 },
    } as StructuralNode;
    contractsByFile.set(uiFile, [syntheticNode]);
  }

  const componentProfiles: ComponentDesignProfile[] = [];
  const contractNodeById = new Map<string, StructuralNode>();
  /** Per-profile structural facts needed for post-classification composability checks. */
  const compositionFactsById = new Map<
    string,
    {
      root?: ScannedComponentBucket["rootElement"];
      imports: string[];
    }
  >();
  const combinedBucketByEntityId = new Map<string, ScannedComponentBucket>();
  const undefinedCssByClassName = new Map<
    string,
    Array<{ filePath: string; lineNumber: number; snippet: string; componentName?: string }>
  >();
  const allTailwindTypographyGroups: Array<{
    componentName: string;
    group: TailwindTypographyUsageGroup;
  }> = [];
  /** Primary contract per file (page/layout/first exported function) for path-convention matching. */
  const primaryContractIdByFile = new Map<string, string>();

  for (const [filePath, fileContracts] of contractsByFile.entries()) {
    const scanned = scannedFiles.get(filePath);
    if (!scanned) continue;

    fileContracts.sort(
      (a, b) =>
        (getPrimaryNodeEvidence(a).lineNumber ?? 0) -
        (getPrimaryNodeEvidence(b).lineNumber ?? 0)
    );

    const buckets = [...scanned.functionsAndClasses.values()].filter(
      (b) => b.name !== "__module__"
    );
    const assignedBucketNames = new Set<string>();

    const matchBucketForNode = (node: StructuralNode) => {
      const cleanName = cleanNodeDisplayLabel(node.name);
      const compMetaName =
        typeof (node.metadata as any)?.componentName === "string"
          ? (node.metadata as any).componentName
          : undefined;
      const evLine = getPrimaryNodeEvidence(node).lineNumber;

      for (const b of buckets) {
        if (b.name === cleanName || (compMetaName && b.name === compMetaName)) {
          assignedBucketNames.add(b.name);
          return b;
        }
      }
      if (evLine !== undefined) {
        for (const b of buckets) {
          if (Math.abs(b.lineNumber - evLine) <= 2) {
            assignedBucketNames.add(b.name);
            return b;
          }
        }
      }
      if (isPreprocessedUiComponentFile(filePath) && fileContracts.length === 1 && buckets.length > 0) {
        const derivedName = deriveComponentNameFromPath(filePath);
        const chosen = buckets.find((b) => b.name === derivedName) ?? buckets[0];
        assignedBucketNames.add(chosen.name);
        return chosen;
      }
      return undefined;
    };

    const matchedBucketsByNodeId = new Map<
      string,
      Array<NonNullable<ReturnType<typeof matchBucketForNode>>>
    >();

    for (const contract of fileContracts) {
      const primary = matchBucketForNode(contract);
      matchedBucketsByNodeId.set(contract.id, primary ? [primary] : []);
    }

    // Attribute any private helper buckets in the same file plus `__module__` constants
    // to the file's primary exported contract (using framework-agnostic convention matching)
    if (fileContracts.length > 0) {
      const isStructural = (c: StructuralNode, allowPath: boolean) => {
        const conv = matchUiRoleConvention(c, filePath, {
          allowPathMatchForStructuralRoles: allowPath,
        });
        return conv?.role === "ROUTE" || conv?.role === "TEMPLATE";
      };
      const contractHasJsx = (c: StructuralNode) =>
        (matchedBucketsByNodeId.get(c.id) ?? []).some(
          (b) => b.jsxDomElementCount > 0 || b.jsxCustomComponentCount > 0
        );
      const isPascalCaseContract = (c: StructuralNode) =>
        /^[A-Z]/.test(cleanNodeDisplayLabel(c.name));
      const fileStem = basename(filePath).replace(/\.[^.]+$/, "").toLowerCase();
      // Prefer a contract the extractor already typed as a page/layout; then the one named like the
      // file; then a PascalCase JSX component over lowercase non-JSX utilities; never let a pure utility
      // absorb private JSX helpers in multi-export component files.
      const primaryContract =
        fileContracts.find((c) => isStructural(c, false)) ??
        fileContracts.find(
          (c) =>
            isStructural(c, true) &&
            cleanNodeDisplayLabel(c.name).toLowerCase() === fileStem
        ) ??
        fileContracts.find((c) => isStructural(c, true)) ??
        fileContracts.find((c) => contractHasJsx(c) && isPascalCaseContract(c)) ??
        fileContracts.find((c) => contractHasJsx(c)) ??
        fileContracts.find(
          (c) => c.entityType === "EXPORTED_FUNCTION" && isPascalCaseContract(c)
        ) ??
        fileContracts.find((c) => c.entityType === "EXPORTED_FUNCTION") ??
        fileContracts[0];
      primaryContractIdByFile.set(filePath, primaryContract.id);
      const primaryList = matchedBucketsByNodeId.get(primaryContract.id) ?? [];

      const modBucket = scanned.functionsAndClasses.get("__module__");
      if (modBucket && fileContracts.length === 1) {
        primaryList.push(modBucket);
      }

      for (const b of buckets) {
        if (!assignedBucketNames.has(b.name)) {
          // If a specific contract renders this private helper directly, attribute it there first.
          const directCaller = fileContracts.find((c) =>
            (matchedBucketsByNodeId.get(c.id) ?? []).some((cb) =>
              cb.renderedComponents.has(b.name)
            )
          );
          if (directCaller) {
            matchedBucketsByNodeId.get(directCaller.id)!.push(b);
          } else {
            primaryList.push(b);
          }
          assignedBucketNames.add(b.name);
        }
      }
      matchedBucketsByNodeId.set(primaryContract.id, primaryList);
    }

    for (const contract of fileContracts) {
      const nodeBuckets = matchedBucketsByNodeId.get(contract.id) ?? [];
      if (nodeBuckets.length === 0) continue;

      let jsxDomElementCount = 0;
      let jsxCustomComponentCount = 0;
      let stateHookCount = 0;
      let propContract: ComponentPropSignature[] = [];
      const jsxCallSites: JsxCallSiteRecord[] = [];
      const jsxSkeletons: JsxSkeletonOccurrence[] = [];
      const stylingConventions = new Set<StylingConvention>();
      const cssClassesUsed = new Set<string>();
      const dynamicClassPrefixes = new Set<string>();
      const tokensConsumed = new Set<string>();
      const bridgedTokensConsumed = new Set<string>();
      const directTokensConsumed = new Set<string>();
      const rawBridgedTokens = new Set<string>();
      const arbitraryTailwind: ArbitraryTailwindOccurrence[] = [];
      const primitiveScaleSkips: PrimitiveScaleSkipOccurrence[] = [];
      const inlineStyleLiterals: InlineStyleLiteralOccurrence[] = [];
      let usesSlotRecorder = false;
      let canvasCssCount = 0;
      let canvasTsConstCount = 0;
      let canvasLiteralCount = 0;
      const canvasLiterals: CanvasLiteralOccurrence[] = [];
      const rawDomPrimitives: RawDomPrimitiveOccurrence[] = [];
      const rawDomOffsets: number[] = [];
      const magicSpacingUtilities: MagicSpacingOccurrence[] = [];
      const nestedInteractive: NestedInteractiveFinding[] = [];
      const cssClassOccurrences: ScannedComponentBucket["cssClassOccurrences"] = [];
      const uiShapeCandidates: ScannedComponentBucket["uiShapeCandidates"] = [];
      const elementStyleSnapshots: ElementStyleSnapshot[] = [];
      const tailwindTypographyGroups: TailwindTypographyUsageGroup[] = [];
      const renderedComponents = new Set<string>();
      const domTags = new Set<string>();
      const literalValues: LiteralValueOccurrence[] = [];
      const invariantViolations: InvariantViolation[] = [];
      let rootElement = nodeBuckets.find((b) => b.rootElement)?.rootElement;
      let tailwindUtilityCount = 0;

      for (const b of nodeBuckets) {
        tailwindUtilityCount += b.tailwindUtilityCount;
        for (const t of b.domTags) domTags.add(t);
        literalValues.push(...b.literalValues);
        invariantViolations.push(...b.invariantViolations);
        magicSpacingUtilities.push(...b.magicSpacingUtilities);
        nestedInteractive.push(...b.nestedInteractive);
        cssClassOccurrences.push(...b.cssClassOccurrences);
        uiShapeCandidates.push(...b.uiShapeCandidates);
        elementStyleSnapshots.push(...b.elementStyleSnapshots);
        tailwindTypographyGroups.push(...b.tailwindTypographyGroups);
        for (const c of b.paletteClassCandidates) {
          if (!rawPalettes.has(c.palette.toLowerCase())) continue;
          const prim = [`--${c.palette}-${c.step}`, `--color-${c.palette}-${c.step}`].find((n) =>
            definedTokenNames.has(n)
          );
          const sem = semanticSuggestionFor(prim);
          primitiveScaleSkips.push({
            tokenOrClass: c.className,
            kind: "tailwind-primitive",
            suggestedSemantic: sem
              ? `Use ${sem}`
              : `Use a semantic token instead of raw palette step '${c.palette}-${c.step}'`,
            filePath: c.filePath,
            lineNumber: c.lineNumber,
            snippet: c.snippet,
          });
        }
        for (const r of b.tsTokenRefs) {
          if (!primitiveColorTokenNames.has(r.name)) continue;
          const sem = semanticSuggestionFor(r.name);
          primitiveScaleSkips.push({
            tokenOrClass: `var(${r.name})`,
            kind: "css-primitive-var",
            suggestedSemantic: sem
              ? `Use ${sem}`
              : "Reference a semantic token instead of a primitive token in component code",
            filePath: r.filePath,
            lineNumber: r.lineNumber,
            snippet: r.snippet,
          });
        }
        jsxDomElementCount += b.jsxDomElementCount;
        jsxCustomComponentCount += b.jsxCustomComponentCount;
        stateHookCount += b.stateHookCount;
        if (propContract.length === 0 && b.propContract.length > 0) {
          propContract = b.propContract;
        }
        jsxCallSites.push(...b.jsxCallSites);
        jsxSkeletons.push(...b.jsxSkeletons);
        for (const c of b.stylingConventions) stylingConventions.add(c);
        for (const cls of b.cssClassesUsed) {
          cssClassesUsed.add(cls);
          const clsTokens = tokensByCssClass.get(cls);
          if (clsTokens) {
            for (const t of clsTokens) {
              tokensConsumed.add(t);
              directTokensConsumed.add(t);
            }
          }
        }
        for (const p of b.dynamicClassPrefixes) dynamicClassPrefixes.add(p);
        for (const t of b.tokensConsumed) {
          tokensConsumed.add(t);
          directTokensConsumed.add(t);
        }
        const bridgedSet = bridgedTokensByBucket.get(`${scanned.filePath}::${b.name}`);
        if (bridgedSet) {
          for (const bt of bridgedSet) {
            rawBridgedTokens.add(bt);
            tokensConsumed.add(bt);
          }
        }
        arbitraryTailwind.push(...b.arbitraryTailwind);
        primitiveScaleSkips.push(...b.primitiveScaleSkips);
        inlineStyleLiterals.push(...b.inlineStyleLiterals);
        if (b.usesSlotRecorder) usesSlotRecorder = true;
        canvasCssCount += b.canvasCssCount;
        canvasTsConstCount += b.canvasTsConstCount;
        canvasLiteralCount += b.canvasLiteralCount;
        canvasLiterals.push(...b.canvasLiterals);
        rawDomPrimitives.push(...b.rawDomPrimitives);
        rawDomOffsets.push(...b.rawDomOffsets);
        for (const rc of b.renderedComponents) renderedComponents.add(rc);
      }

      for (const bt of rawBridgedTokens) {
        if (!directTokensConsumed.has(bt)) {
          bridgedTokensConsumed.add(bt);
        }
      }

      const ev = getPrimaryNodeEvidence(contract);
      const resolvedFilePath = ev.filePath ?? filePath;
      const matchedConvention = matchUiRoleConvention(contract, resolvedFilePath);

      const hasAnyDesignSignal =
        Boolean(matchedConvention) ||
        jsxDomElementCount > 0 ||
        jsxCustomComponentCount > 0 ||
        stylingConventions.size > 0 ||
        tokensConsumed.size > 0 ||
        arbitraryTailwind.length > 0 ||
        primitiveScaleSkips.length > 0 ||
        inlineStyleLiterals.length > 0 ||
        usesSlotRecorder ||
        rawDomPrimitives.length > 0 ||
        renderedComponents.size > 0;

      if (!hasAnyDesignSignal) continue;

      const compUndefinedTokens = undefinedTokens.filter((u) =>
        tokensConsumed.has(u.name)
      );
      const atomicCandidates = Array.from(
        new Set(rawDomPrimitives.map((r) => r.atomicTarget))
      );

      contractNodeById.set(contract.id, contract);
      const rawCleanLabel = cleanNodeDisplayLabel(contract.name);
      const profileLabel =
        isPreprocessedUiComponentFile(resolvedFilePath) &&
        /^(?:__(?:VueSfc|Astro|Mdx)(?:Component|Template)__|default)$/i.test(rawCleanLabel)
          ? deriveComponentNameFromPath(resolvedFilePath)
          : rawCleanLabel;

      const compUndefinedCssSet = new Set<string>();
      for (const occ of cssClassOccurrences) {
        const cls = occ.className;
        if (
          (!cls.includes("-") && !cls.includes("_")) ||
          definedCssClasses.has(cls) ||
          config.styling.cssClassPrefixes.some((p) => cls.startsWith(p)) ||
          matchesDynamicPrefix(cls, dynamicClassPrefixes) ||
          isTailwindUtilityToken(cls) ||
          cls.includes("[") ||
          cls.startsWith("--")
        ) {
          continue;
        }
        compUndefinedCssSet.add(cls);
        let list = undefinedCssByClassName.get(cls);
        if (!list) {
          list = [];
          undefinedCssByClassName.set(cls, list);
        }
        if (
          !list.some(
            (x) => x.filePath === resolvedFilePath && x.lineNumber === occ.lineNumber
          )
        ) {
          list.push({
            filePath: resolvedFilePath,
            lineNumber: occ.lineNumber,
            snippet: occ.snippet,
            componentName: profileLabel,
          });
        }
      }

      for (const tg of tailwindTypographyGroups) {
        allTailwindTypographyGroups.push({ componentName: profileLabel, group: tg });
      }

      const resolvedStyleVector = resolveComponentStyleVector(
        elementStyleSnapshots,
        cssRulesByClass,
        tokenMaps
      );

      const profile: ComponentDesignProfile = {
        entityId: contract.id,
        name: contract.name,
        label: profileLabel,
        entityType: contract.entityType,
        packageName: resolvePackageLabel(contract),
        filePath: resolvedFilePath,
        lineNumber: ev.lineNumber,
        atomicTier: "MOLECULE", // Finalized in Stage 1 after RENDERS graph topology resolution
        uiKind: "component",
        classificationSource: "ast-footprint",
        rendersInDegree: 0,
        rendersOutDegree: 0,
        usageCount: 0,
        inboundCallSites: [],
        jsxDomElementCount,
        jsxCustomComponentCount,
        stateHookCount,
        propContract,
        jsxCallSites,
        jsxSkeletons,
        usedInRoutes: [],
        stylingConventions: [...stylingConventions],
        cssClassesUsed: [...cssClassesUsed].sort(),
        undefinedCssClasses: [...compUndefinedCssSet].sort(),
        dynamicClassPrefixes: [...dynamicClassPrefixes].sort(),
        tokensConsumed: [...tokensConsumed].sort(),
        bridgedTokensConsumed: [...bridgedTokensConsumed].sort(),
        undefinedTokens: compUndefinedTokens,
        arbitraryTailwind,
        magicSpacingUtilities,
        primitiveScaleSkips,
        inlineStyleLiterals,
        canvasProvenance: {
          usesSlotRecorder,
          cssCount: canvasCssCount,
          tsConstCount: canvasTsConstCount,
          literalCount: canvasLiteralCount,
          literals: canvasLiterals,
        },
        rawDomPrimitives,
        siblingAtomOverlaps: [],
        nestedInteractive,
        unextractedShapes: [],
        ...(resolvedStyleVector ? { styleVector: resolvedStyleVector } : {}),
        atomicCandidates,
        renderedComponents: [...renderedComponents].sort(),
        domTags: [...domTags].sort(),
        tailwindUtilityCount,
        variantAxes: scanned.variantAxes,
        literalValues,
        invariantViolations,
        composabilityIssues: [],
        health: {
          score: 100,
          status: "healthy",
          issueCount: 0,
          subtreeScore: 100,
          subtreeStatus: "healthy",
          subtreeIssueCount: 0,
          descendantOffenders: [],
          tokenAdherence: null,
          breakdown: {
            arbitraryTailwind: 0,
            magicSpacing: 0,
            primitiveSkips: 0,
            hardcodedLiterals: 0,
            rawDomBypasses: 0,
            siblingAtomOverlaps: 0,
            nestedInteractive: 0,
            composabilityIssues: 0,
            undefinedTokens: 0,
            undefinedCssClasses: 0,
            duplicateClones: 0,
            callSiteOverrides: 0,
          },
        },
        observedStates: ["rest"],
        similarComponents: [],
      };

      const primaryBucket = nodeBuckets[0]!;
      combinedBucketByEntityId.set(contract.id, {
        ...primaryBucket,
        rawDomPrimitives,
        rawDomOffsets,
        uiShapeCandidates,
        renderedComponents,
        domTags,
        elementStyleSnapshots,
        tailwindTypographyGroups,
      });
      compositionFactsById.set(contract.id, {
        root: rootElement,
        imports: scanned.importedModules,
      });
      componentProfiles.push(profile);
    }
  }

  // -------------------------------------------------------------------------
  // 12. Stage 1 — Atomic Hierarchy Classification (`UI_ROLE_CONVENTIONS` + `RENDERS` Topology + AST Footprint)
  // -------------------------------------------------------------------------
  const profileById = new Map<string, ComponentDesignProfile>();
  const profilesByFile = new Map<string, ComponentDesignProfile[]>();
  const profilesByLabelAll = new Map<string, ComponentDesignProfile[]>();
  const addProfileLabelIndex = (labelKey: string, p: ComponentDesignProfile) => {
    let list = profilesByLabelAll.get(labelKey);
    if (!list) {
      list = [];
      profilesByLabelAll.set(labelKey, list);
    }
    if (!list.some((x) => x.entityId === p.entityId)) {
      list.push(p);
    }
  };

  for (const p of componentProfiles) {
    profileById.set(p.entityId, p);
    let fileList = profilesByFile.get(p.filePath);
    if (!fileList) {
      fileList = [];
      profilesByFile.set(p.filePath, fileList);
    }
    fileList.push(p);
    addProfileLabelIndex(p.label, p);
    const contract = contractNodeById.get(p.entityId);
    const compMetaName =
      typeof (contract?.metadata as any)?.componentName === "string"
        ? (contract?.metadata as any).componentName
        : undefined;
    if (compMetaName) {
      addProfileLabelIndex(compMetaName, p);
    }
  }

  // Workspace package name → directory index for cross-package import resolution
  const workspacePkgDirByName = new Map<string, string>();
  for (const pkg of scope.packages) {
    if (pkg.name) workspacePkgDirByName.set(pkg.name, pkg.dir);
  }
  for (const f of ctx.files) {
    if (f !== "package.json" && !f.endsWith("/package.json")) continue;
    const raw = ctx.readFile(f);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { name?: unknown };
      if (typeof parsed.name === "string" && parsed.name && !workspacePkgDirByName.has(parsed.name)) {
        workspacePkgDirByName.set(parsed.name, f === "package.json" ? "." : dirname(f));
      }
    } catch {
      // ignore malformed package.json
    }
  }
  const sortedWorkspacePackages = [...workspacePkgDirByName.entries()].sort(
    (a, b) => b[0].length - a[0].length
  );

  const MODULE_PROBE_SUFFIXES = [
    "",
    ".tsx",
    ".ts",
    ".jsx",
    ".js",
    ".vue",
    ".svelte",
    ".astro",
    ".mdx",
    "/index.tsx",
    "/index.ts",
    "/index.jsx",
    "/index.js",
    "/index.vue",
    "/index.svelte",
    "/index.astro",
    "/index.mdx",
  ];

  const resolveSpecifierToFiles = (fromFile: string, specifier: string): string[] => {
    const hits = new Set<string>();
    const probeBase = (rawBase: string) => {
      const clean = rawBase.replace(/\/+$/, "");
      if (!clean || clean.startsWith("..")) return;
      for (const suffix of MODULE_PROBE_SUFFIXES) {
        const cand = `${clean}${suffix}`;
        if (scannedFiles.has(cand)) hits.add(cand);
      }
      if (/\.(?:m?js|jsx)$/i.test(clean)) {
        const stem = clean.replace(/\.(?:m?js|jsx)$/i, "");
        for (const suffix of MODULE_PROBE_SUFFIXES) {
          const cand = `${stem}${suffix}`;
          if (scannedFiles.has(cand)) hits.add(cand);
        }
      }
    };

    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      probeBase(posixPath.normalize(posixPath.join(posixPath.dirname(fromFile), specifier)));
      return [...hits];
    }

    if (specifier.startsWith("@/") || specifier.startsWith("~/") || specifier.startsWith("#/")) {
      const sub = specifier.slice(2);
      const owningPkg = scope.packages
        .filter((p) => p.dir !== "." && (fromFile === p.dir || fromFile.startsWith(`${p.dir}/`)))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
      if (owningPkg) {
        probeBase(posixPath.normalize(`${owningPkg.dir}/src/${sub}`));
        probeBase(posixPath.normalize(`${owningPkg.dir}/${sub}`));
      }
      probeBase(posixPath.normalize(`src/${sub}`));
      probeBase(posixPath.normalize(sub));
      return [...hits];
    }

    for (const [pkgName, pkgDir] of sortedWorkspacePackages) {
      if (specifier === pkgName) {
        probeBase(pkgDir === "." ? "src/index" : `${pkgDir}/src/index`);
        probeBase(pkgDir === "." ? "index" : `${pkgDir}/index`);
        if (hits.size > 0) return [...hits];
      } else if (specifier.startsWith(`${pkgName}/`)) {
        const sub = specifier.slice(pkgName.length + 1);
        probeBase(pkgDir === "." ? `src/${sub}` : `${pkgDir}/src/${sub}`);
        probeBase(pkgDir === "." ? sub : `${pkgDir}/${sub}`);
        if (hits.size > 0) return [...hits];
      }
    }

    if (!specifier.startsWith("@")) {
      const owningPkg = scope.packages
        .filter((p) => p.dir !== "." && (fromFile === p.dir || fromFile.startsWith(`${p.dir}/`)))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
      if (owningPkg) {
        probeBase(posixPath.normalize(`${owningPkg.dir}/src/${specifier}`));
        probeBase(posixPath.normalize(`${owningPkg.dir}/${specifier}`));
      }
      probeBase(posixPath.normalize(`src/${specifier}`));
      probeBase(posixPath.normalize(specifier));
    }

    return [...hits];
  };

  const resolveExportedProfilesFromFile = (
    targetFile: string,
    exportedName: string,
    visited = new Set<string>()
  ): ComponentDesignProfile[] => {
    const visitKey = `${targetFile}::${exportedName}`;
    if (visited.has(visitKey) || visited.size > 10) return [];
    visited.add(visitKey);

    const fileProfiles = profilesByFile.get(targetFile) ?? [];
    if (exportedName === "default") {
      if (fileProfiles.length === 1) return [fileProfiles[0]];
      const primId = primaryContractIdByFile.get(targetFile);
      const prim = primId ? profileById.get(primId) : undefined;
      if (prim && prim.filePath === targetFile) return [prim];
      if (fileProfiles.length > 0) return [fileProfiles[0]];
    } else if (exportedName === "*") {
      if (fileProfiles.length > 0) return [...fileProfiles];
    } else {
      const direct = fileProfiles.filter(
        (p) => p.label === exportedName || cleanNodeDisplayLabel(p.name) === exportedName
      );
      if (direct.length > 0) return direct;
      if (isPreprocessedUiComponentFile(targetFile) && fileProfiles.length === 1) {
        return [fileProfiles[0]];
      }
    }

    const reExports = scannedFiles.get(targetFile)?.reExports ?? [];
    const out: ComponentDesignProfile[] = [];
    const pushUnique = (items: ComponentDesignProfile[]) => {
      for (const item of items) {
        if (!out.some((x) => x.entityId === item.entityId)) out.push(item);
      }
    };
    for (const re of reExports) {
      if (re.exportedName === "*" && exportedName !== "default") {
        for (const sf of resolveSpecifierToFiles(targetFile, re.specifier)) {
          pushUnique(resolveExportedProfilesFromFile(sf, exportedName, visited));
        }
      } else if (re.exportedName === exportedName) {
        for (const sf of resolveSpecifierToFiles(targetFile, re.specifier)) {
          pushUnique(resolveExportedProfilesFromFile(sf, re.sourceName || exportedName, visited));
        }
      }
    }
    return out;
  };

  // Build unified `RENDERS` adjacency list combining `@getchomp/core` `RENDERS` edges and import-resolved `renderedComponents`
  const rendersChildrenById = new Map<string, Set<string>>();
  const rendersParentsById = new Map<string, Set<string>>();
  const graphRendersTargetsBySrc = new Map<string, ComponentDesignProfile[]>();
  for (const p of componentProfiles) {
    rendersChildrenById.set(p.entityId, new Set());
    rendersParentsById.set(p.entityId, new Set());
  }

  const addRendersLink = (parentId: string, childId: string) => {
    if (parentId === childId) return;
    if (!profileById.has(parentId) || !profileById.has(childId)) return;
    rendersChildrenById.get(parentId)!.add(childId);
    rendersParentsById.get(childId)!.add(parentId);
  };

  for (const edge of ctx.graph.edges) {
    if (edge.entityType === "RENDERS" || (edge as any).type === "RENDERS") {
      const src = edge.sourceId ?? (edge as any).source;
      const tgt = edge.targetId ?? (edge as any).target;
      if (src && tgt) {
        addRendersLink(src, tgt);
        const tgtProf = profileById.get(tgt);
        if (tgtProf) {
          let list = graphRendersTargetsBySrc.get(src);
          if (!list) {
            list = [];
            graphRendersTargetsBySrc.set(src, list);
          }
          if (!list.some((x) => x.entityId === tgtProf.entityId)) {
            list.push(tgtProf);
          }
        }
      }
    }
  }

  const resolveTargetProfile = (
    callerProfile: ComponentDesignProfile,
    rawTagName: string
  ): ComponentDesignProfile | undefined => {
    const rootIdent = rawTagName.split(".")[0];
    const memberIdent = rawTagName.includes(".")
      ? rawTagName.split(".").slice(1).join(".")
      : undefined;

    // 1. Check explicit imports in caller's file first so same-named components across files never collide
    const binding = scannedFiles.get(callerProfile.filePath)?.importedBindings.get(rootIdent);
    if (binding) {
      const lookupExport = binding.importedName === "*" ? (memberIdent ?? "*") : binding.importedName;
      const targetFiles = resolveSpecifierToFiles(callerProfile.filePath, binding.specifier);
      for (const tf of targetFiles) {
        const found = resolveExportedProfilesFromFile(tf, lookupExport);
        if (found.length > 0) return found[0];
      }
      // Also check if graph RENDERS edges already resolved this imported binding to a target profile
      const graphTargets = graphRendersTargetsBySrc.get(callerProfile.entityId) ?? [];
      if (targetFiles.length > 0) {
        const graphHit = graphTargets.find((tp) => targetFiles.includes(tp.filePath));
        if (graphHit) return graphHit;
      }
      // Explicitly imported from an external package or unprofiled module — never fall back to a same-named local component
      return undefined;
    }

    // 2. Check graph RENDERS edge targets from this caller
    const graphTargets = graphRendersTargetsBySrc.get(callerProfile.entityId) ?? [];
    const directGraphHit = graphTargets.find(
      (tp) => tp.label === rawTagName || tp.label === rootIdent
    );
    if (directGraphHit) return directGraphHit;

    // 3. Same-file sibling component declaration
    const sameFileHit = (profilesByFile.get(callerProfile.filePath) ?? []).find(
      (p) =>
        p.entityId !== callerProfile.entityId &&
        (p.label === rawTagName || p.label === rootIdent)
    );
    if (sameFileHit) return sameFileHit;

    // 4. Unimported / auto-imported component: link only when unambiguous
    const candidates = (
      profilesByLabelAll.get(rawTagName) ??
      profilesByLabelAll.get(rootIdent) ??
      []
    ).filter((p) => p.entityId !== callerProfile.entityId);
    if (candidates.length === 1) return candidates[0];
    const samePkg = candidates.filter((p) => p.packageName === callerProfile.packageName);
    if (samePkg.length === 1) return samePkg[0];
    return undefined;
  };

  for (const p of componentProfiles) {
    for (const rcName of p.renderedComponents) {
      const targetProfile = resolveTargetProfile(p, rcName);
      if (targetProfile) {
        addRendersLink(p.entityId, targetProfile.entityId);
      }
    }
  }

  const tierCounts: Record<AtomicTier, number> = {
    ROUTE: 0,
    TEMPLATE: 0,
    ORGANISM: 0,
    MOLECULE: 0,
    ATOM: 0,
    UTILITY: 0,
  };
  const conventionMatchMap = new Map<
    string,
    { conventionId: string; framework: string; role: AtomicTier; matchCount: number }
  >();
  const byTier: AtomicHierarchySummary["byTier"] = {
    ROUTE: [],
    TEMPLATE: [],
    ORGANISM: [],
    MOLECULE: [],
    ATOM: [],
    UTILITY: [],
  };

  for (const p of componentProfiles) {
    p.rendersInDegree = rendersParentsById.get(p.entityId)?.size ?? 0;
    p.rendersOutDegree = rendersChildrenById.get(p.entityId)?.size ?? 0;
    const contract = contractNodeById.get(p.entityId)!;
    const classified = classifyAtomicTier({
      node: contract,
      filePath: p.filePath,
      jsxDomElementCount: p.jsxDomElementCount,
      jsxCustomComponentCount: p.jsxCustomComponentCount,
      stateHookCount: p.stateHookCount,
      rendersInDegree: p.rendersInDegree,
      rendersOutDegree: p.rendersOutDegree,
      domTags: new Set(p.domTags),
      isPrimaryInFile:
        primaryContractIdByFile.get(
          getPrimaryNodeEvidence(contract).filePath ?? p.filePath
        ) === p.entityId,
    });
    p.atomicTier = classified.atomicTier;
    p.classificationSource = classified.classificationSource;
    const isCanvasRenderer =
      p.canvasProvenance.usesSlotRecorder ||
      (p.stylingConventions.includes("pixi-canvas") && p.jsxDomElementCount === 0);
    p.uiKind =
      p.atomicTier === "ROUTE"
        ? "route"
        : p.atomicTier === "TEMPLATE"
          ? "template"
          : isCanvasRenderer
            ? "canvas-renderer"
            : p.atomicTier === "UTILITY" || /^[a-z]/.test(p.label)
              ? "utility"
              : "component";
    if (classified.convention) {
      p.conventionId = classified.convention.id;
      const existing = conventionMatchMap.get(classified.convention.id);
      if (existing) {
        existing.matchCount++;
      } else {
        conventionMatchMap.set(classified.convention.id, {
          conventionId: classified.convention.id,
          framework: classified.convention.framework,
          role: classified.convention.role,
          matchCount: 1,
        });
      }
    }

    tierCounts[p.atomicTier]++;
    byTier[p.atomicTier].push({
      entityId: p.entityId,
      label: p.label,
      filePath: p.filePath,
      lineNumber: p.lineNumber,
      rendersInDegree: p.rendersInDegree,
      rendersOutDegree: p.rendersOutDegree,
      domElements: p.jsxDomElementCount,
      customChildren: p.jsxCustomComponentCount,
      propCount: p.propContract.length,
      classificationSource: p.classificationSource,
    });
  }

  const atomicHierarchy: AtomicHierarchySummary = {
    tierCounts,
    conventionsMatched: [...conventionMatchMap.values()],
    byTier,
  };

  // Populate inbound call sites and real usage counts per component
  for (const caller of componentProfiles) {
    for (const cs of caller.jsxCallSites) {
      const target = resolveTargetProfile(caller, cs.targetComponent);
      if (target && target.entityId !== caller.entityId) {
        target.inboundCallSites.push({
          callerEntityId: caller.entityId,
          callerLabel: caller.label,
          callerTier: caller.atomicTier,
          filePath: cs.filePath,
          lineNumber: cs.lineNumber,
          passedProps: cs.passedProps,
          snippet: cs.snippet,
        });
      }
    }
  }
  for (const target of componentProfiles) {
    const parentIds = rendersParentsById.get(target.entityId);
    if (parentIds) {
      for (const pid of parentIds) {
        if (target.inboundCallSites.some((c) => c.callerEntityId === pid)) continue;
        const caller = profileById.get(pid);
        if (!caller) continue;
        target.inboundCallSites.push({
          callerEntityId: caller.entityId,
          callerLabel: caller.label,
          callerTier: caller.atomicTier,
          filePath: caller.filePath,
          lineNumber: caller.lineNumber,
          passedProps: [],
        });
      }
    }
    target.usageCount =
      target.atomicTier === "ROUTE" || target.atomicTier === "TEMPLATE"
        ? Math.max(1, target.inboundCallSites.length)
        : target.inboundCallSites.length;
  }

  // -------------------------------------------------------------------------
  // 13. Stage 2 — Route Composition Trees (`Route → Template → Organism → Molecule → Atom`)
  // -------------------------------------------------------------------------
  const routeProfiles = componentProfiles.filter((p) => p.atomicTier === "ROUTE");
  const templateProfiles = componentProfiles.filter(
    (p) => p.atomicTier === "TEMPLATE"
  );

  // First pass: find all reachable components for each route so we can compute shared vs route-exclusive
  const reachableByRouteId = new Map<string, Set<string>>();
  for (const route of routeProfiles) {
    const visited = new Set<string>();
    const walk = (currId: string, depth: number) => {
      if (depth > 6 || visited.has(currId)) return;
      visited.add(currId);
      const children = rendersChildrenById.get(currId);
      if (children) {
        for (const childId of children) {
          walk(childId, depth + 1);
        }
      }
    };
    walk(route.entityId, 0);
    visited.delete(route.entityId);
    reachableByRouteId.set(route.entityId, visited);

    for (const compId of visited) {
      const compProf = profileById.get(compId);
      if (compProf && !compProf.usedInRoutes.includes(route.label)) {
        compProf.usedInRoutes.push(route.label);
      }
    }
    if (!route.usedInRoutes.includes(route.label)) {
      route.usedInRoutes.push(route.label);
    }
  }

  const routeComposition: RouteCompositionItem[] = [];
  for (const route of routeProfiles) {
    const reachableIds = reachableByRouteId.get(route.entityId) ?? new Set<string>();
    const routeDir = dirname(route.filePath);
    const enclosingTemplateProfiles = templateProfiles.filter((tpl) => {
      const tplDir = dirname(tpl.filePath);
      return routeDir === tplDir || routeDir.startsWith(`${tplDir}/`);
    });
    const enclosingTemplates = enclosingTemplateProfiles.map((tpl) => tpl.label);

    for (const tplProf of enclosingTemplateProfiles) {
      if (!tplProf.usedInRoutes.includes(route.label)) {
        tplProf.usedInRoutes.push(route.label);
      }
    }

    const buildTreeNode = (
      entityId: string,
      ancestors: Set<string>
    ): RouteCompositionTreeNode => {
      const prof = profileById.get(entityId)!;
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(entityId);
      const childIds = [...(rendersChildrenById.get(entityId) ?? [])].filter(
        (cid) => !nextAncestors.has(cid) && profileById.has(cid)
      );
      return {
        entityId: prof.entityId,
        label: prof.label,
        atomicTier: prof.atomicTier,
        filePath: prof.filePath,
        children: childIds.map((cid) => buildTreeNode(cid, nextAncestors)),
      };
    };

    const compositionTree = buildTreeNode(route.entityId, new Set());
    const templates = [...enclosingTemplates];
    const organisms: string[] = [];
    const molecules: string[] = [];
    const atoms: string[] = [];
    const utilities: string[] = [];
    const sharedComponentsUsed: string[] = [];
    const routeExclusiveComponents: string[] = [];

    let subtreeDomElements = route.jsxDomElementCount;
    let subtreeCustomComponents = route.jsxCustomComponentCount;
    let subtreeRawDomPrimitives = route.rawDomPrimitives.length;

    for (const cid of reachableIds) {
      const cp = profileById.get(cid);
      if (!cp) continue;
      if (cp.atomicTier === "TEMPLATE" && !templates.includes(cp.label)) {
        templates.push(cp.label);
      } else if (cp.atomicTier === "ORGANISM") {
        organisms.push(cp.label);
      } else if (cp.atomicTier === "MOLECULE") {
        molecules.push(cp.label);
      } else if (cp.atomicTier === "ATOM") {
        atoms.push(cp.label);
      } else if (cp.atomicTier === "UTILITY") {
        utilities.push(cp.label);
      }

      if (cp.usedInRoutes.length >= 2 || cp.rendersInDegree >= 2) {
        sharedComponentsUsed.push(cp.label);
      } else {
        routeExclusiveComponents.push(cp.label);
      }

      subtreeDomElements += cp.jsxDomElementCount;
      subtreeCustomComponents += cp.jsxCustomComponentCount;
      if (cp.atomicTier !== "ATOM") {
        subtreeRawDomPrimitives += cp.rawDomPrimitives.length;
      }
    }

    // Composition ratio measures how much of the route's UI is delegated to composed components vs raw inline primitives
    const totalBuildingBlocks =
      reachableIds.size +
      subtreeCustomComponents +
      Math.max(route.jsxDomElementCount, route.rawDomPrimitives.length);
    const compositionRatio =
      totalBuildingBlocks > 0
        ? Math.round(
            ((reachableIds.size + subtreeCustomComponents) /
              (totalBuildingBlocks + route.rawDomPrimitives.length)) *
              100
          ) / 100
        : 1;

    const routeSmells: RouteCompositionItem["routeSmells"] = [];
    if (route.jsxDomElementCount >= 25 && reachableIds.size <= 1) {
      routeSmells.push({
        code: "MONOLITHIC_ROUTE",
        severity: "WARN",
        message: `Route '${route.label}' inline-renders ${route.jsxDomElementCount} raw DOM elements with only ${reachableIds.size} composed child component(s); extract feature sections into Organisms/Molecules.`,
      });
    }
    if (
      routeProfiles.length >= 2 &&
      reachableIds.size > 0 &&
      sharedComponentsUsed.length === 0
    ) {
      routeSmells.push({
        code: "ISOLATED_ROUTE_VOCABULARY",
        severity: "INFO",
        message: `Route '${route.label}' shares 0 UI components with other routes (${routeExclusiveComponents.length} route-exclusive component(s)).`,
      });
    }
    if (subtreeRawDomPrimitives >= 5) {
      routeSmells.push({
        code: "BYPASSED_ATOMS",
        severity: "WARN",
        message: `Route '${route.label}' tree contains ${subtreeRawDomPrimitives} raw DOM primitive instance(s) (<button>, role="switch", <aside>, <dl>) that bypass shared Atoms.`,
      });
    }
    if (
      (organisms.length > 0 || molecules.length > 0) &&
      atoms.length === 0 &&
      subtreeDomElements >= 15
    ) {
      routeSmells.push({
        code: "MISSING_ATOM_LAYER",
        severity: "INFO",
        message: `Route '${route.label}' composes Organisms/Molecules (${[...organisms, ...molecules].join(", ")}) directly over raw DOM without any shared Atom primitives.`,
      });
    }

    routeComposition.push({
      routeId: route.entityId,
      routeLabel: route.label,
      filePath: route.filePath,
      frameworkConvention: route.conventionId ?? "route.entry",
      enclosingTemplates,
      tierBreakdown: {
        templates,
        organisms,
        molecules,
        atoms,
        utilities,
      },
      compositionTree,
      totalReachableComponents: reachableIds.size,
      sharedComponentsUsed,
      routeExclusiveComponents,
      inlineRawDomCount: route.jsxDomElementCount,
      compositionRatio,
      routeSmells,
    });
  }

  // -------------------------------------------------------------------------
  // 13b. Canonical Atom Ownership, Sibling Overlaps & Stateful UI Shapes
  // -------------------------------------------------------------------------
  const canonicalAtomsByTarget = resolveCanonicalAtomsByTarget(
    componentProfiles.map((p) => ({
      name: p.name,
      label: p.label,
      entityId: p.entityId,
      atomicTier: p.atomicTier,
      usageCount: p.usageCount,
      filePath: p.filePath,
      domTags: new Set(p.domTags),
      jsxDomElementCount: p.jsxDomElementCount,
    })),
    atomDefinitions
  );
  const canonicalAtomNameByTarget = new Map<string, string>();
  for (const [k, v] of canonicalAtomsByTarget.entries()) {
    canonicalAtomNameByTarget.set(k, v.name);
  }

  const uiShapesAudit = analyzeUiShapesAndSiblingOverlaps({
    components: componentProfiles.map((p) => ({
      entityId: p.entityId,
      name: p.name,
      label: p.label,
      filePath: p.filePath,
      lineNumber: p.lineNumber,
      atomicTier: p.atomicTier,
      usageCount: p.usageCount,
      bucket: combinedBucketByEntityId.get(p.entityId)!,
    })),
    canonicalAtomsByTarget,
    cssRulesByClass,
    tokenMaps,
  });

  // Absorb inner raw `<button>` primitives into detected Tabs/SegmentedControl shapes before Stage 14+15
  for (const p of componentProfiles) {
    const suppressed = uiShapesAudit.suppressedRawDomIndicesByEntity.get(p.entityId);
    if (suppressed && suppressed.size > 0) {
      p.rawDomPrimitives = p.rawDomPrimitives.filter((_, idx) => !suppressed.has(idx));
      p.atomicCandidates = Array.from(new Set(p.rawDomPrimitives.map((r) => r.atomicTarget)));
    }
    p.unextractedShapes = uiShapesAudit.unextractedShapesByEntity.get(p.entityId) ?? [];
    p.siblingAtomOverlaps = uiShapesAudit.siblingAtomOverlapsByEntity.get(p.entityId) ?? [];
  }

  const isCompAuthorizedForAtom = (p: ComponentDesignProfile, atomTarget: string): boolean => {
    if (
      isAuthorizedAtomOwner({
        componentName: p.label,
        atomicTier: p.atomicTier,
        atomTarget,
        jsxDomElementCount: p.jsxDomElementCount,
        jsxCustomComponentCount: p.jsxCustomComponentCount,
        canonicalAtomsByTarget: canonicalAtomNameByTarget,
      })
    ) {
      return true;
    }
    return false;
  };

  // -------------------------------------------------------------------------
  // 14. Atom adoption & consolidation (driven by the configurable / derived atom catalog)
  // -------------------------------------------------------------------------
  const sharedNamesFor = (def: AtomDefinition): Set<string> =>
    new Set(
      [def.name, `Shared${def.name}`, ...(def.sharedComponentNames ?? [])].map((n) =>
        n.toLowerCase()
      )
    );
  const sharedNamesByAtom = new Map<string, Set<string>>(
    atomDefinitions.map((d) => [d.name, sharedNamesFor(d)])
  );

  const existingSharedByAtom = new Map<
    string,
    { name: string; filePath: string; lineNumber?: number }
  >();
  const isUiLibraryPath = (p: string) =>
    /(?:^|\/)(?:ui|atoms|primitives|design-system|components)\//i.test(p);
  const sharedCandidates: Array<{ name: string; filePath: string; lineNumber?: number }> = [];
  for (const n of ctx.graph.nodes) {
    if (n.type !== "CONTRACT") continue;
    const ev = getPrimaryNodeEvidence(n);
    if (!ev.filePath || !scannedFiles.has(ev.filePath)) continue;
    sharedCandidates.push({
      name: cleanNodeDisplayLabel(n.name),
      filePath: ev.filePath,
      lineNumber: ev.lineNumber,
    });
  }
  for (const [tsPath, tsAudit] of scannedFiles.entries()) {
    for (const [, bucket] of tsAudit.functionsAndClasses.entries()) {
      if (!bucket.isExported || bucket.name === "__module__") continue;
      sharedCandidates.push({ name: bucket.name, filePath: tsPath, lineNumber: bucket.lineNumber });
    }
  }
  for (const def of atomDefinitions) {
    const names = sharedNamesByAtom.get(def.name)!;
    const hits = sharedCandidates.filter((c) => names.has(c.name.toLowerCase()));
    const best = hits.find((h) => isUiLibraryPath(h.filePath)) ?? hits[0];
    if (best) existingSharedByAtom.set(def.name, best);
  }

  const isOwnAtomImplementation = (compLabel: string, atomName: string): boolean =>
    sharedNamesByAtom.get(atomName)?.has(compLabel.toLowerCase()) ?? false;

  const minUnshared = resolved.mode === "adhere" ? 1 : config.atoms.minUnsharedInstances;
  const atomicConsolidation: AtomicConsolidationCandidate[] = [];
  /** atomName → raw instances not belonging to the atom's own implementation. */
  const rawInstancesByAtom = new Map<
    string,
    Array<{ componentName: string; filePath: string; lineNumber: number; snippet: string }>
  >();
  let totalAdopters = 0;
  let totalReportedRaw = 0;

  const exportedBucketCountByFile = new Map<string, number>();
  for (const [tsPath, tsAudit] of scannedFiles.entries()) {
    let count = 0;
    for (const [, bucket] of tsAudit.functionsAndClasses.entries()) {
      if (bucket.isExported && bucket.name !== "__module__") count++;
    }
    exportedBucketCountByFile.set(tsPath, count);
  }

  for (const def of atomDefinitions) {
    const names = sharedNamesByAtom.get(def.name)!;
    const existingShared = existingSharedByAtom.get(def.name);
    const isMultiExportSharedFile = Boolean(
      existingShared &&
        ((exportedBucketCountByFile.get(existingShared.filePath) ?? 0) > 1 ||
          (contractsByFile.get(existingShared.filePath)?.length ?? 0) > 1)
    );
    const raw: Array<{
      componentName: string;
      filePath: string;
      lineNumber: number;
      snippet: string;
    }> = [];
    let adopters = 0;
    for (const comp of componentProfiles) {
      const isSelfAtomComponent =
        (existingShared &&
          existingShared.filePath === comp.filePath &&
          existingShared.name.toLowerCase() === comp.label.toLowerCase()) ||
        (isOwnAtomImplementation(comp.label, def.name) &&
          (comp.atomicTier === "ATOM" || isUiLibraryPath(comp.filePath)));
      for (const rawDom of comp.rawDomPrimitives) {
        if (rawDom.atomicTarget !== def.name) continue;
        if (isCompAuthorizedForAtom(comp, def.name) || isSelfAtomComponent) continue;
        raw.push({
          componentName: comp.label,
          filePath: rawDom.filePath,
          lineNumber: rawDom.lineNumber,
          snippet: rawDom.snippet,
        });
      }
      for (const cs of comp.jsxCallSites) {
        const resolvedTarget = resolveTargetProfile(comp, cs.targetComponent);
        if (existingShared) {
          if (resolvedTarget && resolvedTarget.filePath === existingShared.filePath) {
            if (!isMultiExportSharedFile || names.has(resolvedTarget.label.toLowerCase())) {
              adopters++;
            }
            continue;
          }
          const rootIdent = cs.targetComponent.split(".")[0];
          const binding = scannedFiles.get(comp.filePath)?.importedBindings.get(rootIdent);
          if (binding) {
            const matchesImportedName =
              !isMultiExportSharedFile ||
              names.has(
                (binding.importedName &&
                binding.importedName !== "default" &&
                binding.importedName !== "*"
                  ? binding.importedName
                  : cs.targetComponent
                ).toLowerCase()
              );
            if (!matchesImportedName) continue;
            const targetFiles = resolveSpecifierToFiles(comp.filePath, binding.specifier);
            if (targetFiles.includes(existingShared.filePath)) {
              adopters++;
            } else {
              // Check barrel re-exports to existingShared.filePath when existingShared wasn't in `ctx.graph`
              const reachesShared = targetFiles.some((tf) => {
                const reList = scannedFiles.get(tf)?.reExports ?? [];
                return reList.some((re) =>
                  resolveSpecifierToFiles(tf, re.specifier).includes(existingShared.filePath)
                );
              });
              if (reachesShared) adopters++;
            }
          } else if (!resolvedTarget && names.has(cs.targetComponent.toLowerCase())) {
            adopters++;
          }
        } else if (names.has(cs.targetComponent.toLowerCase())) {
          adopters++;
        }
      }
    }
    rawInstancesByAtom.set(def.name, raw);
    const reportable = raw.length > 0 && (Boolean(existingShared) || raw.length >= minUnshared);
    if (!reportable) continue;

    totalAdopters += adopters;
    totalReportedRaw += raw.length;
    const distinctFiles = Array.from(new Set(raw.map((i) => i.filePath))).sort();
    const adoptionRate = existingShared
      ? Math.round((adopters / Math.max(1, adopters + raw.length)) * 100)
      : null;
    atomicConsolidation.push({
      atomName: def.name,
      description: def.description ?? `Raw DOM that should be a shared <${def.name}>.`,
      instanceCount: raw.length,
      adopterCount: adopters,
      adoptionRate,
      distinctFiles,
      ...(existingShared ? { existingSharedComponent: existingShared } : {}),
      instances: raw.slice(0, 15),
      consolidationGuidance: existingShared
        ? `Replace ${raw.length} raw ${def.name}-shaped element(s) across ${distinctFiles.length} file(s) with the existing shared <${existingShared.name}> (${existingShared.filePath}); ${adopters} call site(s) already use it.`
        : `Extract a shared <${def.name}> atom from ${raw.length} raw instance(s) across ${distinctFiles.length} file(s).`,
    });
  }
  atomicConsolidation.sort(
    (a, b) => b.instanceCount - a.instanceCount || a.atomName.localeCompare(b.atomName)
  );
  const reportedAtomNames = new Set(atomicConsolidation.map((a) => a.atomName));

  // -------------------------------------------------------------------------
  // 15. Stage 3 — Cross-Route & Component Alignment Audit (`bypassedAtoms`, `parallelTwins`, `callSiteOverrides`, `propApiDrift`, invariants, composability)
  // -------------------------------------------------------------------------
  const INVARIANT_RAW_HTML_TAGS = new Set([
    "button",
    "input",
    "select",
    "textarea",
    "dialog",
  ]);
  const bypassedAtoms: BypassedAtomFinding[] = [];
  for (const comp of componentProfiles) {
    for (const rawDom of comp.rawDomPrimitives) {
      if (!reportedAtomNames.has(rawDom.atomicTarget)) continue;
      if (isCompAuthorizedForAtom(comp, rawDom.atomicTarget)) continue;
      const existingShared = existingSharedByAtom.get(rawDom.atomicTarget);
      const isInvariantBypass =
        Boolean(existingShared) &&
        Boolean(rawDom.tagName && INVARIANT_RAW_HTML_TAGS.has(rawDom.tagName)) &&
        !rawDom.matchedByRoleOnly;
      bypassedAtoms.push({
        atomTarget: rawDom.atomicTarget,
        tier: isInvariantBypass ? "invariant" : "advisory",
        ...(rawDom.tagName ? { tagName: rawDom.tagName } : {}),
        ...(rawDom.matchedByRoleOnly !== undefined
          ? { matchedByRoleOnly: rawDom.matchedByRoleOnly }
          : {}),
        bypassingComponent: comp.label,
        bypassingTier: comp.atomicTier,
        filePath: rawDom.filePath,
        lineNumber: rawDom.lineNumber,
        snippet: rawDom.snippet,
        ...(existingShared ? { existingSharedComponent: existingShared.name } : {}),
        recommendation: isInvariantBypass
          ? `Replace raw ${rawDom.tagOrRole} in ${comp.label} with existing shared <${existingShared!.name} /> (${existingShared!.filePath}).`
          : existingShared
            ? `Advisory: ${rawDom.tagOrRole} in ${comp.label} matches shared <${existingShared.name} /> (${existingShared.filePath}) by ARIA role or semantic tag; compose <${existingShared.name} /> if appropriate, or keep semantic HTML / ARIA intact.`
            : `Advisory: ${rawDom.tagOrRole} in ${comp.label} is a candidate for a shared <${rawDom.atomicTarget} /> Atom if reused across views (keep semantic HTML / ARIA intact).`,
      });
    }
  }

  // Detect `parallelTwins`: components that share a name concept (`SubmitButton` / `NavButton` / `ActionBtn`
  // → "button") AND a similar signature (props ∪ DOM tags ∪ tokens). Concepts are derived from names, not a preset list.
  const BOILERPLATE_PROP_NAMES = new Set([
    "children",
    "className",
    "style",
    "ref",
    "key",
    "id",
  ]);
  const conceptOfLabel = (label: string): { concept: string; display: string } | null => {
    const words = label.replace(/Tw$/, "").match(/[A-Z]+(?![a-z])|[A-Z][a-z0-9]*|[a-z][a-z0-9]*/g);
    if (!words || words.length === 0) return null;
    const rawLast = words[words.length - 1];
    const cap = rawLast[0].toUpperCase() + rawLast.slice(1);
    const normalized = config.concepts.abbreviations[cap] ?? cap;
    return { concept: normalized.toLowerCase(), display: normalized };
  };
  const signatureOf = (p: ComponentDesignProfile): Set<string> => {
    const sig = new Set<string>();
    const bridged = new Set(p.bridgedTokensConsumed);
    for (const prop of p.propContract) {
      if (!BOILERPLATE_PROP_NAMES.has(prop.name)) sig.add(`prop:${prop.name}`);
    }
    for (const t of p.domTags) sig.add(`tag:${t}`);
    for (const t of p.tokensConsumed) {
      if (!bridged.has(t)) sig.add(`tok:${t}`);
    }
    return sig;
  };
  const jaccard = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 && b.size === 0) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return inter / (a.size + b.size - inter);
  };

  const parallelTwins: ParallelTwinGroup[] = [];
  const profilesByConcept = new Map<string, { display: string; profiles: ComponentDesignProfile[] }>();
  for (const p of componentProfiles) {
    if (p.atomicTier === "ROUTE" || p.atomicTier === "TEMPLATE" || p.atomicTier === "UTILITY") continue;
    if (p.jsxDomElementCount === 0 && p.rawDomPrimitives.length === 0) continue;
    const c = conceptOfLabel(p.label);
    if (!c) continue;
    let bucket = profilesByConcept.get(c.concept);
    if (!bucket) {
      bucket = { display: c.display, profiles: [] };
      profilesByConcept.set(c.concept, bucket);
    }
    bucket.profiles.push(p);
  }

  for (const [concept, { display, profiles }] of [...profilesByConcept.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    if (profiles.length < config.concepts.minGroupSize) continue;
    const memberIds = new Set(profiles.map((m) => m.entityId));
    // Exclude only trivial direct wrappers (single-child passthroughs), keeping sibling organisms
    // that happen to compose a shared atom sharing the concept suffix (e.g. multiple *Drawers using <Drawer>).
    const nonTrivial = profiles.filter((p) => {
      const composesSibling = [...(rendersChildrenById.get(p.entityId) ?? [])].some(
        (cid) => memberIds.has(cid) && cid !== p.entityId
      );
      if (!composesSibling) return true;
      return !(p.jsxDomElementCount <= 2 && p.rendersOutDegree === 1);
    });
    if (nonTrivial.length < config.concepts.minGroupSize) continue;

    const sigs = nonTrivial.map(signatureOf);
    let simSum = 0;
    let simPairs = 0;
    for (let i = 0; i < sigs.length; i++) {
      for (let j = i + 1; j < sigs.length; j++) {
        simSum += jaccard(sigs[i], sigs[j]);
        simPairs++;
      }
    }
    const similarity = simPairs > 0 ? Math.round((simSum / simPairs) * 100) / 100 : 0;
    if (similarity < config.concepts.minSimilarity) continue;

    // Proposed unified prop API from observed prop vocabularies
    const propAgg = new Map<
      string,
      { types: Map<string, number>; usedBy: number; requiredEverywhere: boolean; variants: Set<string> }
    >();
    for (const m of nonTrivial) {
      for (const prop of m.propContract) {
        if (BOILERPLATE_PROP_NAMES.has(prop.name)) continue;
        let agg = propAgg.get(prop.name);
        if (!agg) {
          agg = { types: new Map(), usedBy: 0, requiredEverywhere: true, variants: new Set() };
          propAgg.set(prop.name, agg);
        }
        agg.usedBy++;
        agg.types.set(prop.type, (agg.types.get(prop.type) ?? 0) + 1);
        if (!prop.required) agg.requiredEverywhere = false;
        for (const v of prop.variants ?? []) agg.variants.add(v);
      }
    }
    const observedVariants: Record<string, string[]> = {};
    for (const [name, agg] of propAgg) {
      if (agg.variants.size > 0) observedVariants[name] = [...agg.variants].sort();
    }
    for (const m of nonTrivial) {
      for (const [axis, values] of Object.entries(m.variantAxes)) {
        observedVariants[axis] = [...new Set([...(observedVariants[axis] ?? []), ...values])].sort();
      }
    }
    const proposedProps = [...propAgg.entries()]
      .map(([name, agg]) => ({
        name,
        type: [...agg.types.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
        usedBy: agg.usedBy,
        required: agg.requiredEverywhere && agg.usedBy === nonTrivial.length,
      }))
      .sort((a, b) => b.usedBy - a.usedBy || a.name.localeCompare(b.name));

    const sharedSignals = [
      ...[...sigs[0]].filter((x) => sigs.every((s2) => s2.has(x))),
    ].slice(0, 6);
    const existingShared = [...existingSharedByAtom.values()].find(
      (e) => e.name.toLowerCase() === concept
    );
    const topProps = proposedProps
      .slice(0, 6)
      .map((p) => `${p.name}${p.required ? "" : "?"}`)
      .join(", ");
    const styleVectorDeltas: ParallelTwinGroup["styleVectorDeltas"] = [];
    for (let i = 0; i < nonTrivial.length; i++) {
      for (let j = i + 1; j < nonTrivial.length; j++) {
        const left = nonTrivial[i]!;
        const right = nonTrivial[j]!;
        const deltas = computeStyleVectorDeltas(left.styleVector, right.styleVector);
        if (deltas.length > 0) {
          styleVectorDeltas.push({
            leftLabel: left.label,
            rightLabel: right.label,
            deltas,
          });
        }
      }
    }

    parallelTwins.push({
      concept: `${display} family`,
      components: nonTrivial.map((p) => ({
        entityId: p.entityId,
        label: p.label,
        atomicTier: p.atomicTier,
        filePath: p.filePath,
        lineNumber: p.lineNumber,
      })),
      sharedSignals: sharedSignals.length > 0 ? sharedSignals : ["shared naming concept"],
      similarity,
      proposedProps,
      observedVariants,
      ...(styleVectorDeltas.length > 0 ? { styleVectorDeltas } : {}),
      recommendation: existingShared
        ? `Fold ${nonTrivial.map((p) => p.label).join(", ")} into the existing <${existingShared.name}> (${existingShared.filePath}) as variants${topProps ? ` (observed props: ${topProps})` : ""}.`
        : `Merge ${nonTrivial.map((p) => p.label).join(", ")} into a single <${display}> with variants${topProps ? `; proposed props { ${topProps} }` : ""}.`,
    });
  }

  // Detect `callSiteOverrides` where a parent injects `style={{}}` or arbitrary Tailwind `[Npx]` onto a `<ChildComponent />`
  const callSiteOverrides: CallSiteOverrideFinding[] = [];
  for (const comp of componentProfiles) {
    for (const cs of comp.jsxCallSites) {
      if (
        !cs.hasInlineStyleOverride &&
        cs.arbitraryTailwindOverrides.length === 0
      ) {
        continue;
      }
      const overrideKind: CallSiteOverrideFinding["overrideKind"] =
        cs.hasInlineStyleOverride && cs.arbitraryTailwindOverrides.length > 0
          ? "both"
          : cs.hasInlineStyleOverride
            ? "inline-style"
            : "arbitrary-tailwind";
      const details: string[] = [];
      if (cs.inlineStyleProps.length > 0) {
        details.push(`style={{ ${cs.inlineStyleProps.join(", ")} }}`);
      }
      if (cs.arbitraryTailwindOverrides.length > 0) {
        details.push(
          `className arbitrary: ${cs.arbitraryTailwindOverrides.join(", ")}`
        );
      }
      callSiteOverrides.push({
        parentComponent: comp.label,
        childComponent: cs.targetComponent,
        filePath: cs.filePath,
        lineNumber: cs.lineNumber,
        snippet: cs.snippet,
        overrideKind,
        details,
      });
    }
  }

  // Detect `propApiDrift`: configured synonym families plus spelling drift derived from the repo's own prop vocabulary
  const formatDisambiguatedComponentName = (prof: ComponentDesignProfile): string =>
    (profilesByLabelAll.get(prof.label)?.length ?? 0) > 1
      ? `${prof.label} (${prof.filePath})`
      : prof.label;

  const propUsers = new Map<string, Set<string>>();
  for (const comp of componentProfiles) {
    const compKey = formatDisambiguatedComponentName(comp);
    for (const prop of comp.propContract) {
      let set = propUsers.get(prop.name);
      if (!set) {
        set = new Set();
        propUsers.set(prop.name, set);
      }
      set.add(compKey);
    }
    for (const cs of comp.jsxCallSites) {
      const resolvedTarget = resolveTargetProfile(comp, cs.targetComponent);
      const rootIdent = cs.targetComponent.split(".")[0];
      const binding = scannedFiles.get(comp.filePath)?.importedBindings.get(rootIdent);
      if (binding && !resolvedTarget) {
        // If imported from an external npm package (not resolved to any in-repo file), skip attributing external prop APIs
        const targetFiles = resolveSpecifierToFiles(comp.filePath, binding.specifier);
        if (targetFiles.length === 0) continue;
      }
      const targetKey = resolvedTarget
        ? formatDisambiguatedComponentName(resolvedTarget)
        : cs.targetComponent;
      for (const pName of cs.passedProps) {
        let set = propUsers.get(pName);
        if (!set) {
          set = new Set();
          propUsers.set(pName, set);
        }
        set.add(targetKey);
      }
    }
  }

  const propApiDrift: PropApiDriftGroup[] = [];
  const coveredByFamily = new Set<string>();
  for (const family of config.propFamilies) {
    const variants = family.propNames
      .filter((n) => propUsers.has(n))
      .map((propName) => ({ propName, components: [...propUsers.get(propName)!].sort() }));
    if (variants.length >= 2) {
      for (const v of variants) coveredByFamily.add(v.propName);
      propApiDrift.push({
        semanticRole: family.semanticRole,
        variants,
        canonicalRecommendation:
          family.canonicalRecommendation ??
          `Standardize on one spelling (most used: ${[...variants].sort((a, b) => b.components.length - a.components.length)[0].propName}).`,
      });
    }
  }
  const propStem = (name: string): string => {
    const handle = name.match(/^handle([A-Z].*)$/);
    const n = handle ? `on${handle[1]}` : name;
    // `isOpen` ≡ `open`, but `hasData` is a different concept than `data`: only `is*` is a spelling variant.
    const bool = n.match(/^is([A-Z].*)$/);
    const stem = bool ? bool[1][0].toLowerCase() + bool[1].slice(1) : n;
    return stem;
  };
  const stemGroups = new Map<string, string[]>();
  for (const name of propUsers.keys()) {
    if (coveredByFamily.has(name) || BOILERPLATE_PROP_NAMES.has(name)) continue;
    const stem = propStem(name);
    let list = stemGroups.get(stem);
    if (!list) {
      list = [];
      stemGroups.set(stem, list);
    }
    list.push(name);
  }
  for (const [stem, names] of [...stemGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (names.length < 2) continue;
    const variants = names
      .map((propName) => ({ propName, components: [...propUsers.get(propName)!].sort() }))
      .sort((a, b) => b.components.length - a.components.length || a.propName.localeCompare(b.propName));
    propApiDrift.push({
      semanticRole: `Prop spelling drift: "${stem}"`,
      variants,
      canonicalRecommendation: `Standardize on the most-used spelling (${variants[0].propName}, ${variants[0].components.length} component(s)).`,
    });
  }

  // Prop-literal invariants: raw color literals passed to design-token-like props
  const invariantViolations: InvariantViolation[] = componentProfiles.flatMap(
    (c) => c.invariantViolations
  );

  // Composability: drop-in atoms/molecules must not carry hidden margins, fixed widths, or data-layer imports
  const cssDeclsByClass = new Map<
    string,
    Array<{ prop: string; value: string; filePath: string; lineNumber: number }>
  >();
  for (const rule of allStyleRules) {
    for (const cls of rule.classesInSelector) {
      let list = cssDeclsByClass.get(cls);
      if (!list) {
        list = [];
        cssDeclsByClass.set(cls, list);
      }
      for (const d of rule.declarations) {
        list.push({ prop: d.prop, value: d.value, filePath: rule.filePath, lineNumber: d.lineNumber });
      }
    }
  }
  const forbiddenImports = config.composability.forbiddenImports;
  const isZeroLike = (v: string) => /^(?:0|0px|0rem|0em|auto|inherit|initial|unset)$/i.test(v.trim());
  const isExtrinsicFixedWidthValue = (raw: string): boolean => {
    const parsed = parseCssLengthToPx(raw.trim());
    return parsed !== null && parsed.px >= 96;
  };
  const composabilityIssues: ComposabilityIssue[] = [];
  for (const comp of componentProfiles) {
    if (comp.atomicTier !== "ATOM" && comp.atomicTier !== "MOLECULE") continue;
    const facts = compositionFactsById.get(comp.entityId);
    if (!facts) continue;
    const issues: ComposabilityIssue[] = [];
    const root = facts.root;
    if (root) {
      const classTokens = root.classes.split(/\s+/).filter(Boolean);
      if (config.composability.flagRootMargin) {
        const marginClass = classTokens.find((t) => {
          const base = t.split(":").pop() ?? t;
          return /^-?m[trblxy]?-(?!0$|px$)/.test(base) && !/^m[trblxy]?-0$/.test(base);
        });
        const marginStyle = Object.entries(root.styleProps).find(
          ([k, v]) => /^margin/.test(k) && !isZeroLike(v)
        );
        const marginCss = classTokens
          .flatMap((t) => cssDeclsByClass.get(t) ?? [])
          .find((d) => /^margin/.test(d.prop) && !isZeroLike(d.value));
        if (marginClass || marginStyle || marginCss) {
          issues.push({
            kind: "root-margin",
            component: comp.label,
            detail: marginClass
              ? `root <${root.tag}> carries margin utility \`${marginClass}\``
              : marginStyle
                ? `root <${root.tag}> sets inline ${marginStyle[0]}: ${marginStyle[1]}`
                : `root <${root.tag}> class has CSS ${marginCss!.prop}: ${marginCss!.value}`,
            filePath: marginCss && !marginClass && !marginStyle ? marginCss.filePath : comp.filePath,
            lineNumber: marginCss && !marginClass && !marginStyle ? marginCss.lineNumber : root.lineNumber,
            snippet: root.snippet,
          });
        }
      }
      if (config.composability.flagFixedWidth) {
        const rootDecls = classTokens.flatMap((t) => cssDeclsByClass.get(t) ?? []);
        const isFloatingRoot = rootDecls.some(
          (d) => d.prop === "position" && /^(?:absolute|fixed)$/i.test(d.value.trim())
        );
        const widthClass = classTokens.find((t) => {
          const base = t.split(":").pop() ?? t;
          const bracketMatch = base.match(/^(?:min-|max-)?w-\[(\d+(?:\.\d+)?(?:px|rem|em))\]$/);
          if (bracketMatch) return isExtrinsicFixedWidthValue(bracketMatch[1]);
          const numeric = base.match(/^w-(\d+)$/);
          return numeric !== null && Number(numeric[1]) >= 24;
        });
        const widthStyle = Object.entries(root.styleProps).find(
          ([k, v]) => /^(?:width|minWidth)$/.test(k) && isExtrinsicFixedWidthValue(v)
        );
        const widthCss = isFloatingRoot
          ? undefined
          : rootDecls.find(
              (d) => /^(?:width|min-width)$/.test(d.prop) && isExtrinsicFixedWidthValue(d.value)
            );
        if (widthClass || widthStyle || widthCss) {
          issues.push({
            kind: "fixed-width",
            component: comp.label,
            detail: widthClass
              ? `root <${root.tag}> has fixed width \`${widthClass}\``
              : widthStyle
                ? `root <${root.tag}> sets inline ${widthStyle[0]}: ${widthStyle[1]}`
                : `root <${root.tag}> class has CSS ${widthCss!.prop}: ${widthCss!.value}`,
            filePath: widthCss && !widthClass && !widthStyle ? widthCss.filePath : comp.filePath,
            lineNumber: widthCss && !widthClass && !widthStyle ? widthCss.lineNumber : root.lineNumber,
            snippet: root.snippet,
          });
        }
      }
    }
    if (comp.atomicTier === "ATOM") {
      for (const spec of facts.imports) {
        const hit = forbiddenImports.find((f) => spec === f || spec.startsWith(`${f}/`));
        if (hit) {
          issues.push({
            kind: "forbidden-import",
            component: comp.label,
            detail: `atom imports \`${spec}\` (binds a primitive to a router / data layer)`,
            filePath: comp.filePath,
            lineNumber: comp.lineNumber ?? 1,
          });
        }
      }
    }
    comp.composabilityIssues = issues;
    composabilityIssues.push(...issues);
  }

  const siblingAtomOverlaps = uiShapesAudit.allSiblingAtomOverlaps;
  const nestedInteractive = componentProfiles.flatMap((p) => p.nestedInteractive);
  const unextractedShapes = uiShapesAudit.allUnextractedShapes;

  const typographyAudit = analyzeTypographyAndContextualOverrides({
    styleRules: allStyleRules,
    tailwindGroups: allTailwindTypographyGroups,
    tokenMaps,
  });

  const undefinedCssClasses: UndefinedCssClassDiagnostic[] = [
    ...undefinedCssByClassName.entries(),
  ]
    .map(([className, occurrences]) => ({
      className,
      occurrenceCount: occurrences.length,
      occurrences,
    }))
    .sort(
      (a, b) =>
        b.occurrenceCount - a.occurrenceCount || a.className.localeCompare(b.className)
    );

  const alignmentAudit: AlignmentAuditSection = {
    bypassedAtoms,
    siblingAtomOverlaps,
    nestedInteractive,
    unextractedShapes,
    parallelTwins,
    callSiteOverrides,
    propApiDrift,
    invariantViolations,
    composabilityIssues,
  };

  // -------------------------------------------------------------------------
  // 16. Stage 4 — Structural DRY Audit (`structuralJsxClones` via Normalized JSX Skeleton Fingerprints)
  // -------------------------------------------------------------------------
  const skeletonsByHash = new Map<
    string,
    Array<JsxSkeletonOccurrence & { componentName: string }>
  >();

  for (const comp of componentProfiles) {
    if (comp.atomicTier === "ATOM") continue;
    const seenLineInComp = new Set<string>();
    for (const sk of comp.jsxSkeletons) {
      const locKey = `${sk.filePath}:${sk.lineNumber}:${sk.skeletonHash}`;
      if (seenLineInComp.has(locKey)) continue;
      seenLineInComp.add(locKey);

      let list = skeletonsByHash.get(sk.skeletonHash);
      if (!list) {
        list = [];
        skeletonsByHash.set(sk.skeletonHash, list);
      }
      if (
        !list.some(
          (item) =>
            item.filePath === sk.filePath && item.lineNumber === sk.lineNumber
        )
      ) {
        list.push({
          ...sk,
          componentName: comp.label,
        });
      }
    }
  }

  const rawCloneGroups: Array<
    StructuralJsxCloneGroup & { canonicalSignature: string }
  > = [];

  for (const [skeletonHash, occs] of skeletonsByHash.entries()) {
    const distinctFiles = new Set(occs.map((o) => o.filePath));
    const distinctComponents = new Set(occs.map((o) => o.componentName));
    // Report when a non-trivial JSX skeleton is duplicated across >= 2 files/components, or >= 3 times total
    if (
      distinctFiles.size >= 2 ||
      distinctComponents.size >= 2 ||
      occs.length >= 3
    ) {
      const sample = occs[0];
      const suggested = inferSuggestedComponentName(
        sample.rootTag,
        sample.canonicalSignature,
        sample.elementCount
      );
      rawCloneGroups.push({
        skeletonHash,
        skeletonShape: sample.skeletonShape,
        canonicalSignature: sample.canonicalSignature,
        elementCount: sample.elementCount,
        occurrenceCount: occs.length,
        distinctFileCount: distinctFiles.size,
        suggestedTier: suggested.tier,
        suggestedComponentName: suggested.name,
        nameConfidence: suggested.confidence,
        compositional: sample.customCount >= 3,
        occurrences: occs.slice(0, 12).map((o) => ({
          componentName: o.componentName,
          filePath: o.filePath,
          lineNumber: o.lineNumber,
          snippet: o.snippet,
        })),
      });
    }
  }

  // Sort largest/most-duplicated clones first and suppress child sub-skeletons already covered by an enclosing parent clone
  rawCloneGroups.sort(
    (a, b) =>
      b.distinctFileCount - a.distinctFileCount ||
      b.occurrenceCount - a.occurrenceCount ||
      b.elementCount - a.elementCount
  );

  const structuralJsxClones: StructuralJsxCloneGroup[] = [];
  for (const candidate of rawCloneGroups) {
    const isSubtreeOfExisting = structuralJsxClones.some((accepted) => {
      const accWithSig = rawCloneGroups.find(
        (r) => r.skeletonHash === accepted.skeletonHash
      );
      return (
        accWithSig &&
        accWithSig.canonicalSignature !== candidate.canonicalSignature &&
        accWithSig.canonicalSignature.includes(candidate.canonicalSignature) &&
        accepted.occurrenceCount >= candidate.occurrenceCount
      );
    });
    if (!isSubtreeOfExisting) {
      const { canonicalSignature: _unused, ...cleanGroup } = candidate;
      structuralJsxClones.push(cleanGroup);
    }
  }

  const dryAudit: DryAuditSection = {
    structuralJsxClones,
    atomicConsolidation,
    duplicateCssTokens: duplicateTokens,
  };

  // -------------------------------------------------------------------------
  // 17. Stage 5 — Measured pillars, bottom-up token derivation & Paved-Road Blueprint
  // -------------------------------------------------------------------------
  let arbitraryTailwindCount = 0;
  let magicSpacingCount = 0;
  let primitiveScaleSkipCount = 0;
  let inlineStyleLiteralCount = 0;
  let canvasCssSlotCount = 0;
  let canvasTsConstSlotCount = 0;
  let canvasLiteralSlotCount = 0;
  let rawDomPrimitiveCount = 0;
  const conventionBreakdown: Record<StylingConvention, number> = {
    "css-classes": 0,
    "css-modules": 0,
    "css-in-js": 0,
    tailwind: 0,
    "inline-style": 0,
    "pixi-canvas": 0,
  };

  for (const comp of componentProfiles) {
    for (const conv of comp.stylingConventions) {
      conventionBreakdown[conv] = (conventionBreakdown[conv] ?? 0) + 1;
    }
    arbitraryTailwindCount += comp.arbitraryTailwind.length;
    magicSpacingCount += comp.magicSpacingUtilities.length;
    primitiveScaleSkipCount += comp.primitiveScaleSkips.length;
    inlineStyleLiteralCount += comp.inlineStyleLiterals.length;
    canvasCssSlotCount += comp.canvasProvenance.cssCount;
    canvasTsConstSlotCount += comp.canvasProvenance.tsConstCount;
    canvasLiteralSlotCount += comp.canvasProvenance.literalCount;
    rawDomPrimitiveCount += comp.rawDomPrimitives.length;
  }

  // 17a. Bottom-up derivation: every hardcoded color / length literal, clustered into candidate tokens
  const literalPool: LiteralValueOccurrence[] = [];
  for (const sheet of parsedCssList) literalPool.push(...sheet.literals);
  for (const scanned of scannedFiles.values()) {
    for (const bucket of scanned.functionsAndClasses.values()) {
      literalPool.push(...bucket.literalValues);
      for (const lit of bucket.inlineStyleLiterals) {
        const colors = extractColorLiterals(lit.value);
        const lengths = colors.length === 0 ? extractLengthLiterals(lit.value) : [];
        for (const c of colors) {
          literalPool.push({
            kind: "color",
            value: c,
            surface: "inline-style",
            context: lit.property,
            filePath: lit.filePath,
            lineNumber: lit.lineNumber,
            snippet: lit.snippet,
          });
        }
        for (const l of lengths) {
          literalPool.push({
            kind: "length",
            value: l,
            surface: "inline-style",
            context: lit.property,
            filePath: lit.filePath,
            lineNumber: lit.lineNumber,
            snippet: lit.snippet,
          });
        }
      }
    }
  }
  const rootDeclMap = new Map<string, CssTokenDeclaration>();
  const emptyDeclMap = new Map<string, CssTokenDeclaration>();
  for (const d of allTokenDecls) {
    if (d.scope === "global" && d.themeContext === "root") {
      rootDeclMap.set(d.name, d);
    }
  }
  const resolvedTokenValues: ResolvedTokenValue[] = [];
  for (const d of rootDeclMap.values()) {
    const value = substituteVars(d.value, emptyDeclMap, rootDeclMap);
    if (value !== null && value !== "") {
      resolvedTokenValues.push({ name: d.name, value: normalizeBareHsl(value) });
    }
  }
  const derivedTokens = clusterLiteralValues(literalPool, resolvedTokenValues, config.clustering);

  // 17b. Measured pillars (ratios with evidence), computed globally and per package
  const BOILERPLATE_LIT_SURFACES = new Set(["tailwind-arbitrary"]);
  const computeMeasures = (
    profiles: ComponentDesignProfile[],
    includeStylesheetLiterals: boolean
  ): AgentExtendabilityMeasures => {
    const labels = new Set(profiles.map((p) => p.label));

    let hardcoded = 0;
    let tokenized = 0;
    for (const p of profiles) {
      hardcoded +=
        p.arbitraryTailwind.length +
        p.magicSpacingUtilities.length +
        p.primitiveScaleSkips.length +
        p.inlineStyleLiterals.length +
        p.canvasProvenance.literalCount +
        p.literalValues.filter((l) => !BOILERPLATE_LIT_SURFACES.has(l.surface)).length;
      const directTokenCount = p.tokensConsumed.length - p.bridgedTokensConsumed.length;
      tokenized +=
        directTokenCount + p.tailwindUtilityCount + p.canvasProvenance.cssCount;
    }
    if (includeStylesheetLiterals) {
      hardcoded += parsedCssList.reduce((n, sheet) => n + sheet.literals.length, 0);
    }
    const tokenAdherence =
      tokenized + hardcoded > 0 ? Math.round((tokenized / (tokenized + hardcoded)) * 100) : null;

    let adopters = 0;
    let raw = 0;
    for (const def of atomDefinitions) {
      if (!reportedAtomNames.has(def.name)) continue;
      const names = sharedNamesByAtom.get(def.name)!;
      for (const p of profiles) {
        for (const r of p.rawDomPrimitives) {
          if (r.atomicTarget === def.name && !isOwnAtomImplementation(p.label, def.name)) raw++;
        }
        for (const cs of p.jsxCallSites) {
          if (names.has(cs.targetComponent.toLowerCase())) adopters++;
        }
      }
    }
    const atomAdoption = adopters + raw > 0 ? Math.round((adopters / (adopters + raw)) * 100) : null;

    const participating = new Set<string>();
    for (const g of structuralJsxClones) {
      for (const o of g.occurrences) if (labels.has(o.componentName)) participating.add(o.componentName);
    }
    for (const t of parallelTwins) {
      for (const c of t.components) if (labels.has(c.label)) participating.add(c.label);
    }
    const dryness =
      profiles.length > 0
        ? Math.max(0, 100 - Math.round((participating.size / profiles.length) * 100))
        : null;

    const totalCallSites = profiles.reduce((n, p) => n + p.jsxCallSites.length, 0);
    const overrides =
      callSiteOverrides.filter((o) => labels.has(o.parentComponent)).length +
      invariantViolations.filter((v) => labels.has(v.parentComponent)).length;
    const encapsulation =
      totalCallSites > 0
        ? Math.max(0, 100 - Math.round((overrides / totalCallSites) * 100))
        : null;

    return { tokenAdherence, atomAdoption, dryness, encapsulation };
  };

  const MEASURE_LABELS: Record<keyof AgentExtendabilityMeasures, string> = {
    tokenAdherence: "Token usage",
    atomAdoption: "Shared component reuse",
    dryness: "No duplicate UI",
    encapsulation: "Clean component props",
  };

  const summarizeMeasures = (
    measures: AgentExtendabilityMeasures
  ): { score: number | null; grade: AgentExtendabilitySection["grade"]; notes: string[] } => {
    const entries = Object.entries(measures) as Array<[keyof AgentExtendabilityMeasures, number | null]>;
    const evidenced = entries.filter(([, v]) => v !== null) as Array<[string, number]>;
    const notes = entries
      .filter(([, v]) => v === null)
      .map(([k]) => `${MEASURE_LABELS[k] ?? k}: not applicable in this package (not scored)`);
    if (evidenced.length < 2) {
      notes.unshift("Fewer than two pillars have evidence; no overall grade is assigned.");
      return { score: null, grade: "N/A", notes };
    }
    const score = Math.round(evidenced.reduce((n, [, v]) => n + v, 0) / evidenced.length);
    const grade = score >= 90 ? "A" : score >= 80 ? "B" : score >= 65 ? "C" : score >= 50 ? "D" : "F";
    return { score, grade, notes };
  };

  const globalMeasures = computeMeasures(componentProfiles, true);
  const globalSummary = summarizeMeasures(globalMeasures);
  const overallExtendabilityScore = globalSummary.score;
  const extendabilityGrade = globalSummary.grade;

  const allSemanticAndCompTokens = [
    ...semanticTokens,
    ...componentTokens,
  ].sort();
  const canonicalTokensByRole = {
    surfaces: allSemanticAndCompTokens
      .filter((t) => /surface|fill|bg|background|board|canvas|card|popover/i.test(t))
      .slice(0, 12),
    text: allSemanticAndCompTokens
      .filter((t) => /text|fg|foreground|label|heading/i.test(t))
      .slice(0, 12),
    borders: allSemanticAndCompTokens
      .filter((t) => /border|stroke|divider|outline|ring/i.test(t))
      .slice(0, 12),
    accents: allSemanticAndCompTokens
      .filter((t) => /accent|brand|primary|highlight|focus/i.test(t))
      .slice(0, 10),
    states: allSemanticAndCompTokens
      .filter((t) => /state|added|modified|removed|active|status|success|warning|danger|destructive/i.test(t))
      .slice(0, 12),
  };

  const reusableBuildingBlocks = [...componentProfiles]
    .filter(
      (c) =>
        c.atomicTier === "ATOM" ||
        c.atomicTier === "MOLECULE" ||
        c.atomicTier === "ORGANISM"
    )
    .sort(
      (a, b) =>
        b.rendersInDegree - a.rendersInDegree ||
        b.usedInRoutes.length - a.usedInRoutes.length ||
        a.label.localeCompare(b.label)
    )
    .slice(0, 12)
    .map((c) => {
      const propsStr =
        c.propContract.length > 0
          ? `{ ${c.propContract
              .slice(0, 5)
              .map((p) => `${p.name}${p.required ? "" : "?"}`)
              .join(", ")}${c.propContract.length > 5 ? ", ..." : ""} }`
          : "";
      return {
        entityId: c.entityId,
        label: c.label,
        atomicTier: c.atomicTier,
        filePath: c.filePath,
        rendersInDegree: c.rendersInDegree,
        propSignature: `<${c.label}${propsStr ? ` ${propsStr}` : ""} />`,
      };
    });

  const missingPrimitivesToExtract: string[] = [];
  for (const ac of atomicConsolidation.slice(0, 5)) {
    missingPrimitivesToExtract.push(
      ac.existingSharedComponent
        ? `Adopt shared <${ac.atomName}> (${ac.instanceCount} raw instances across ${ac.distinctFiles.length} files, ${ac.adoptionRate ?? 0}% adopted): ${ac.consolidationGuidance}`
        : `Extract shared <${ac.atomName}> Atom (${ac.instanceCount} raw DOM instances across ${ac.distinctFiles.length} files): ${ac.consolidationGuidance}`
    );
  }
  for (const clone of structuralJsxClones.slice(0, 3)) {
    const item = `Extract <${clone.suggestedComponentName}> (${clone.suggestedTier}${clone.nameConfidence === "low" ? ", rename needed" : ""}) from ${clone.occurrenceCount}x duplicated ${clone.compositional ? "component composition" : "JSX skeleton"} '${clone.skeletonShape}' across ${clone.distinctFileCount} file(s).`;
    if (!missingPrimitivesToExtract.includes(item)) {
      missingPrimitivesToExtract.push(item);
    }
  }
  for (const twin of parallelTwins.slice(0, 2)) {
    missingPrimitivesToExtract.push(
      `Align parallel ${twin.concept} components (${twin.components.map((c) => c.label).join(", ")}): ${twin.recommendation}`
    );
  }
  for (const dt of derivedTokens.slice(0, 3)) {
    missingPrimitivesToExtract.push(
      `${dt.recommendation} (${dt.members.length} distinct value(s), e.g. ${dt.members.slice(0, 3).map((m) => m.value).join(", ")}).`
    );
  }

  const sharedAtomNames = [...existingSharedByAtom.values()].map((e) => e.name);
  const primitiveExamples = [...primitiveColorTokenNames].sort().slice(0, 3);
  const propDriftPicks = propApiDrift
    .slice(0, 3)
    .map((g) => g.variants[0]?.propName ?? g.canonicalRecommendation);

  const agentExtendability: AgentExtendabilitySection = {
    overallScore: overallExtendabilityScore,
    grade: extendabilityGrade,
    evidenceNotes: globalSummary.notes,
    measures: globalMeasures,
    pavedRoadBlueprint: {
      canonicalTokensByRole,
      reusableBuildingBlocks,
      missingPrimitivesToExtract,
      extensionRules: [
        `1. LAYER COMPOSITION: Compose Routes from Templates -> Organisms -> Molecules -> Atoms. Do not inline raw DOM that an existing shared atom already covers${sharedAtomNames.length > 0 ? ` (${[...new Set(sharedAtomNames)].slice(0, 6).map((n) => `<${n}>`).join(", ")})` : ""}.`,
        `2. TOKEN DISCIPLINE: Consume semantic/component tokens from \`canonicalTokensByRole\`.${primitiveExamples.length > 0 ? ` Never reference primitive tokens directly in components (e.g. ${primitiveExamples.join(", ")}).` : ""} Do not introduce raw color/length literals; reuse an existing token or the nearest \`derivedTokens\` proposal.`,
        "3. ENCAPSULATION: Never inject inline `style={{ ... }}`, arbitrary Tailwind `[Npx]` overrides, or raw color literals onto a child `<Component />` call site; expose semantic `variant` or `size` props on the child instead.",
        propDriftPicks.length > 0
          ? `4. PROP CONSISTENCY: Reuse the repo's dominant prop spellings (${propDriftPicks.join(", ")}) rather than introducing synonyms.`
          : "4. PROP CONSISTENCY: Reuse existing prop names for the same concept (open/close/checked/disabled) rather than introducing synonyms.",
      ],
    },
  };

  // -------------------------------------------------------------------------
  // 18. Build Concise, Non-Overwhelming `L1_DESIGN_SYSTEM` Overlays for Inspector Drawers
  // -------------------------------------------------------------------------
  const componentOverlays: EntityOverlayInput[] = [];

  for (const profile of componentProfiles) {
    const compCloneGroups = structuralJsxClones.filter((g) =>
      g.occurrences.some((o) => o.componentName === profile.label)
    );

    // Do not attach a Design System overlay to pure non-UI helper functions
    const isNonUiUtility =
      profile.atomicTier === "UTILITY" &&
      profile.jsxDomElementCount === 0 &&
      profile.jsxCustomComponentCount === 0 &&
      profile.stylingConventions.length === 0 &&
      profile.tokensConsumed.length === 0 &&
      !profile.canvasProvenance.usesSlotRecorder &&
      profile.undefinedTokens.length === 0 &&
      profile.undefinedCssClasses.length === 0 &&
      profile.arbitraryTailwind.length === 0 &&
      profile.magicSpacingUtilities.length === 0 &&
      profile.primitiveScaleSkips.length === 0 &&
      profile.inlineStyleLiterals.length === 0 &&
      profile.canvasProvenance.literalCount === 0 &&
      profile.rawDomPrimitives.length === 0 &&
      profile.nestedInteractive.length === 0 &&
      compCloneGroups.length === 0;
    if (isNonUiUtility) {
      continue;
    }

    const isCanvasRenderer =
      profile.canvasProvenance.usesSlotRecorder ||
      (profile.stylingConventions.includes("pixi-canvas") &&
        profile.jsxDomElementCount === 0);
    const layerLabel = isCanvasRenderer
      ? "Canvas Renderer"
      : profile.atomicTier === "ROUTE"
        ? "Page"
        : profile.atomicTier === "TEMPLATE"
          ? "Template"
          : profile.atomicTier === "ORGANISM"
            ? "Organism"
            : profile.atomicTier === "MOLECULE"
              ? "Molecule"
              : profile.atomicTier === "ATOM"
                ? "Atom"
                : "Utility";

    const stylingLabels: string[] = [];
    for (const conv of profile.stylingConventions) {
      if (conv === "tailwind") stylingLabels.push("Tailwind");
      else if (conv === "css-classes")
        stylingLabels.push(
          profile.tokensConsumed.length > 0 ? "CSS Variables" : "CSS"
        );
      else if (conv === "pixi-canvas") stylingLabels.push("Canvas 2D");
      else if (conv === "inline-style") stylingLabels.push("Inline");
      else if (conv === "css-modules") stylingLabels.push("CSS Modules");
      else if (conv === "css-in-js") stylingLabels.push("CSS-in-JS");
    }
    if (
      profile.tokensConsumed.length > 0 &&
      !stylingLabels.includes("CSS Variables")
    ) {
      stylingLabels.push("CSS Variables");
    }

    // Concise variant/configuration props for Atoms & Molecules
    const BOILERPLATE_PROPS = new Set([
      "children",
      "className",
      "onClick",
      "onClose",
      "onChange",
      "style",
      "id",
      "key",
      "ref",
      "ariaLabel",
      "title",
    ]);
    const variantProps =
      profile.atomicTier === "ATOM" || profile.atomicTier === "MOLECULE"
        ? profile.propContract
            .filter((p) => !BOILERPLATE_PROPS.has(p.name))
            .slice(0, 5)
            .map((p) => p.name)
        : [];

    // 1. Unshared primitives (grouped by tag -> target Atom with line numbers)
    const unsharedPrimitives: string[] = [];
    if (profile.atomicTier !== "ATOM" && profile.rawDomPrimitives.length > 0) {
      const byTarget = new Map<
        string,
        { tagOrRole: string; target: string; lines: number[] }
      >();
      for (const rawDom of profile.rawDomPrimitives) {
        const key = `${rawDom.tagOrRole}->${rawDom.atomicTarget}`;
        let group = byTarget.get(key);
        if (!group) {
          group = {
            tagOrRole: rawDom.tagOrRole,
            target: rawDom.atomicTarget,
            lines: [],
          };
          byTarget.set(key, group);
        }
        if (
          rawDom.lineNumber &&
          !group.lines.includes(rawDom.lineNumber) &&
          group.lines.length < 4
        ) {
          group.lines.push(rawDom.lineNumber);
        }
      }
      for (const group of byTarget.values()) {
        const lineSuffix =
          group.lines.length > 0
            ? ` (${group.lines.map((l) => `L${l}`).join(", ")})`
            : "";
        unsharedPrimitives.push(
          `Raw ${group.tagOrRole}${lineSuffix} → use <${group.target}>`
        );
      }
    }

    // 2. Hardcoded values (arbitrary Tailwind + primitive scale skips + inline style literals + canvas literals)
    const hardcodedValues: string[] = [];
    const seenHardcoded = new Set<string>();
    const pushHardcoded = (item: string) => {
      if (!seenHardcoded.has(item)) {
        seenHardcoded.add(item);
        hardcodedValues.push(item);
      }
    };
    for (const tw of profile.arbitraryTailwind) {
      pushHardcoded(`${tw.className} (L${tw.lineNumber})`);
    }
    for (const skip of profile.primitiveScaleSkips) {
      pushHardcoded(`${skip.tokenOrClass} (L${skip.lineNumber})`);
    }
    for (const lit of profile.inlineStyleLiterals) {
      pushHardcoded(`${lit.property}: ${lit.value} (L${lit.lineNumber})`);
    }
    for (const cLit of profile.canvasProvenance.literals) {
      pushHardcoded(`${cLit.slot}.${cLit.prop}=${cLit.value} (L${cLit.lineNumber})`);
    }
    for (const lit of profile.literalValues) {
      if (lit.surface === "tailwind-arbitrary") continue; // already listed via arbitraryTailwind
      pushHardcoded(`${lit.context ? `${lit.context}: ` : ""}${lit.value} (L${lit.lineNumber})`);
    }
    for (const v of profile.invariantViolations) {
      pushHardcoded(`<${v.childComponent} ${v.prop}="${v.value}"> (L${v.lineNumber})`);
    }
    const composability = profile.composabilityIssues.map(
      (c) => `${c.kind}: ${c.detail}`
    );

    // 3. Duplicate markup (DRY JSX clones)
    const duplicateMarkup = compCloneGroups.map(
      (g) => `<${g.suggestedComponentName}> (${g.occurrenceCount}× repeated)`
    );

    // 4. Missing tokens (undefined var(--*))
    const missingTokens = profile.undefinedTokens.map((u) => {
      const firstLine = u.occurrences[0]?.lineNumber;
      return firstLine ? `${u.name} (L${firstLine})` : u.name;
    });

    const findingCount =
      unsharedPrimitives.length +
      hardcodedValues.length +
      duplicateMarkup.length +
      missingTokens.length +
      composability.length;

    const overlayEvidence: OverlayEvidenceItem[] = [];
    for (const u of profile.undefinedTokens) {
      for (const occ of u.occurrences.slice(0, 2)) {
        overlayEvidence.push(
          ctx.evidence(
            occ.filePath,
            occ.lineNumber,
            occ.snippet,
            `missing-token:${u.name}`
          )
        );
      }
    }
    for (const clone of compCloneGroups.slice(0, 2)) {
      const occ = clone.occurrences.find((o) => o.componentName === profile.label);
      if (occ) {
        overlayEvidence.push(
          ctx.evidence(
            occ.filePath,
            occ.lineNumber,
            occ.snippet,
            `duplicate-markup:${clone.suggestedComponentName}`
          )
        );
      }
    }
    for (const tw of profile.arbitraryTailwind.slice(0, 3)) {
      overlayEvidence.push(
        ctx.evidence(
          tw.filePath,
          tw.lineNumber,
          tw.snippet,
          `hardcoded:${tw.className}`
        )
      );
    }
    for (const skip of profile.primitiveScaleSkips.slice(0, 2)) {
      overlayEvidence.push(
        ctx.evidence(
          skip.filePath,
          skip.lineNumber,
          skip.snippet,
          `hardcoded:${skip.tokenOrClass}`
        )
      );
    }
    for (const litItem of profile.canvasProvenance.literals.slice(0, 3)) {
      overlayEvidence.push(
        ctx.evidence(
          litItem.filePath,
          litItem.lineNumber,
          litItem.snippet,
          `hardcoded:${litItem.slot}.${litItem.prop}=${litItem.value}`
        )
      );
    }
    for (const rawDom of profile.rawDomPrimitives.slice(0, 3)) {
      overlayEvidence.push(
        ctx.evidence(
          rawDom.filePath,
          rawDom.lineNumber,
          rawDom.snippet,
          `unshared-primitive:${rawDom.atomicTarget}`
        )
      );
    }

    if (!realGraphNodeIds.has(profile.entityId)) {
      continue;
    }

    componentOverlays.push({
      repositoryId: ctx.repoId,
      entityId: profile.entityId,
      layer: "L1_DESIGN_SYSTEM",
      source: "design-system",
      environment: ctx.environment,
      derivation: "EXTRACTED",
      inputs: [
        ...cssInputDeps,
        ...(() => {
          const dep = ctx.hashFile(profile.filePath);
          return dep ? [dep] : [];
        })(),
      ],
      evidence: overlayEvidence,
      payload: {
        layer: layerLabel,
        ...(stylingLabels.length > 0 ? { styling: stylingLabels } : {}),
        ...(variantProps.length > 0 ? { variantProps } : {}),
        ...(profile.tokensConsumed.length > 0
          ? { designTokens: profile.tokensConsumed }
          : {}),
        ...(profile.canvasProvenance.usesSlotRecorder
          ? {
              themeSlots: `${profile.canvasProvenance.cssCount} CSS tokens · ${profile.canvasProvenance.tsConstCount} constants`,
            }
          : {}),
        ...(unsharedPrimitives.length > 0 ? { unsharedPrimitives } : {}),
        ...(hardcodedValues.length > 0 ? { hardcodedValues } : {}),
        ...(duplicateMarkup.length > 0 ? { duplicateMarkup } : {}),
        ...(missingTokens.length > 0 ? { missingTokens } : {}),
        ...(composability.length > 0 ? { composability } : {}),
        findingCount,
        // Retain machine baseline fields for `diffDesignSystem` working-tree regression checks
        metrics: {
          tokens: profile.tokensConsumed.length,
          composes: profile.renderedComponents.length,
          routes: profile.usedInRoutes.length,
          arbitraryTw: profile.arbitraryTailwind.length,
          literals:
            profile.inlineStyleLiterals.length +
            profile.canvasProvenance.literalCount,
          rawDom: profile.rawDomPrimitives.length,
        },
        ...(profile.undefinedTokens.length > 0
          ? {
              undefinedTokens: profile.undefinedTokens.map((u) => u.name),
            }
          : {}),
        ...(profile.arbitraryTailwind.length > 0
          ? {
              arbitraryTailwind: Array.from(
                new Set(profile.arbitraryTailwind.map((a) => a.className))
              ),
            }
          : {}),
        ...(profile.primitiveScaleSkips.length > 0
          ? {
              primitiveScaleSkips: Array.from(
                new Set(profile.primitiveScaleSkips.map((s) => s.tokenOrClass))
              ),
            }
          : {}),
      },
    });
  }

  // 19. Attach Concise Package-Level `L1_DESIGN_SYSTEM` Overlay onto Frontend `DEPLOYMENT_UNIT`(s)
  const frontendBoundaryNodes: StructuralNode[] = [];
  for (const du of deploymentUnitsById.values()) {
    const ev = getPrimaryNodeEvidence(du);
    if (du.metadata?.planned === true) continue;
    const fp = ev.filePath ?? "";
    const matchesFrontendPackage = scope.includedDirs.some((dir) =>
      dir === "." ? fp === "package.json" : fp === dir || fp.startsWith(`${dir}/`)
    );
    if (matchesFrontendPackage) {
      frontendBoundaryNodes.push(du);
    }
  }

  for (const du of frontendBoundaryNodes) {
    const pkgEvidence: OverlayEvidenceItem[] = [];
    for (const u of undefinedTokens.slice(0, 3)) {
      const occ = u.occurrences[0];
      if (occ) {
        pkgEvidence.push(
          ctx.evidence(
            occ.filePath,
            occ.lineNumber,
            occ.snippet,
            `missing-token:${u.name}`
          )
        );
      }
    }
    for (const clone of structuralJsxClones.slice(0, 3)) {
      const occ = clone.occurrences[0];
      if (occ) {
        pkgEvidence.push(
          ctx.evidence(
            occ.filePath,
            occ.lineNumber,
            `${clone.skeletonShape} (${clone.occurrenceCount}x across ${clone.distinctFileCount} files)`,
            `duplicate-markup:${clone.suggestedComponentName}`
          )
        );
      }
    }
    for (const cf of contrastFailures.slice(0, 3)) {
      if (cf.filePath) {
        pkgEvidence.push(
          ctx.evidence(
            cf.filePath,
            cf.lineNumber,
            `${cf.foregroundToken} on ${cf.backgroundToken} (dark: ${cf.dark?.ratio ?? "-"}:1, light: ${cf.light?.ratio ?? "-"}:1, min: ${cf.minRequiredRatio}:1)`,
            `contrast-fail:${cf.pairId}`
          )
        );
      }
    }

    const cleanPkgName = du.name.replace(/^Deployment Unit:\s*/i, "").trim();
    const pkgShortKey = cleanPkgName.replace(/^@[^/]+\//, "");
    const pkgProfiles = componentProfiles.filter((p) => p.packageName === pkgShortKey);
    const pkgLabels = new Set(pkgProfiles.map((p) => p.label));
    const pkgMeasures = computeMeasures(pkgProfiles, false);
    const pkgSummary = summarizeMeasures(pkgMeasures);
    const pkgBypassed = bypassedAtoms.filter((b) => pkgLabels.has(b.bypassingComponent));
    const pkgClones = structuralJsxClones.filter((g) =>
      g.occurrences.some((o) => pkgLabels.has(o.componentName))
    );
    const pkgTwins = parallelTwins.filter((t) =>
      t.components.some((c) => pkgLabels.has(c.label))
    );
    const pkgInvariants = invariantViolations.filter((v) => pkgLabels.has(v.parentComponent));
    const pkgComposability = composabilityIssues.filter((c) => pkgLabels.has(c.component));
    const pkgTierCounts: Record<AtomicTier, number> = {
      ROUTE: 0,
      TEMPLATE: 0,
      ORGANISM: 0,
      MOLECULE: 0,
      ATOM: 0,
      UTILITY: 0,
    };
    for (const p of pkgProfiles) pkgTierCounts[p.atomicTier]++;
    const totalHardcodedCount = pkgProfiles.reduce(
      (n, p) =>
        n +
        p.arbitraryTailwind.length +
        p.primitiveScaleSkips.length +
        p.inlineStyleLiterals.length +
        p.canvasProvenance.literalCount +
        p.literalValues.filter((l) => l.surface !== "tailwind-arbitrary").length,
      0
    );

    const openFindings: Array<{ label: string; value: string }> = [];
    if (undefinedTokens.length > 0) {
      openFindings.push({
        label: "Missing tokens",
        value: `${undefinedTokens.length} undefined var(--*)`,
      });
    }
    if (contrastFailures.length > 0) {
      openFindings.push({
        label: "WCAG contrast",
        value: `${contrastFailures.length} failing pair(s)`,
      });
    }
    if (duplicateTokens.length > 0) {
      openFindings.push({
        label: "Duplicate tokens",
        value: `${duplicateTokens.length} across stylesheets`,
      });
    }
    if (contrastUnresolved.length > 0) {
      openFindings.push({
        label: "Contrast not evaluated",
        value: `${contrastUnresolved.length} pair/theme(s) unresolved`,
      });
    }
    if (pkgClones.length > 0) {
      openFindings.push({
        label: "Duplicate markup",
        value: `${pkgClones.length} repeated JSX block(s)`,
      });
    }
    if (pkgBypassed.length > 0) {
      const topAtoms = Array.from(
        new Set(pkgBypassed.map((b) => `<${b.atomTarget}>`))
      ).slice(0, 3);
      openFindings.push({
        label: "Unshared primitives",
        value: `${pkgBypassed.length} raw element(s) → ${topAtoms.join(", ")}`,
      });
    }
    if (pkgInvariants.length > 0) {
      openFindings.push({
        label: "Prop literal violations",
        value: `${pkgInvariants.length} raw color literal(s) passed to token props`,
      });
    }
    if (pkgComposability.length > 0) {
      openFindings.push({
        label: "Composability",
        value: `${pkgComposability.length} hidden margin / fixed width / data-layer import(s)`,
      });
    }
    if (pkgTwins.length > 0) {
      const twinDesc = pkgTwins
        .slice(0, 2)
        .map((t) => t.components.map((c) => c.label).join(" / "))
        .join(", ");
      openFindings.push({
        label: "Parallel components",
        value: twinDesc,
      });
    }
    if (totalHardcodedCount > 0) {
      openFindings.push({
        label: "Hardcoded values",
        value: `${totalHardcodedCount} untokenized value(s)`,
      });
    }

    const passedChecks: string[] = [];
    if (
      contrastFailures.length === 0 &&
      contrastAudits.length > 0 &&
      contrastUnresolved.length === 0
    ) {
      passedChecks.push(
        `${contrastAudits.length}/${contrastCandidateCount} WCAG contrast`
      );
    }
    if (undefinedTokens.length === 0) {
      passedChecks.push("0 missing tokens");
    }
    if (duplicateTokens.length === 0) {
      passedChecks.push("0 duplicate tokens");
    }
    if (pkgClones.length === 0) {
      passedChecks.push("0 duplicate markup");
    }

    componentOverlays.unshift({
      repositoryId: ctx.repoId,
      entityId: du.id,
      layer: "L1_DESIGN_SYSTEM",
      source: "design-system",
      environment: ctx.environment,
      derivation: "EXTRACTED",
      inputs: cssInputDeps,
      evidence: pkgEvidence,
      payload: {
        isPackageOverlay: true,
        packageName: cleanPkgName,
        packageShortKey: pkgShortKey,
        ...(pkgSummary.score !== null ? { score: pkgSummary.score } : {}),
        grade: pkgSummary.grade,
        findingCount: openFindings.length,
        // Measured, per-package ratios (a pillar is omitted when this package gives no evidence for it)
        pillars: {
          ...(pkgMeasures.atomAdoption !== null ? { componentReuse: pkgMeasures.atomAdoption } : {}),
          ...(pkgMeasures.tokenAdherence !== null ? { tokenCoverage: pkgMeasures.tokenAdherence } : {}),
          ...(pkgMeasures.encapsulation !== null ? { consistency: pkgMeasures.encapsulation } : {}),
          ...(pkgMeasures.dryness !== null ? { dryMarkup: pkgMeasures.dryness } : {}),
        },
        evidenceNotes: pkgSummary.notes,
        inventory: {
          pages: pkgTierCounts.ROUTE + pkgTierCounts.TEMPLATE,
          organisms: pkgTierCounts.ORGANISM,
          molecules: pkgTierCounts.MOLECULE,
          atoms: pkgTierCounts.ATOM,
          tokens: definedTokenNames.size,
        },
        openFindings,
        passedChecks,
        agentExtendability:
          pkgSummary.score !== null ? `${pkgSummary.score}/100 (${pkgSummary.grade})` : "N/A",
        metrics: {
          extendabilityScore: pkgSummary.score,
          routes: pkgTierCounts.ROUTE,
          components: pkgProfiles.length,
          definedTokens: definedTokenNames.size,
          jsxClones: pkgClones.length,
          contrastFailures: contrastFailures.length,
        },
      },
    });
  }

  const unsupportedFiles = [...unsupportedByExt.entries()]
    .map(([extension, files]) => ({
      extension,
      count: files.length,
      sample: files.slice(0, 5),
    }))
    .sort((a, b) => b.count - a.count || a.extension.localeCompare(b.extension));
  const unsupportedFileCount = unsupportedFiles.reduce((n, u) => n + u.count, 0);
  const themesObserved = [
    ...new Set(
      allTokenDecls.filter((d) => d.scope === "global").map((d) => d.themeContext)
    ),
  ].sort() as Array<"root" | "dark" | "light" | "theme-bridge">;

  const coverageNotes: string[] = [];
  if (scope.includedDirs.length === 0) {
    coverageNotes.push(
      "No frontend packages were detected. Set `designSystem.scope.packages` in chomp.config.json to opt packages in explicitly."
    );
  }
  if (unsupportedFileCount > 0) {
    coverageNotes.push(
      `${unsupportedFileCount} file(s) in frontend packages use a style/markup language this plugin does not parse (${unsupportedFiles.map((u) => u.extension).join(", ")}); findings do not cover them.`
    );
  }
  if (contrastUnresolved.length > 0) {
    coverageNotes.push(
      `${contrastUnresolved.length} contrast pair/theme combination(s) could not be evaluated (see coverage.contrastUnresolved); absence of failures does not mean they pass.`
    );
  }
  if (contrastAudits.length === 0 && contrastUnresolved.length === 0) {
    coverageNotes.push(
      "No contrast pairs were found: declare fg/bg token pairs in `designSystem.contrast.pairs` or follow a `--x` / `--x-foreground` naming pair convention."
    );
  }
  if (resolved.mode === "adhere" && !resolved.declaresSystem) {
    coverageNotes.push(resolved.modeReason);
  }
  const mergedConfigWarnings = [
    ...(skippedPlannedWarning ? [skippedPlannedWarning] : []),
    ...resolved.warnings,
  ];
  coverageNotes.push(...mergedConfigWarnings);

  const systemInfo: DesignSystemSourceInfo = {
    mode: resolved.mode,
    modeReason: resolved.modeReason,
    configPath: resolved.configPath,
    configWarnings: mergedConfigWarnings,
    packages: scope.packages,
    atomCatalog: atomDefinitions.map((d) => d.name),
    tokenSources: config.tokens.sources,
    tierSources,
    themesObserved,
    primaryTokenFiles: (() => {
      const counts = new Map<string, number>();
      for (const d of allTokenDecls) {
        if (d.scope !== "global" || d.selector === "js-variable" || d.themeContext === "theme-bridge") continue;
        counts.set(d.filePath, (counts.get(d.filePath) ?? 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 2)
        .map(([f]) => f);
    })(),
  };

  // 18b. Enrich per-component `observedStates`, `health`, and `similarComponents`
  const STATE_ORDER = [
    "rest",
    "active",
    "passive",
    "disabled",
    "loading",
    "added",
    "modified",
    "removed",
    "warning",
  ] as const;

  const cloneCountForComp = (p: ComponentDesignProfile): number => {
    let n = 0;
    for (const g of structuralJsxClones) {
      if (g.occurrences.some((o) => o.componentName === p.label && o.filePath === p.filePath)) {
        n++;
      }
    }
    return n;
  };

  const overrideCountByParent = new Map<string, number>();
  for (const ov of alignmentAudit.callSiteOverrides) {
    overrideCountByParent.set(
      ov.parentComponent,
      (overrideCountByParent.get(ov.parentComponent) ?? 0) + 1
    );
  }

  const directNodesById = new Map<string, DirectHealthNode>();

  for (const p of componentProfiles) {
    const detectedStates = new Set<string>(["rest"]);
    const propNamesLower = p.propContract.map((pr) => pr.name.toLowerCase());
    const variantValuesLower = [
      ...p.propContract.flatMap((pr) => pr.variants ?? []),
      ...Object.values(p.variantAxes).flat(),
    ].map((v) => v.toLowerCase());
    const styleSignalsLower = [
      ...p.tokensConsumed,
      ...p.cssClassesUsed,
      ...p.dynamicClassPrefixes,
    ].map((s) => s.toLowerCase());
    const renderedLower = [p.label, ...p.renderedComponents].map((s) => s.toLowerCase());

    const hasPropMatching = (re: RegExp) => propNamesLower.some((n) => re.test(n));
    const hasVariantMatching = (re: RegExp) => variantValuesLower.some((v) => re.test(v));
    const hasStyleMatching = (re: RegExp) => styleSignalsLower.some((s) => re.test(s));
    const hasRenderedMatching = (re: RegExp) => renderedLower.some((s) => re.test(s));

    if (
      hasPropMatching(/^(?:active|isactive|selected|isselected|open|isopen|checked|pressed|expanded)$/) ||
      hasVariantMatching(/^(?:active|selected|open|pressed|expanded)$/) ||
      hasStyleMatching(/(?:--active|-active|selected|--open|aria-selected|interactive-active)/)
    ) {
      detectedStates.add("active");
    }
    if (
      hasPropMatching(/^(?:passive|ispassive|muted|dimmed|subtle|inactive|secondary)$/) ||
      hasVariantMatching(/^(?:passive|muted|subtle|inactive|secondary)$/) ||
      hasStyleMatching(/(?:passive|muted|subtle|inactive|dimmed|secondary)/)
    ) {
      detectedStates.add("passive");
    }
    if (
      hasPropMatching(/^(?:disabled|isdisabled|readonly)$/) ||
      hasStyleMatching(/(?:disabled|readonly)/)
    ) {
      detectedStates.add("disabled");
    }
    if (
      hasPropMatching(/^(?:loading|isloading|pending|busy|progress|fetching)$/) ||
      hasStyleMatching(/(?:loading|skeleton|spinner|progress|pulse)/) ||
      hasRenderedMatching(/(?:loading|progress|skeleton|spinner)/)
    ) {
      detectedStates.add("loading");
    }
    const hasDiffAtom = renderedLower.some((r) => r.includes("diffbadge"));
    const hasGenericDiffProp = hasPropMatching(/^(?:diffstatus|changetype|changekind|diff)$/);
    if (
      hasDiffAtom ||
      hasGenericDiffProp ||
      hasPropMatching(/^added$/) ||
      hasVariantMatching(/^added$/) ||
      hasStyleMatching(/--status-added|--diff-added|\badded\b/)
    ) {
      detectedStates.add("added");
    }
    if (
      hasDiffAtom ||
      hasGenericDiffProp ||
      hasPropMatching(/^modified$/) ||
      hasVariantMatching(/^modified$/) ||
      hasStyleMatching(/--status-modified|--diff-modified|\bmodified\b/)
    ) {
      detectedStates.add("modified");
    }
    if (
      hasDiffAtom ||
      hasGenericDiffProp ||
      hasPropMatching(/^removed$/) ||
      hasVariantMatching(/^removed$/) ||
      hasStyleMatching(/--status-removed|--diff-removed|\bremoved\b/)
    ) {
      detectedStates.add("removed");
    }
    if (
      hasPropMatching(/^(?:error|warning|invalid|danger|severity|tone)$/) ||
      hasVariantMatching(/^(?:warn|warning|error|danger|critical)$/) ||
      hasStyleMatching(/--status-warning|--status-removed|--danger|warning|danger|critical|alert|banner/) ||
      hasRenderedMatching(/banner|warning|alert/)
    ) {
      detectedStates.add("warning");
    }
    p.observedStates = STATE_ORDER.filter((s) => detectedStates.has(s));

    const rawDomBypasses = p.rawDomPrimitives.filter(
      (r) => !isCompAuthorizedForAtom(p, r.atomicTarget)
    ).length;
    const siblingAtomOverlapsComp = p.siblingAtomOverlaps.length;
    const nestedInteractiveComp = p.nestedInteractive.length;
    const magicSpacingComp = p.magicSpacingUtilities.length;
    const undefinedCssComp = p.undefinedCssClasses.length;
    const warnShapesComp = p.unextractedShapes.filter((s) => s.tone === "warn").length;
    const duplicateClones = cloneCountForComp(p);
    const callSiteOverrides =
      (overrideCountByParent.get(p.label) ?? 0) + p.invariantViolations.length;
    const hardcodedLiterals =
      p.inlineStyleLiterals.length +
      p.canvasProvenance.literalCount +
      p.literalValues.filter((l) => !BOILERPLATE_LIT_SURFACES.has(l.surface)).length;
    const arbitraryTailwindCountComp = p.arbitraryTailwind.length;
    const primitiveSkipsComp = p.primitiveScaleSkips.length;
    const composabilityCountComp = p.composabilityIssues.length;
    const undefinedTokensComp = p.undefinedTokens.length;

    const directTokenCount = Math.max(
      0,
      p.tokensConsumed.length - p.bridgedTokensConsumed.length
    );
    const tokenized =
      directTokenCount + p.tailwindUtilityCount + p.canvasProvenance.cssCount;
    const hardcodedForAdherence =
      arbitraryTailwindCountComp + magicSpacingComp + primitiveSkipsComp + hardcodedLiterals;
    const tokenAdherence =
      tokenized + hardcodedForAdherence > 0
        ? Math.round((tokenized / (tokenized + hardcodedForAdherence)) * 100)
        : null;

    const issueCount =
      arbitraryTailwindCountComp +
      magicSpacingComp +
      primitiveSkipsComp +
      hardcodedLiterals +
      rawDomBypasses +
      siblingAtomOverlapsComp +
      nestedInteractiveComp +
      warnShapesComp +
      composabilityCountComp +
      undefinedTokensComp +
      undefinedCssComp +
      duplicateClones +
      callSiteOverrides;
    const penalty =
      undefinedTokensComp * 15 +
      undefinedCssComp * 10 +
      nestedInteractiveComp * 10 +
      rawDomBypasses * 8 +
      siblingAtomOverlapsComp * 8 +
      Math.min(24, duplicateClones * 8) +
      primitiveSkipsComp * 6 +
      warnShapesComp * 6 +
      arbitraryTailwindCountComp * 4 +
      magicSpacingComp * 4 +
      hardcodedLiterals * 4 +
      composabilityCountComp * 6 +
      callSiteOverrides * 5;
    const healthScore = Math.max(0, Math.min(100, 100 - penalty));
    const healthStatus: ComponentHealthSummary["status"] =
      undefinedTokensComp > 0 || undefinedCssComp > 0 || healthScore < 60
        ? "critical"
        : issueCount > 0 || healthScore < 85
          ? "warn"
          : "healthy";

    directNodesById.set(p.entityId, {
      entityId: p.entityId,
      label: p.label,
      filePath: p.filePath,
      directScore: healthScore,
      directStatus: healthStatus,
      directIssueCount: issueCount,
    });

    p.health = {
      score: healthScore,
      status: healthStatus,
      issueCount,
      subtreeScore: healthScore,
      subtreeStatus: healthStatus,
      subtreeIssueCount: 0,
      descendantOffenders: [],
      tokenAdherence,
      breakdown: {
        arbitraryTailwind: arbitraryTailwindCountComp,
        magicSpacing: magicSpacingComp,
        primitiveSkips: primitiveSkipsComp,
        hardcodedLiterals,
        rawDomBypasses,
        siblingAtomOverlaps: siblingAtomOverlapsComp,
        nestedInteractive: nestedInteractiveComp,
        composabilityIssues: composabilityCountComp,
        undefinedTokens: undefinedTokensComp,
        undefinedCssClasses: undefinedCssComp,
        duplicateClones,
        callSiteOverrides,
      },
    };
  }

  const subtreeHealthById = computeSubtreeHealth(directNodesById, rendersChildrenById);
  for (const p of componentProfiles) {
    const sub = subtreeHealthById.get(p.entityId);
    if (!sub) continue;
    p.health.subtreeScore = sub.subtreeScore;
    p.health.subtreeStatus = sub.subtreeStatus;
    p.health.subtreeIssueCount = sub.subtreeIssueCount;
    p.health.descendantOffenders = sub.descendantOffenders;
  }

  // 18c. Similar Component Matches (drives side-by-side comparison & merge recommendations)
  const twinPairKeys = new Set<string>();
  for (const tw of alignmentAudit.parallelTwins) {
    for (let i = 0; i < tw.components.length; i++) {
      for (let j = i + 1; j < tw.components.length; j++) {
        const pair = [tw.components[i].entityId, tw.components[j].entityId].sort().join("::");
        twinPairKeys.add(pair);
      }
    }
  }
  const clonePairKeys = new Set<string>();
  const profilesByLabelExact = new Map<string, ComponentDesignProfile[]>();
  for (const p of componentProfiles) {
    const arr = profilesByLabelExact.get(p.label) ?? [];
    arr.push(p);
    profilesByLabelExact.set(p.label, arr);
  }
  for (const cg of structuralJsxClones) {
    const occIds = new Set<string>();
    for (const occ of cg.occurrences) {
      for (const p of profilesByLabelExact.get(occ.componentName) ?? []) {
        if (p.filePath === occ.filePath) occIds.add(p.entityId);
      }
    }
    const arr = [...occIds];
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        clonePairKeys.add([arr[i], arr[j]].sort().join("::"));
      }
    }
  }

  const splitCamelWords = (label: string): Set<string> =>
    new Set(
      label
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[\s_-]+/)
        .map((w) => w.trim().toLowerCase())
        .filter((w) => w.length >= 2)
    );

  const compCompareCandidates = componentProfiles.filter(
    (p) => p.uiKind === "component" && p.atomicTier !== "ROUTE"
  );
  const featureByEntityId = new Map<
    string,
    {
      props: Set<string>;
      domTags: Set<string>;
      renderedAndSkel: Set<string>;
      styleVocab: Set<string>;
      nameWords: Set<string>;
    }
  >();
  for (const p of compCompareCandidates) {
    const bridged = new Set(p.bridgedTokensConsumed);
    featureByEntityId.set(p.entityId, {
      props: new Set(
        p.propContract.map((pr) => pr.name).filter((n) => !BOILERPLATE_PROP_NAMES.has(n))
      ),
      domTags: new Set(p.domTags),
      renderedAndSkel: new Set([
        ...p.renderedComponents,
        ...p.jsxSkeletons.map((s) => `skel:${s.skeletonHash}`),
      ]),
      styleVocab: new Set([
        ...p.tokensConsumed.filter((t) => !bridged.has(t)),
        ...p.cssClassesUsed,
      ]),
      nameWords: splitCamelWords(p.label),
    });
  }

  const setIntersection = (a: Set<string>, b: Set<string>): string[] => {
    const out: string[] = [];
    for (const item of a) {
      if (b.has(item)) out.push(item);
    }
    return out;
  };
  const pickRecommendedSource = (a: ComponentDesignProfile, b: ComponentDesignProfile): string => {
    if (a.usageCount !== b.usageCount) {
      return a.usageCount < b.usageCount ? a.entityId : b.entityId;
    }
    if (a.health.score !== b.health.score) {
      return a.health.score < b.health.score ? a.entityId : b.entityId;
    }
    return a.entityId.localeCompare(b.entityId) > 0 ? a.entityId : b.entityId;
  };

  for (let i = 0; i < compCompareCandidates.length; i++) {
    const a = compCompareCandidates[i];
    const fa = featureByEntityId.get(a.entityId)!;
    const matches: SimilarComponentMatch[] = [];

    for (let j = 0; j < compCompareCandidates.length; j++) {
      if (i === j) continue;
      const b = compCompareCandidates[j];
      const fb = featureByEntityId.get(b.entityId)!;

      const dims: Array<{ a: Set<string>; b: Set<string>; w: number }> = [
        { a: fa.props, b: fb.props, w: 0.22 },
        { a: fa.domTags, b: fb.domTags, w: 0.16 },
        { a: fa.renderedAndSkel, b: fb.renderedAndSkel, w: 0.27 },
        { a: fa.styleVocab, b: fb.styleVocab, w: 0.20 },
      ];
      let weightedSum = 0;
      let activeWeight = 0;
      for (const dim of dims) {
        if (dim.a.size === 0 && dim.b.size === 0) continue;
        activeWeight += dim.w;
        weightedSum += dim.w * jaccard(dim.a, dim.b);
      }
      const nameJaccard =
        fa.nameWords.size > 0 || fb.nameWords.size > 0
          ? jaccard(fa.nameWords, fb.nameWords)
          : 0;
      const roleDim =
        nameJaccard * 0.75 + (a.atomicTier === b.atomicTier ? 0.25 : 0);
      activeWeight += 0.15;
      weightedSum += 0.15 * roleDim;

      const sharedProps = setIntersection(fa.props, fb.props);
      const sharedDom = setIntersection(fa.domTags, fb.domTags);
      const sharedRendered = setIntersection(
        new Set(a.renderedComponents),
        new Set(b.renderedComponents)
      );
      const sharedSkels = setIntersection(
        new Set(a.jsxSkeletons.map((s) => s.skeletonHash)),
        new Set(b.jsxSkeletons.map((s) => s.skeletonHash))
      );
      const sharedStyles = setIntersection(fa.styleVocab, fb.styleVocab);
      const sharedWords = setIntersection(fa.nameWords, fb.nameWords);

      const pairKey = [a.entityId, b.entityId].sort().join("::");
      const isTwin = twinPairKeys.has(pairKey);
      const isClone = clonePairKeys.has(pairKey);
      const concreteOverlapCount =
        sharedProps.length +
        sharedDom.length +
        sharedRendered.length +
        sharedSkels.length +
        sharedStyles.length +
        sharedWords.length;

      let similarity = activeWeight > 0 ? Math.round((weightedSum / activeWeight) * 100) : 0;
      if (isTwin || isClone) {
        similarity = Math.max(similarity, 65);
      }
      if (!isTwin && !isClone && (similarity < 22 || concreteOverlapCount < 2)) {
        continue;
      }

      const sharedSignals: string[] = [];
      if (isTwin) sharedSignals.push("parallel twin");
      if (isClone) sharedSignals.push("shared JSX skeleton");
      if (sharedRendered.length > 0) {
        sharedSignals.push(`renders ${sharedRendered.slice(0, 3).join(", ")}`);
      }
      if (sharedProps.length > 0) {
        sharedSignals.push(`props: ${sharedProps.slice(0, 3).join(", ")}`);
      }
      if (sharedDom.length > 0) {
        sharedSignals.push(`dom: ${sharedDom.slice(0, 3).join(", ")}`);
      }
      if (sharedStyles.length > 0) {
        sharedSignals.push(`style: ${sharedStyles.slice(0, 2).join(", ")}`);
      }
      if (sharedWords.length > 0 && sharedSignals.length < 6) {
        sharedSignals.push(`concept: ${sharedWords.slice(0, 3).join(" ")}`);
      }

      const divergentSignals: string[] = [];
      if (a.usageCount !== b.usageCount) {
        divergentSignals.push(`usage ${a.usageCount} vs ${b.usageCount}`);
      }
      if (a.atomicTier !== b.atomicTier) {
        divergentSignals.push(`tier ${a.atomicTier} vs ${b.atomicTier}`);
      }
      const onlyAProps = [...fa.props].filter((pName) => !fb.props.has(pName));
      const onlyBProps = [...fb.props].filter((pName) => !fa.props.has(pName));
      if (onlyAProps.length > 0) {
        divergentSignals.push(`only ${a.label}: ${onlyAProps.slice(0, 2).join(", ")}`);
      }
      if (onlyBProps.length > 0) {
        divergentSignals.push(`only ${b.label}: ${onlyBProps.slice(0, 2).join(", ")}`);
      }

      const svDeltas = computeStyleVectorDeltas(a.styleVector, b.styleVector);
      matches.push({
        entityId: b.entityId,
        label: b.label,
        atomicTier: b.atomicTier,
        filePath: b.filePath,
        ...(b.lineNumber !== undefined ? { lineNumber: b.lineNumber } : {}),
        usageCount: b.usageCount,
        healthScore: b.health.score,
        subtreeScore: b.health.subtreeScore,
        similarity,
        sharedSignals: sharedSignals.slice(0, 6),
        divergentSignals: divergentSignals.slice(0, 4),
        ...(svDeltas.length > 0 ? { styleVectorDeltas: svDeltas } : {}),
        recommendedMergeSourceId: pickRecommendedSource(a, b),
      });
    }

    matches.sort(
      (x, y) =>
        y.similarity - x.similarity ||
        y.usageCount - x.usageCount ||
        x.label.localeCompare(y.label)
    );
    a.similarComponents = matches.slice(0, 6);
  }

  // 18d. Rich `tokenRegistry` (Colors, Typography, Spacing, Radii, Shadows & Usage Graph)
  const regRootMap = new Map<string, CssTokenDeclaration>();
  const regDarkMap = new Map<string, CssTokenDeclaration>();
  const regLightMap = new Map<string, CssTokenDeclaration>();
  const regBridgeMap = new Map<string, CssTokenDeclaration>();
  const declsByNameAll = new Map<string, CssTokenDeclaration[]>();
  const globalDeclLocToVar = new Map<string, Set<string>>();

  for (const decl of allTokenDecls) {
    if (decl.selector === "js-variable" && decl.scope === "scoped") continue;
    const list = declsByNameAll.get(decl.name) ?? [];
    list.push(decl);
    declsByNameAll.set(decl.name, list);

    if (decl.scope === "global") {
      if (decl.themeContext === "root") regRootMap.set(decl.name, decl);
      else if (decl.themeContext === "dark") regDarkMap.set(decl.name, decl);
      else if (decl.themeContext === "light") regLightMap.set(decl.name, decl);
      else if (decl.themeContext === "theme-bridge") regBridgeMap.set(decl.name, decl);

      if (decl.referencedVars.length > 0) {
        const locKey = `${decl.filePath}:${decl.lineNumber}`;
        const set = globalDeclLocToVar.get(locKey) ?? new Set<string>();
        for (const r of decl.referencedVars) set.add(r);
        globalDeclLocToVar.set(locKey, set);
      }
    }
  }

  const canvasProbeTokens = [config.contrast.canvasToken, ...CANVAS_TOKEN_PROBES].filter(
    (t): t is string => Boolean(t)
  );
  const resolveRegCanvas = (themeMap: Map<string, CssTokenDeclaration>): RgbaColor | null => {
    for (const t of canvasProbeTokens) {
      const res = resolveThemeTokenColor(t, themeMap, regRootMap, regBridgeMap);
      if (res.ok && res.color.a >= 0.999) return res.color;
    }
    return null;
  };
  const rootCanvasColor = resolveRegCanvas(regRootMap);
  const darkCanvasColor = resolveRegCanvas(regDarkMap) ?? rootCanvasColor;
  const lightCanvasColor = resolveRegCanvas(regLightMap) ?? rootCanvasColor;

  const parseResolvedColorForRegistry = (resolved: string | null): RgbaColor | null =>
    parseColorWithAlphaSyntax(resolved);

  const parseCssPx = (resolved: string | null): number | undefined => {
    if (!resolved) return undefined;
    const trimmed = resolved.trim();
    const pxMatch = trimmed.match(/^(-?\d*\.?\d+)px$/i);
    if (pxMatch) return Math.round(Number(pxMatch[1]) * 100) / 100;
    const remMatch = trimmed.match(/^(-?\d*\.?\d+)r?em$/i);
    if (remMatch) return Math.round(Number(remMatch[1]) * 16 * 100) / 100;
    return undefined;
  };

  const resolveThemeSlot = (
    decl: CssTokenDeclaration | undefined,
    themeMap: Map<string, CssTokenDeclaration>,
    canvasColor: RgbaColor | null
  ): TokenThemeResolvedValue | undefined => {
    if (!decl) return undefined;
    const resolved = substituteVars(decl.value, themeMap, regRootMap, regBridgeMap);
    const parsedColor = parseResolvedColorForRegistry(resolved);
    let hex: string | undefined;
    let alpha: number | undefined;
    if (parsedColor) {
      alpha = Math.round(parsedColor.a * 1000) / 1000;
      const displayColor =
        parsedColor.a < 0.999 && canvasColor
          ? compositeOver(parsedColor, canvasColor)
          : parsedColor;
      hex = rgbaToHex(displayColor);
    }
    const px = parseCssPx(resolved);
    return {
      raw: decl.value,
      resolved,
      ...(hex !== undefined ? { hex } : {}),
      ...(alpha !== undefined ? { alpha } : {}),
      ...(px !== undefined ? { px } : {}),
    };
  };

  const unusedTokenNameSet = new Set(unusedTokens.map((u) => u.name));
  const duplicateByTokenName = new Map(duplicateTokens.map((d) => [d.name, d]));
  const derivedByTokenName = new Map<string, DerivedTokenProposal>();
  for (const dt of derivedTokens) {
    const matchName = dt.existingTokenMatch?.name;
    if (!matchName) continue;
    const prev = derivedByTokenName.get(matchName);
    if (!prev || dt.occurrenceCount > prev.occurrenceCount) {
      derivedByTokenName.set(matchName, dt);
    }
  }

  const contrastByTokenName = new Map<string, TokenRegistryEntry["contrastPairs"]>();
  for (const ca of contrastAudits) {
    const baseEntry = {
      pairId: ca.pairId,
      contextLabel: ca.contextLabel,
      ...(ca.dark ? { darkRatio: ca.dark.ratio } : {}),
      ...(ca.light ? { lightRatio: ca.light.ratio } : {}),
      ...(ca.root ? { rootRatio: ca.root.ratio } : {}),
      passesAll: ca.passesAll,
    };
    const fgArr = contrastByTokenName.get(ca.foregroundToken) ?? [];
    fgArr.push({ ...baseEntry, role: "fg", peerToken: ca.backgroundToken });
    contrastByTokenName.set(ca.foregroundToken, fgArr);

    const bgArr = contrastByTokenName.get(ca.backgroundToken) ?? [];
    bgArr.push({ ...baseEntry, role: "bg", peerToken: ca.foregroundToken });
    contrastByTokenName.set(ca.backgroundToken, bgArr);
  }

  // Build reverse alias edges: targetVar -> Set<declaringVar>
  const aliasedByMap = new Map<string, Set<string>>();
  const aliasUsagesByTarget = new Map<string, TokenRegistryUsage[]>();
  for (const [declName, decls] of declsByNameAll.entries()) {
    for (const d of decls) {
      if (d.scope !== "global") continue;
      for (const refVar of d.referencedVars) {
        if (refVar === declName) continue;
        const set = aliasedByMap.get(refVar) ?? new Set<string>();
        set.add(declName);
        aliasedByMap.set(refVar, set);

        const arr = aliasUsagesByTarget.get(refVar) ?? [];
        if (
          !arr.some((u) => u.filePath === d.filePath && u.lineNumber === d.lineNumber)
        ) {
          arr.push({
            filePath: d.filePath,
            lineNumber: d.lineNumber,
            kind: "css-alias",
            consumerLabel: declName,
            snippet: `${declName}: ${d.value}`,
          });
          aliasUsagesByTarget.set(refVar, arr);
        }
      }
    }
  }

  // Direct consumer usages per token (excluding token declaration alias lines)
  const directUsagesByToken = new Map<string, TokenRegistryUsage[]>();
  const directKeysByToken = new Map<string, Set<string>>();
  for (const ref of allTokenRefs) {
    const locKey = `${ref.filePath}:${ref.lineNumber}`;
    if (ref.kind === "css-var" && globalDeclLocToVar.get(locKey)?.has(ref.name)) {
      continue;
    }
    const keys = directKeysByToken.get(ref.name) ?? new Set<string>();
    const usageKey = `${locKey}:${ref.kind}:${ref.consumerLabel ?? ""}`;
    if (keys.has(`${locKey}`)) {
      // Allow adding usage sample if kind differs while deduplicating location key count
      const arr = directUsagesByToken.get(ref.name) ?? [];
      if (
        !arr.some(
          (u) =>
            u.filePath === ref.filePath &&
            u.lineNumber === ref.lineNumber &&
            u.kind === ref.kind
        )
      ) {
        arr.push({
          filePath: ref.filePath,
          lineNumber: ref.lineNumber,
          kind: ref.kind,
          ...(ref.consumerLabel ? { consumerLabel: ref.consumerLabel } : {}),
          snippet: ref.snippet,
        });
        directUsagesByToken.set(ref.name, arr);
      }
      continue;
    }
    keys.add(locKey);
    directKeysByToken.set(ref.name, keys);
    const arr = directUsagesByToken.get(ref.name) ?? [];
    if (
      !arr.some((u) => `${u.filePath}:${u.lineNumber}:${u.kind}:${u.consumerLabel ?? ""}` === usageKey)
    ) {
      arr.push({
        filePath: ref.filePath,
        lineNumber: ref.lineNumber,
        kind: ref.kind,
        ...(ref.consumerLabel ? { consumerLabel: ref.consumerLabel } : {}),
        snippet: ref.snippet,
      });
      directUsagesByToken.set(ref.name, arr);
    }
  }

  const classifyRegistryCategory = (
    name: string,
    valuesByTheme: TokenRegistryEntry["valuesByTheme"]
  ): { category: TokenCategory; subCategory?: TypographySubCategory } => {
    const hasColor = Boolean(
      valuesByTheme.root?.hex ||
        valuesByTheme.dark?.hex ||
        valuesByTheme.light?.hex ||
        valuesByTheme.themeBridge?.hex
    );
    const hasPx = Boolean(
      valuesByTheme.root?.px !== undefined ||
        valuesByTheme.dark?.px !== undefined ||
        valuesByTheme.light?.px !== undefined ||
        valuesByTheme.themeBridge?.px !== undefined
    );

    if (/font-size|text-size/i.test(name)) {
      return { category: "typography", subCategory: "font-size" };
    }
    if (/line-height|leading/i.test(name)) {
      return { category: "typography", subCategory: "line-height" };
    }
    if (/letter-spacing|tracking/i.test(name)) {
      return { category: "typography", subCategory: "letter-spacing" };
    }
    if (/^--font-/i.test(name) && !hasColor) {
      return /weight/i.test(name)
        ? { category: "typography" }
        : { category: "typography", subCategory: "font-family" };
    }
    if (hasColor) {
      return { category: "color" };
    }
    if (/^--text-(?:2xs|xs|sm|base|md|lg|xl|\d+xl)$/i.test(name) || (/^--text-/i.test(name) && hasPx)) {
      return { category: "typography", subCategory: "font-size" };
    }
    if (/shadow|elevation|glow/i.test(name)) return { category: "shadow" };
    if (/radius|rounded/i.test(name)) return { category: "radius" };
    if (/space|gap|pad|margin/i.test(name)) return { category: "spacing" };
    if (/^--z-|z-index|width|height|size|stroke-width|border-width/i.test(name)) {
      return { category: "geometry" };
    }
    return { category: "other" };
  };

  const tokenRegistry: TokenRegistryEntry[] = [];
  const tokenColorLabByName = new Map<
    string,
    { lab: ReturnType<typeof toOklab>; hexDark?: string; hexLight?: string }
  >();

  for (const [name, decls] of [...declsByNameAll.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const firstDecl = decls[0];
    const allDeclsBridge = decls.every((d) => d.themeContext === "theme-bridge");
    const allDeclsScoped = decls.every((d) => d.scope === "scoped");

    const rootDecl =
      regRootMap.get(name) ?? decls.find((d) => d.themeContext === "root");
    const darkDecl =
      regDarkMap.get(name) ?? decls.find((d) => d.themeContext === "dark");
    const lightDecl =
      regLightMap.get(name) ?? decls.find((d) => d.themeContext === "light");
    const bridgeDecl =
      regBridgeMap.get(name) ?? decls.find((d) => d.themeContext === "theme-bridge");

    const valuesByTheme: TokenRegistryEntry["valuesByTheme"] = {};
    const vRoot = resolveThemeSlot(rootDecl, regRootMap, rootCanvasColor);
    const vDark = resolveThemeSlot(darkDecl, regDarkMap, darkCanvasColor);
    const vLight = resolveThemeSlot(lightDecl, regLightMap, lightCanvasColor);
    const vBridge = resolveThemeSlot(bridgeDecl, regBridgeMap, darkCanvasColor ?? rootCanvasColor);
    if (vRoot) valuesByTheme.root = vRoot;
    if (vDark) valuesByTheme.dark = vDark;
    if (vLight) valuesByTheme.light = vLight;
    if (vBridge) valuesByTheme.themeBridge = vBridge;

    const { category, subCategory } = classifyRegistryCategory(name, valuesByTheme);
    const referencedVars = [
      ...new Set(decls.flatMap((d) => d.referencedVars)),
    ].sort();
    const aliasedBy = [...(aliasedByMap.get(name) ?? [])].sort();

    const directUsages = directUsagesByToken.get(name) ?? [];
    const directKeys = directKeysByToken.get(name) ?? new Set<string>();
    const transitiveKeys = new Set<string>();
    const bfsQueue = [...aliasedBy];
    const visitedAliases = new Set<string>([name]);
    while (bfsQueue.length > 0) {
      const aliasName = bfsQueue.shift()!;
      if (visitedAliases.has(aliasName)) continue;
      visitedAliases.add(aliasName);
      for (const dk of directKeysByToken.get(aliasName) ?? []) {
        if (!directKeys.has(dk)) transitiveKeys.add(dk);
      }
      for (const nextAlias of aliasedByMap.get(aliasName) ?? []) {
        if (!visitedAliases.has(nextAlias)) bfsQueue.push(nextAlias);
      }
    }

    const directUsageCount = directKeys.size;
    const transitiveUsageCount = transitiveKeys.size;
    const usageCount = directUsageCount + transitiveUsageCount;
    const usagesCombined: TokenRegistryUsage[] = [
      ...directUsages,
      ...(aliasUsagesByTarget.get(name) ?? []),
    ].slice(0, 25);

    const contrastPairs = contrastByTokenName.get(name) ?? [];
    const contrastFailCount = contrastPairs.filter((cp) => !cp.passesAll).length;
    const dupDiag = duplicateByTokenName.get(name);
    const isDuplicate = Boolean(dupDiag);
    const isForked = Boolean(dupDiag?.isForkedValue);
    const unused = !allDeclsBridge
      ? unusedTokenNameSet.has(name) || usageCount === 0
      : usageCount === 0;
    const matchingDerived = derivedByTokenName.get(name);
    const matchingHardcodedCount = matchingDerived?.occurrenceCount ?? 0;

    const tokPenalty =
      (isForked ? 30 : isDuplicate ? 10 : 0) +
      contrastFailCount * 25 +
      (!allDeclsBridge && unused ? 20 : 0) +
      (matchingHardcodedCount > 0 ? Math.min(20, matchingHardcodedCount * 2) : 0);
    const tokScore = Math.max(0, Math.min(100, 100 - tokPenalty));
    const tokIssueCount =
      (isForked || isDuplicate ? 1 : 0) +
      contrastFailCount +
      (!allDeclsBridge && unused ? 1 : 0) +
      (matchingHardcodedCount > 0 ? 1 : 0);
    const tokStatus: "healthy" | "warn" | "critical" =
      isForked || contrastFailCount > 0 || tokScore < 60
        ? "critical"
        : tokIssueCount > 0 || tokScore < 85
          ? "warn"
          : "healthy";

    const uniqueDecls = [];
    const seenDeclKeyReg = new Set<string>();
    for (const d of decls) {
      const k = `${d.filePath}:${d.lineNumber}:${d.themeContext}`;
      if (seenDeclKeyReg.has(k)) continue;
      seenDeclKeyReg.add(k);
      uniqueDecls.push({
        filePath: d.filePath,
        lineNumber: d.lineNumber,
        selector: d.selector,
        themeContext: d.themeContext,
        value: d.value,
      });
    }

    const lineageRole = tokenLineage.lineageRoleByName.get(name);
    const backing = tokenLineage.backingByName.get(name);
    const isUnbackedLiteral = backing === "unbacked-literal";

    const entry: TokenRegistryEntry = {
      name,
      tier: firstDecl.tier,
      ...(lineageRole ? { lineageRole } : {}),
      ...(backing ? { backing } : {}),
      category,
      ...(subCategory ? { subCategory } : {}),
      themeBridge: allDeclsBridge,
      scope: allDeclsScoped ? "scoped" : "global",
      filePath: firstDecl.filePath,
      lineNumber: firstDecl.lineNumber,
      declarations: uniqueDecls,
      valuesByTheme,
      referencedVars,
      aliasedBy,
      directUsageCount,
      transitiveUsageCount,
      usageCount,
      usages: usagesCombined,
      contrastPairs,
      ...(matchingDerived
        ? {
            matchingDerivedCluster: {
              representative: matchingDerived.representative,
              occurrenceCount: matchingDerived.occurrenceCount,
              distinctFileCount: matchingDerived.distinctFileCount,
              members: matchingDerived.members,
            },
          }
        : {}),
      health: {
        status: tokStatus,
        score: tokScore,
        issueCount: tokIssueCount,
        unused,
        isDuplicate,
        isForked,
        ...(isUnbackedLiteral ? { isUnbackedLiteral } : {}),
        contrastFailures: contrastFailCount,
        matchingHardcodedCount,
      },
      similarTokens: [],
    };
    tokenRegistry.push(entry);

    if (category === "color") {
      const primaryColorStr =
        valuesByTheme.dark?.resolved ??
        valuesByTheme.root?.resolved ??
        valuesByTheme.light?.resolved ??
        valuesByTheme.themeBridge?.resolved ??
        null;
      const rgba = parseResolvedColorForRegistry(primaryColorStr);
      if (rgba) {
        tokenColorLabByName.set(name, {
          lab: toOklab(rgba),
          hexDark: valuesByTheme.dark?.hex ?? valuesByTheme.root?.hex,
          hexLight: valuesByTheme.light?.hex,
        });
      }
    }
  }

  // Compute `similarTokens` for color (OKLab) and typography (px / font stack) entries
  const colorEntries = tokenRegistry.filter((t) => t.category === "color");
  for (const a of colorEntries) {
    const aLab = tokenColorLabByName.get(a.name);
    if (!aLab) continue;
    const sims: TokenSimilarMatch[] = [];
    for (const b of colorEntries) {
      if (a.name === b.name) continue;
      if (!a.themeBridge && b.themeBridge) continue;
      if (a.referencedVars.includes(b.name) || b.referencedVars.includes(a.name)) continue;
      const bLab = tokenColorLabByName.get(b.name);
      if (!bLab) continue;
      const dist = oklabDistance(aLab.lab, bLab.lab);
      if (dist > 0.045) continue;
      const distRounded = Math.round(dist * 1000) / 1000;
      sims.push({
        name: b.name,
        tier: b.tier,
        themeContext: b.declarations[0]?.themeContext,
        distance: distRounded,
        reason:
          distRounded === 0
            ? "Identical resolved color value"
            : `Near-identical OKLab color (ΔE ${distRounded})`,
        usageCount: b.usageCount,
        ...(bLab.hexDark ? { hexDark: bLab.hexDark } : {}),
        ...(bLab.hexLight ? { hexLight: bLab.hexLight } : {}),
      });
    }
    sims.sort(
      (x, y) =>
        (x.distance ?? 1) - (y.distance ?? 1) ||
        y.usageCount - x.usageCount ||
        x.name.localeCompare(y.name)
    );
    a.similarTokens = sims.slice(0, 5);
  }

  const typographyEntries = tokenRegistry.filter((t) => t.category === "typography");
  const primaryValueOf = (t: TokenRegistryEntry): TokenThemeResolvedValue | undefined =>
    t.valuesByTheme.root ??
    t.valuesByTheme.dark ??
    t.valuesByTheme.light ??
    t.valuesByTheme.themeBridge;
  for (const a of typographyEntries) {
    const aVal = primaryValueOf(a);
    if (!aVal) continue;
    const sims: TokenSimilarMatch[] = [];
    for (const b of typographyEntries) {
      if (a.name === b.name) continue;
      if (!a.themeBridge && b.themeBridge) continue;
      if (a.referencedVars.includes(b.name) || b.referencedVars.includes(a.name)) continue;
      if (a.subCategory !== b.subCategory) continue;
      const bVal = primaryValueOf(b);
      if (!bVal) continue;
      if (a.subCategory === "font-size" && aVal.px !== undefined && bVal.px !== undefined) {
        const pxDiff = Math.round(Math.abs(aVal.px - bVal.px) * 100) / 100;
        if (pxDiff > 2) continue;
        sims.push({
          name: b.name,
          tier: b.tier,
          themeContext: b.declarations[0]?.themeContext,
          pxDiff,
          reason:
            pxDiff === 0
              ? `Identical size (${bVal.px}px)`
              : `Within ${pxDiff}px (${bVal.px}px vs ${aVal.px}px)`,
          usageCount: b.usageCount,
        });
      } else {
        const aNorm = (aVal.resolved ?? aVal.raw).replace(/\s+/g, " ").trim().toLowerCase();
        const bNorm = (bVal.resolved ?? bVal.raw).replace(/\s+/g, " ").trim().toLowerCase();
        const aNum = Number.parseFloat(aNorm);
        const bNum = Number.parseFloat(bNorm);
        const sameNumeric =
          Number.isFinite(aNum) &&
          Number.isFinite(bNum) &&
          Math.abs(aNum - bNum) <= 0.12 &&
          !/family/i.test(a.subCategory ?? "");
        const aHead = aNorm.split(",")[0]?.trim() ?? "";
        const bHead = bNorm.split(",")[0]?.trim() ?? "";
        if (aNorm === bNorm || (aHead && aHead === bHead) || sameNumeric) {
          sims.push({
            name: b.name,
            tier: b.tier,
            themeContext: b.declarations[0]?.themeContext,
            reason:
              aNorm === bNorm
                ? "Identical resolved typography value"
                : `Shared ${a.subCategory ?? "typography"} base (${bNorm})`,
            usageCount: b.usageCount,
          });
        }
      }
    }
    sims.sort(
      (x, y) =>
        (x.pxDiff ?? 0) - (y.pxDiff ?? 0) ||
        y.usageCount - x.usageCount ||
        x.name.localeCompare(y.name)
    );
    a.similarTokens = sims.slice(0, 5);
  }

  const mergeDecisions = readMergeDecisions(ctx.repoPath);

  const report: DesignSystemAnalysisReport = {
    repoId: ctx.repoId,
    repoName: ctx.repoName,
    system: systemInfo,
    coverage: {
      unsupportedFiles,
      contrastUnresolved,
      tokensOutsideSystem,
      ...(skippedPlannedFrontendPackages.length > 0
        ? { skippedPlannedPackages: skippedPlannedFrontendPackages }
        : {}),
      notes: coverageNotes,
    },
    derivedTokens,
    summary: {
      cssFilesScanned: parsedCssList.length,
      componentFilesScanned: scannedFiles.size,
      componentsProfiled: componentProfiles.length,
      routeCount: tierCounts.ROUTE,
      templateCount: tierCounts.TEMPLATE,
      organismCount: tierCounts.ORGANISM,
      moleculeCount: tierCounts.MOLECULE,
      atomCount: tierCounts.ATOM,
      utilityCount: tierCounts.UTILITY,
      structuralJsxCloneCount: structuralJsxClones.length,
      bypassedAtomCount: bypassedAtoms.length,
      siblingAtomOverlapCount: siblingAtomOverlaps.length,
      nestedInteractiveCount: nestedInteractive.length,
      unextractedShapeCount: unextractedShapes.length,
      parallelTwinGroupCount: parallelTwins.length,
      callSiteOverrideCount: callSiteOverrides.length,
      propApiDriftGroupCount: propApiDrift.length,
      agentExtendabilityScore: overallExtendabilityScore,
      agentExtendabilityGrade: extendabilityGrade,
      totalDefinedTokens: definedTokenNames.size,
      primitiveTokenCount: primitiveTokens.size,
      semanticTokenCount: semanticTokens.size,
      componentTokenCount: componentTokens.size,
      themeBridgeTokenCount: themeBridgeTokens.size,
      unbackedSemanticTokenCount: tokenLineage.unbackedSemanticTokens.length,
      themeSymmetryIssueCount: tokenLineage.themeSymmetryIssues.length,
      undefinedTokenCount: undefinedTokens.length,
      undefinedCssClassCount: undefinedCssClasses.length,
      duplicateTokenCount: duplicateTokens.length,
      forkedTokenCount: duplicateTokens.filter((d) => d.isForkedValue).length,
      unusedTokenCount: unusedTokens.length,
      contrastPairsAudited: contrastAudits.length,
      contrastCandidateCount,
      contrastFailureCount: contrastFailures.length,
      contrastPairsUnresolved: contrastUnresolved.length,
      hardcodedLiteralCount: literalPool.length,
      derivedTokenProposalCount: derivedTokens.length,
      invariantViolationCount: invariantViolations.length,
      composabilityIssueCount: composabilityIssues.length,
      frontendPackageCount: scope.includedDirs.length,
      unsupportedFileCount,
      arbitraryTailwindCount,
      magicSpacingCount,
      primitiveScaleSkipCount,
      inlineStyleLiteralCount,
      canvasCssSlotCount,
      canvasTsConstSlotCount,
      canvasLiteralSlotCount,
      rawDomPrimitiveCount,
      atomicConsolidationGroupCount: atomicConsolidation.length,
      dynamicClassPrefixCount: allDynamicClassPrefixes.size,
      unusedCssSelectorCount: unusedCssSelectors.length,
      typographyTupleCount: typographyAudit.typographyTuples.length,
      typographyDriftRoleCount: typographyAudit.typographyRoleClusters.length,
      contextualOverrideCount: typographyAudit.contextualStyleOverrides.length,
      conventionBreakdown,
    },
    routeComposition,
    atomicHierarchy,
    alignmentAudit,
    dryAudit,
    agentExtendability,
    tokenCatalog: {
      primitive: [...primitiveTokens].sort(),
      semantic: [...semanticTokens].sort(),
      component: [...componentTokens].sort(),
      themeBridge: [...themeBridgeTokens].sort(),
    },
    tokenRegistry,
    mergeDecisions,
    diagnostics: {
      undefinedTokens,
      undefinedCssClasses,
      duplicateTokens,
      unusedTokens,
      unbackedSemanticTokens: tokenLineage.unbackedSemanticTokens,
      themeSymmetryIssues: tokenLineage.themeSymmetryIssues,
      typographyTuples: typographyAudit.typographyTuples,
      typographyRoleClusters: typographyAudit.typographyRoleClusters,
      contextualStyleOverrides: typographyAudit.contextualStyleOverrides,
      contrastFailures,
      contrastAudits,
      unusedCssSelectors,
      dynamicClassPrefixes: [...allDynamicClassPrefixes].sort(),
      hardcodedCssLiterals: parsedCssList.flatMap((sheet) => sheet.literals),
    },
    atomicConsolidation,
    components: componentProfiles,
  };

  // Plugin Presentation Contract: what the HUD / inspector show, built from the finished report
  const { records: findingRecords } = collectDesignSystemFindings(report);
  attachDesignSystemPresentations(
    report,
    componentOverlays,
    { path: resolveBaselinePath(ctx.repoPath, config.baseline.path) },
    findingRecords,
    (shortKey) => {
      const m = computeMeasures(
        componentProfiles.filter((p) => p.packageName === shortKey),
        false
      );
      const sum = summarizeMeasures(m);
      return { score: sum.score, grade: sum.grade, notes: sum.notes, pillars: m };
    }
  );

  return {
    report,
    overlays: componentOverlays,
  };
}

// ---------------------------------------------------------------------------
// 6. Registered `ChompPlugin` Definition (`design-system`)
// ---------------------------------------------------------------------------

/**
 * Builds the `design-system` plugin. `configOverrides` is merged over `chomp.config.json` → `designSystem`
 * and the built-in defaults (used by tests and programmatic callers; the registered plugin uses none).
 */
export function createDesignSystemPlugin(
  configOverrides?: Partial<DesignSystemConfig>
): ChompPlugin {
  return {
    name: "design-system",
    version: "2.1.0",
    displayName: "Design system",
    order: 30,
    layer: "L1_DESIGN_SYSTEM",
    legacySources: ["design-audit"],
    description:
      "Audits design tokens, color contrast, styling conventions, and shared components.",
    checkApplicability: (repoPath: string) => {
      const { frontendPackages } = detectFrontendPackagesInRepo(repoPath, configOverrides);
      if (frontendPackages.length === 0) {
        return {
          applicable: false,
          reason: "Not applicable — no frontend packages detected",
          hudStatus: "No frontend packages found",
        };
      }
      return { applicable: true };
    },
    accepts: (filePath: string) =>
      isSupportedStylesheetFile(filePath) ||
      isPreprocessedUiComponentFile(filePath) ||
      UNSUPPORTED_UI_EXTENSIONS.some((e) => filePath.endsWith(e)) ||
      ((filePath.endsWith(".tsx") ||
        filePath.endsWith(".ts") ||
        filePath.endsWith(".jsx") ||
        filePath.endsWith(".js")) &&
        !filePath.endsWith(".d.ts")),
    extract: (ctx: ChompPluginContext) => {
      const { report, overlays } = analyzeRepositoryDesignSystem(ctx, { configOverrides });
      return {
        overlays,
        summary: {
          ...report.summary,
          report,
        },
      };
    },
  };
}

export const designSystemPlugin: ChompPlugin = createDesignSystemPlugin();

// ---------------------------------------------------------------------------
// 7. Closed-Loop Frontend Agent Gate ("Query Before Write, Diff After Write")
// ---------------------------------------------------------------------------

export interface DesignSystemAdvisoryFinding {
  kind: "bypassedAtomAdvisory" | "callSiteOverride";
  filePath: string;
  lineNumber: number;
  component?: string;
  label: string;
  recommendation?: string;
}

/**
 * Flattens a report into deterministic invariant identity-keyed findings (no line numbers)
 * plus the set of failing contrast `pairId::theme` identities and non-blocking advisories.
 * Only deterministic invariants enter `records` (`baseline.counts`), preventing heuristic
 * suggestions (`role="button"` on non-button elements, `<dl>` without `<DescriptionList>`,
 * `callSiteOverrides`) from triggering blocking `WARN` gates.
 */
export function collectDesignSystemFindings(
  report: DesignSystemAnalysisReport,
  options?: { waivers?: RepoWaiverMatcher },
): {
  records: FindingRecord[];
  failingContrast: string[];
  advisories: DesignSystemAdvisoryFinding[];
} {
  const records: FindingRecord[] = [];
  const advisories: DesignSystemAdvisoryFinding[] = [];
  const waivers = options?.waivers;

  const isWaived = (
    rules: readonly string[],
    filePath: string,
    lineNumber?: number,
    symbol?: string,
  ): boolean =>
    Boolean(
      waivers?.match({
        rules,
        filePath,
        lineNumber,
        symbol,
      }),
    );

  for (const u of report.diagnostics.undefinedTokens) {
    for (const occ of u.occurrences) {
      if (isWaived(["undefined-token", `undefined-token:${u.name}`], occ.filePath, occ.lineNumber)) {
        continue;
      }
      records.push({
        category: "undefinedToken",
        key: findingKey("undefinedToken", occ.filePath, "", u.name),
        filePath: occ.filePath,
        lineNumber: occ.lineNumber,
        label: u.name,
        snippet: occ.snippet,
      });
    }
  }

  for (const uc of report.diagnostics.undefinedCssClasses ?? []) {
    for (const occ of uc.occurrences) {
      if (
        isWaived(
          ["undefined-token", "undefined-css-class"],
          occ.filePath,
          occ.lineNumber,
          occ.componentName,
        )
      ) {
        continue;
      }
      records.push({
        category: "undefinedToken",
        key: findingKey("undefinedToken", occ.filePath, occ.componentName ?? "", `class:${uc.className}`),
        filePath: occ.filePath,
        lineNumber: occ.lineNumber,
        label: `.${uc.className}`,
        snippet: occ.snippet,
      });
    }
  }

  for (const comp of report.components) {
    for (const ms of comp.magicSpacingUtilities ?? []) {
      if (isWaived(["arbitrary-tailwind", "magic-spacing"], ms.filePath, ms.lineNumber, comp.label)) {
        continue;
      }
      records.push({
        category: "arbitraryTailwind",
        key: findingKey("arbitraryTailwind", ms.filePath, comp.label, ms.className),
        filePath: ms.filePath,
        lineNumber: ms.lineNumber,
        label: ms.className,
        snippet: ms.snippet,
      });
    }
    for (const ni of comp.nestedInteractive ?? []) {
      if (isWaived(["composability"], ni.filePath, ni.lineNumber, comp.label)) continue;
      records.push({
        category: "composability",
        key: findingKey("composability", ni.filePath, comp.label, `nested:${ni.outerTag}>${ni.innerTag}`),
        filePath: ni.filePath,
        lineNumber: ni.lineNumber,
        label: `nested ${ni.innerTag} inside ${ni.outerTag}`,
        snippet: ni.snippet,
      });
    }
    for (const ov of comp.siblingAtomOverlaps ?? []) {
      if (
        isWaived(
          ["raw-primitive", `raw-primitive:${ov.atomTarget}`],
          ov.filePath,
          ov.lineNumber,
          comp.label,
        )
      ) {
        continue;
      }
      records.push({
        category: "rawPrimitive",
        key: findingKey("rawPrimitive", ov.filePath, comp.label, `overlap:${ov.atomTarget}`),
        filePath: ov.filePath,
        lineNumber: ov.lineNumber,
        label: `overlapping ${ov.atomTarget} atom in ${comp.label}`,
        snippet: ov.snippet,
      });
    }
    for (const tw of comp.arbitraryTailwind) {
      if (isWaived(["arbitrary-tailwind"], tw.filePath, tw.lineNumber, comp.label)) continue;
      records.push({
        category: "arbitraryTailwind",
        key: findingKey("arbitraryTailwind", tw.filePath, comp.label, tw.className),
        filePath: tw.filePath,
        lineNumber: tw.lineNumber,
        label: tw.className,
        snippet: tw.snippet,
      });
    }
    for (const skip of comp.primitiveScaleSkips) {
      if (isWaived(["primitive-skip"], skip.filePath, skip.lineNumber, comp.label)) continue;
      records.push({
        category: "primitiveSkip",
        key: findingKey("primitiveSkip", skip.filePath, comp.label, skip.tokenOrClass),
        filePath: skip.filePath,
        lineNumber: skip.lineNumber,
        label: skip.tokenOrClass,
        snippet: skip.snippet,
      });
    }
    for (const lit of comp.inlineStyleLiterals) {
      if (isWaived(["hardcoded-literal", "inline-style"], lit.filePath, lit.lineNumber, comp.label)) {
        continue;
      }
      const label = `${lit.property}: ${lit.value}`;
      records.push({
        category: "hardcodedLiteral",
        key: findingKey("hardcodedLiteral", lit.filePath, comp.label, `inline:${label}`),
        filePath: lit.filePath,
        lineNumber: lit.lineNumber,
        label,
        snippet: lit.snippet,
      });
    }
    for (const lit of comp.canvasProvenance.literals) {
      if (isWaived(["hardcoded-literal", "canvas-literal"], lit.filePath, lit.lineNumber, comp.label)) {
        continue;
      }
      const label = `${lit.slot}.${lit.prop}=${lit.value}`;
      records.push({
        category: "hardcodedLiteral",
        key: findingKey("hardcodedLiteral", lit.filePath, comp.label, `canvas:${label}`),
        filePath: lit.filePath,
        lineNumber: lit.lineNumber,
        label,
        snippet: lit.snippet,
      });
    }
    for (const lit of comp.literalValues) {
      if (lit.surface === "tailwind-arbitrary") continue; // counted as arbitraryTailwind
      if (isWaived(["hardcoded-literal"], lit.filePath, lit.lineNumber, comp.label)) continue;
      const label = `${lit.context ? `${lit.context}: ` : ""}${lit.value}`;
      records.push({
        category: "hardcodedLiteral",
        key: findingKey("hardcodedLiteral", lit.filePath, comp.label, `${lit.surface}:${label}`),
        filePath: lit.filePath,
        lineNumber: lit.lineNumber,
        label,
        snippet: lit.snippet,
      });
    }
    for (const v of comp.invariantViolations) {
      if (isWaived(["invariant-violation"], v.filePath, v.lineNumber, comp.label)) continue;
      const label = `<${v.childComponent} ${v.prop}="${v.value}">`;
      records.push({
        category: "invariantViolation",
        key: findingKey("invariantViolation", v.filePath, comp.label, label),
        filePath: v.filePath,
        lineNumber: v.lineNumber,
        label,
        snippet: v.snippet,
      });
    }
    for (const c of comp.composabilityIssues) {
      if (isWaived(["composability", c.kind], c.filePath, c.lineNumber, comp.label)) continue;
      records.push({
        category: "composability",
        key: findingKey("composability", c.filePath, comp.label, `${c.kind}:${c.detail}`),
        filePath: c.filePath,
        lineNumber: c.lineNumber,
        label: `${c.kind}: ${c.detail}`,
        ...(c.snippet ? { snippet: c.snippet } : {}),
      });
    }
  }

  for (const lit of report.diagnostics.hardcodedCssLiterals) {
    if (isWaived(["hardcoded-literal"], lit.filePath, lit.lineNumber)) continue;
    const label = `${lit.context ? `${lit.context}: ` : ""}${lit.value}`;
    records.push({
      category: "hardcodedLiteral",
      key: findingKey("hardcodedLiteral", lit.filePath, "", `css:${label}`),
      filePath: lit.filePath,
      lineNumber: lit.lineNumber,
      label,
      snippet: lit.snippet,
    });
  }

  for (const b of report.alignmentAudit.bypassedAtoms) {
    if (
      isWaived(
        ["raw-primitive", "bypassed-atom", `raw-primitive:${b.atomTarget}`],
        b.filePath,
        b.lineNumber,
        b.bypassingComponent,
      )
    ) {
      continue;
    }
    if (b.tier === "advisory") {
      advisories.push({
        kind: "bypassedAtomAdvisory",
        filePath: b.filePath,
        lineNumber: b.lineNumber,
        component: b.bypassingComponent,
        label: `advisory ${b.atomTarget} candidate in ${b.bypassingComponent}`,
        recommendation: b.recommendation,
      });
      continue;
    }
    records.push({
      category: "rawPrimitive",
      key: findingKey("rawPrimitive", b.filePath, b.bypassingComponent, b.atomTarget),
      filePath: b.filePath,
      lineNumber: b.lineNumber,
      label: `raw ${b.atomTarget} in ${b.bypassingComponent}`,
      snippet: b.snippet,
    });
  }
  for (const o of report.alignmentAudit.callSiteOverrides) {
    if (isWaived(["call-site-override"], o.filePath, o.lineNumber, o.parentComponent)) {
      continue;
    }
    advisories.push({
      kind: "callSiteOverride",
      filePath: o.filePath,
      lineNumber: o.lineNumber,
      component: o.parentComponent,
      label: `${o.parentComponent} overrides <${o.childComponent}> (${o.overrideKind}: ${o.details.join(", ")})`,
    });
  }

  const failingContrast: string[] = [];
  for (const c of report.diagnostics.contrastFailures) {
    if (c.filePath && isWaived(["contrast", "contrast-failure"], c.filePath, c.lineNumber)) {
      continue;
    }
    for (const theme of ["root", "light", "dark"] as const) {
      const r = c[theme];
      if (r && !r.passes) failingContrast.push(`${c.pairId}::${theme}`);
    }
  }
  failingContrast.sort();

  return { records, failingContrast, advisories };
}

export interface AuditDesignSystemOptions {
  repoPath: string;
  repoId?: string;
  repoName?: string;
  dbPath?: string;
  graph?: RepresentationGraph;
  packageName?: string;
  searchTerm?: string;
  /** Refreshes the `entity_overlays` *display* layer. Never affects the diff baseline. */
  persistOverlays?: boolean;
  limit?: number;
  /** Writes (or replaces) the pinned diff baseline snapshot from this audit. */
  setBaseline?: boolean;
  /** Override the baseline snapshot path (default: `designSystem.baseline.path`). */
  baselinePath?: string;
  /**
   * When true (default), a *missing* baseline is only auto-pinned if the in-scope working tree is clean;
   * otherwise pinning is refused (a baseline cut from uncommitted drift would hide that drift).
   * Explicit `setBaseline` always pins and records `workingTreeDirty`.
   */
  requireCleanTree?: boolean;
  /** When true (default), automatically pins a missing baseline if the working tree is clean. */
  autoPinCleanBaseline?: boolean;
  /** Injectable working-tree check (tests). Default: `git status` over the in-scope frontend directories. */
  workingTreeCheck?: (repoPath: string, dirs: string[]) => WorkingTreeCheck;
  configOverrides?: Partial<DesignSystemConfig>;
}

export interface DesignSystemBaselineStatus {
  path: string;
  exists: boolean;
  /** True when this call created the baseline because none existed. */
  bootstrapped: boolean;
  /** True when this call wrote (created or replaced) the baseline. */
  written: boolean;
  /** True when no baseline exists and pinning was refused because the in-scope working tree has uncommitted changes. */
  refused?: boolean;
  /** Uncommitted in-scope paths that caused the refusal (or were present when a dirty tree was pinned explicitly). */
  dirtyFiles?: string[];
  createdAt?: string;
  commitSha?: string;
  note?: string;
}

function buildBaselineSnapshot(
  report: DesignSystemAnalysisReport,
  pluginVersion: string,
  commitSha: string | undefined,
  workingTreeDirty?: boolean,
  waivers?: RepoWaiverMatcher,
): DesignSystemBaselineSnapshot {
  const { records, failingContrast } = collectDesignSystemFindings(report, { waivers });
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    pluginVersion,
    ...(commitSha ? { commitSha } : {}),
    ...(workingTreeDirty ? { workingTreeDirty: true } : {}),
    mode: report.system.mode,
    counts: countFindings(records),
    failingContrast,
    totals: totalsByCategory(records),
  };
}

export async function auditDesignSystem(
  options: AuditDesignSystemOptions
) {
  const maxItems = Math.max(1, Math.min(options.limit ?? 25, 1000));
  const plugin = createDesignSystemPlugin(options.configOverrides);
  const pluginResult = await runChompPlugin(plugin, {
    repoPath: options.repoPath,
    repoId: options.repoId,
    repoName: options.repoName,
    dbPath: options.dbPath,
    graph: options.graph,
    persist: options.persistOverlays ?? true,
  });

  const fullReport = pluginResult.summary.report as DesignSystemAnalysisReport;
  const pkgFilter = options.packageName?.trim();
  const searchFilter = options.searchTerm?.trim().toLowerCase();

  // Pinned diff baseline: created if absent, replaced only on explicit request
  const repoPath = resolve(options.repoPath);
  const resolvedConfig = resolveDesignSystemConfig(repoPath, options.configOverrides);
  const baselinePath = options.baselinePath
    ? resolve(repoPath, options.baselinePath)
    : resolveBaselinePath(repoPath, resolvedConfig.config.baseline.path);
  const existingBaseline = readBaselineSnapshot(baselinePath);
  const scopeDirs = [
    ...new Set(fullReport.system.packages.filter((p) => p.frontend).map((p) => p.dir)),
  ];
  const explicit = options.setBaseline === true;
  const dsSettings = loadPluginSettings(repoPath, "design-system");
  const autoPinClean = options.autoPinCleanBaseline ?? (dsSettings.autoPinCleanBaseline !== false);
  const needsBootstrap = existingBaseline === null && !explicit && autoPinClean;
  const requireClean = options.requireCleanTree !== false;
  // Only inspect the tree when we are about to pin something
  const tree: WorkingTreeCheck | null =
    explicit || needsBootstrap
      ? (options.workingTreeCheck ?? checkWorkingTreeClean)(repoPath, [
          ...scopeDirs,
          "chomp.config.json",
        ])
      : null;

  const totalScannedFiles =
    fullReport.summary.cssFilesScanned + fullReport.summary.componentFilesScanned;
  const skippedPlannedPkgs = fullReport.coverage.skippedPlannedPackages ?? [];
  const primaryConfigWarning = fullReport.system.configWarnings[0];

  let baselineStatus: DesignSystemBaselineStatus;
  if ((explicit || needsBootstrap) && totalScannedFiles === 0) {
    baselineStatus = {
      path: baselinePath,
      exists: existingBaseline !== null,
      bootstrapped: false,
      written: false,
      refused: true,
      note:
        skippedPlannedPkgs.length > 0
          ? `Refused to pin an empty design-system baseline because 0 files were scanned after skipping ${skippedPlannedPkgs.length} planned frontend package(s) (${skippedPlannedPkgs.map((p) => `\`${p}\``).join(", ")}). Switch to \`feat/<slug>\` or run \`chomp_plan_architecture({ action: "graduate" })\` before pinning a baseline.`
          : "Refused to pin an empty design-system baseline because 0 in-scope frontend files (CSS or components) were scanned.",
    };
  } else if (needsBootstrap && requireClean && tree?.clean === false) {
    baselineStatus = {
      path: baselinePath,
      exists: false,
      bootstrapped: false,
      written: false,
      refused: true,
      dirtyFiles: tree.dirtyFiles,
      note: `No baseline is pinned and the in-scope working tree has uncommitted changes (${tree.dirtyFiles.slice(0, 5).join(", ")}${tree.dirtyFiles.length > 5 ? ", …" : ""}). Pinning now would hide that drift inside the baseline, so it was refused. Commit or stash the changes and re-audit, or pin deliberately with set_baseline (\`chomp plugin baseline\`). chomp_diff_design_system returns NO_BASELINE until then.`,
    };
  } else if (explicit || needsBootstrap) {
    const dirty = tree?.clean === false;
    const snapshot = buildBaselineSnapshot(
      fullReport,
      pluginResult.pluginVersion,
      tree?.commitSha,
      dirty,
      createRepoWaiverMatcher(repoPath),
    );
    writeBaselineSnapshot(baselinePath, snapshot);
    baselineStatus = {
      path: baselinePath,
      exists: true,
      bootstrapped: needsBootstrap,
      written: true,
      createdAt: snapshot.createdAt,
      ...(tree?.commitSha ? { commitSha: tree.commitSha } : {}),
      ...(dirty ? { dirtyFiles: tree!.dirtyFiles } : {}),
      note: dirty
        ? "Baseline pinned explicitly from a working tree with uncommitted in-scope changes (recorded as workingTreeDirty); drift present in those changes is now part of the baseline."
        : tree?.clean === null
          ? needsBootstrap
            ? "No baseline existed, so this audit pinned the current tree. Working-tree cleanliness could not be verified (not a git repo, or git unavailable)."
            : "Baseline replaced on explicit request. Working-tree cleanliness could not be verified."
          : needsBootstrap
            ? "No baseline existed; pinned from a clean working tree."
            : "Baseline replaced from a clean working tree on explicit request.",
    };
  } else if (existingBaseline === null) {
    baselineStatus = {
      path: baselinePath,
      exists: false,
      bootstrapped: false,
      written: false,
      note: "Auto-pinning clean baseline is disabled in design-system settings; pin explicitly with set_baseline or `chomp plugin baseline`.",
    };
  } else {
    baselineStatus = {
      path: baselinePath,
      exists: true,
      bootstrapped: false,
      written: false,
      createdAt: existingBaseline.createdAt,
      ...(existingBaseline.commitSha ? { commitSha: existingBaseline.commitSha } : {}),
      ...(existingBaseline.workingTreeDirty
        ? { note: "The pinned baseline was cut from a dirty working tree (workingTreeDirty)." }
        : {}),
    };
  }

  let filteredComponents = fullReport.components;
  if (pkgFilter) {
    filteredComponents = filteredComponents.filter((c) =>
      packageMatchesFilter(c.packageName, c.filePath, pkgFilter)
    );
  }
  if (searchFilter) {
    filteredComponents = filteredComponents.filter(
      (c) =>
        c.label.toLowerCase().includes(searchFilter) ||
        c.name.toLowerCase().includes(searchFilter) ||
        c.filePath.toLowerCase().includes(searchFilter) ||
        c.entityId.toLowerCase().includes(searchFilter) ||
        c.atomicCandidates.some((a) => a.toLowerCase().includes(searchFilter))
    );
  }

  // Recommend top hotspot component node IDs for optional Active View highlighting
  const hotspotScore = (c: ComponentDesignProfile) =>
    c.undefinedTokens.length * 5 +
    c.arbitraryTailwind.length * 2 +
    c.primitiveScaleSkips.length * 2 +
    c.canvasProvenance.literalCount * 2 +
    c.invariantViolations.length * 3 +
    c.composabilityIssues.length * 2 +
    c.rawDomPrimitives.length;
  const recommendedHighlightNodeIds = [...filteredComponents]
    .sort((a, b) => hotspotScore(b) - hotspotScore(a))
    .filter((c) => hotspotScore(c) > 0)
    .slice(0, 12)
    .map((c) => c.entityId);

  return {
    ...(primaryConfigWarning ? { configWarning: primaryConfigWarning } : {}),
    plugin: {
      name: pluginResult.pluginName,
      version: pluginResult.pluginVersion,
      layer: pluginResult.layer,
      runId: pluginResult.runId,
      overlaysPersisted: pluginResult.overlayCount,
      durationMs: pluginResult.durationMs,
    },
    system: fullReport.system,
    coverage: fullReport.coverage,
    baseline: baselineStatus,
    summary: fullReport.summary,
    routeComposition: fullReport.routeComposition,
    atomicHierarchy: fullReport.atomicHierarchy,
    alignmentAudit: {
      bypassedAtoms: fullReport.alignmentAudit.bypassedAtoms.slice(0, maxItems),
      siblingAtomOverlaps: fullReport.alignmentAudit.siblingAtomOverlaps.slice(0, maxItems),
      nestedInteractive: fullReport.alignmentAudit.nestedInteractive.slice(0, maxItems),
      unextractedShapes: fullReport.alignmentAudit.unextractedShapes.slice(0, maxItems),
      parallelTwins: fullReport.alignmentAudit.parallelTwins.slice(0, maxItems),
      callSiteOverrides: fullReport.alignmentAudit.callSiteOverrides.slice(
        0,
        maxItems
      ),
      propApiDrift: fullReport.alignmentAudit.propApiDrift.slice(0, maxItems),
      invariantViolations: fullReport.alignmentAudit.invariantViolations.slice(0, maxItems),
      composabilityIssues: fullReport.alignmentAudit.composabilityIssues.slice(0, maxItems),
    },
    dryAudit: {
      structuralJsxClones: fullReport.dryAudit.structuralJsxClones.slice(
        0,
        maxItems
      ),
      atomicConsolidation: fullReport.dryAudit.atomicConsolidation,
      duplicateCssTokens: fullReport.dryAudit.duplicateCssTokens.slice(
        0,
        maxItems
      ),
    },
    derivedTokens: fullReport.derivedTokens.slice(0, maxItems),
    agentExtendability: fullReport.agentExtendability,
    tokenCatalog: fullReport.tokenCatalog,
    tokenRegistry: fullReport.tokenRegistry,
    mergeDecisions: readMergeDecisions(repoPath),
    atomicConsolidation: fullReport.atomicConsolidation,
    diagnostics: {
      undefinedTokens: fullReport.diagnostics.undefinedTokens.slice(0, maxItems),
      undefinedCssClasses: fullReport.diagnostics.undefinedCssClasses.slice(0, maxItems),
      duplicateTokens: fullReport.diagnostics.duplicateTokens.slice(0, maxItems),
      unusedTokens: fullReport.diagnostics.unusedTokens.slice(0, maxItems),
      unbackedSemanticTokens: fullReport.diagnostics.unbackedSemanticTokens.slice(0, maxItems),
      themeSymmetryIssues: fullReport.diagnostics.themeSymmetryIssues.slice(0, maxItems),
      typographyTuples: fullReport.diagnostics.typographyTuples.slice(0, maxItems),
      typographyRoleClusters: fullReport.diagnostics.typographyRoleClusters.slice(0, maxItems),
      contextualStyleOverrides: fullReport.diagnostics.contextualStyleOverrides.slice(0, maxItems),
      contrastFailures: fullReport.diagnostics.contrastFailures.slice(0, maxItems),
      contrastAudits: fullReport.diagnostics.contrastAudits.slice(0, maxItems),
      dynamicClassPrefixes: fullReport.diagnostics.dynamicClassPrefixes,
      unusedCssSelectors: fullReport.diagnostics.unusedCssSelectors.slice(
        0,
        maxItems
      ),
      hardcodedCssLiteralCount: fullReport.diagnostics.hardcodedCssLiterals.length,
    },
    components: filteredComponents.slice(0, maxItems),
    recommendedHighlightNodeIds,
    agentGuidance: [
      ...(primaryConfigWarning ? [`WARNING: ${primaryConfigWarning}`] : []),
      `System audited in ${fullReport.system.mode} mode (${fullReport.system.modeReason}); ${fullReport.system.packages.filter((p) => p.frontend).length} frontend package(s) in scope.`,
      ...fullReport.agentExtendability.pavedRoadBlueprint.extensionRules,
      "QUERY BEFORE WRITE ([PAT-MCP-08], [PAT-VIS-21]): Reuse tokens from `tokenCatalog.semantic` / `agentExtendability.pavedRoadBlueprint.canonicalTokensByRole`, building blocks from `reusableBuildingBlocks`, and `derivedTokens[].existingTokenMatch` instead of introducing raw hex/px literals or inline DOM primitives.",
      "VERIFY AFTER WRITE: After editing CSS or React/TSX components, call `chomp_diff_design_system` (and `chomp_get_diff`) to confirm no newly introduced undefined `var(--*)` tokens, arbitrary values, raw literals, bypassed atoms, composability issues or contrast regressions against the pinned baseline.",
      ...(fullReport.coverage.notes.length > 0
        ? [`COVERAGE: ${fullReport.coverage.notes.join(" ")}`]
        : []),
    ],
  };
}

export function formatCompactDesignSystemAudit(
  report: Awaited<ReturnType<typeof auditDesignSystem>>,
  options?: {
    verbose?: boolean;
    hasSearchTerm?: boolean;
    maxSemanticTokens?: number;
  },
) {
  if (options?.verbose) {
    return report;
  }

  const maxSemanticTokens = options?.maxSemanticTokens ?? 60;
  const hasSearchTerm = Boolean(options?.hasSearchTerm);

  const valueByTokenName = new Map<string, string>();
  for (const entry of report.tokenRegistry) {
    const val =
      entry.declarations[0]?.value ??
      entry.valuesByTheme.root?.raw ??
      entry.valuesByTheme.dark?.raw ??
      entry.valuesByTheme.light?.raw ??
      entry.valuesByTheme.themeBridge?.raw ??
      "";
    if (!valueByTokenName.has(entry.name)) {
      valueByTokenName.set(entry.name, val);
    }
  }

  const seenTokens = new Set<string>();
  const semanticTokens: Array<{ name: string; value: string }> = [];
  for (const name of [
    ...report.tokenCatalog.semantic,
    ...report.tokenCatalog.themeBridge,
  ]) {
    if (seenTokens.has(name)) continue;
    seenTokens.add(name);
    semanticTokens.push({ name, value: valueByTokenName.get(name) ?? "" });
    if (semanticTokens.length >= maxSemanticTokens) break;
  }

  const stripSnippet = (item: any): any => {
    if (!item || typeof item !== "object") return item;
    if (Array.isArray(item)) return item.slice(0, 3).map(stripSnippet);
    const {
      snippet: _snippet,
      occurrences,
      instances,
      declarations,
      styleVectorDeltas: _deltas,
      ...rest
    } = item;
    return {
      ...rest,
      ...(Array.isArray(occurrences)
        ? { occurrences: occurrences.slice(0, 2).map(stripSnippet) }
        : {}),
      ...(Array.isArray(instances)
        ? { instances: instances.slice(0, 2).map(stripSnippet) }
        : {}),
      ...(Array.isArray(declarations)
        ? { declarations: declarations.slice(0, 2).map(stripSnippet) }
        : {}),
    };
  };

  const issueBuckets: Array<[string, number, any[]]> = [
    [
      "bypassedAtoms",
      report.summary.bypassedAtomCount,
      report.alignmentAudit.bypassedAtoms,
    ],
    [
      "siblingAtomOverlaps",
      report.summary.siblingAtomOverlapCount,
      report.alignmentAudit.siblingAtomOverlaps,
    ],
    [
      "nestedInteractive",
      report.summary.nestedInteractiveCount,
      report.alignmentAudit.nestedInteractive,
    ],
    [
      "unextractedShapes",
      report.summary.unextractedShapeCount,
      report.alignmentAudit.unextractedShapes,
    ],
    [
      "parallelTwins",
      report.summary.parallelTwinGroupCount,
      report.alignmentAudit.parallelTwins,
    ],
    [
      "callSiteOverrides",
      report.summary.callSiteOverrideCount,
      report.alignmentAudit.callSiteOverrides,
    ],
    [
      "invariantViolations",
      report.summary.invariantViolationCount,
      report.alignmentAudit.invariantViolations,
    ],
    [
      "composabilityIssues",
      report.summary.composabilityIssueCount,
      report.alignmentAudit.composabilityIssues,
    ],
    [
      "structuralJsxClones",
      report.summary.structuralJsxCloneCount,
      report.dryAudit.structuralJsxClones,
    ],
    [
      "undefinedTokens",
      report.summary.undefinedTokenCount,
      report.diagnostics.undefinedTokens,
    ],
    [
      "undefinedCssClasses",
      report.summary.undefinedCssClassCount,
      report.diagnostics.undefinedCssClasses,
    ],
    [
      "unbackedSemanticTokens",
      report.summary.unbackedSemanticTokenCount,
      report.diagnostics.unbackedSemanticTokens,
    ],
    [
      "themeSymmetryIssues",
      report.summary.themeSymmetryIssueCount,
      report.diagnostics.themeSymmetryIssues,
    ],
    [
      "contrastFailures",
      report.summary.contrastFailureCount,
      report.diagnostics.contrastFailures,
    ],
  ];

  const topIssuesSummary: Record<string, { count: number; examples: any[] }> = {};
  for (const [key, totalCount, items] of issueBuckets) {
    if (items.length === 0 && totalCount === 0) continue;
    topIssuesSummary[key] = {
      count: Math.max(totalCount, items.length),
      examples: items.slice(0, 3).map(stripSnippet),
    };
  }

  const compactAtomicConsolidation = report.atomicConsolidation.map((cand) => ({
    atomName: cand.atomName,
    description: cand.description,
    instanceCount: cand.instanceCount,
    adopterCount: cand.adopterCount,
    adoptionRate: cand.adoptionRate,
    ...(cand.existingSharedComponent
      ? { existingSharedComponent: cand.existingSharedComponent }
      : {}),
    consolidationGuidance: cand.consolidationGuidance,
    sampleInstances: cand.instances.slice(0, 3).map((inst) => ({
      componentName: inst.componentName,
      filePath: inst.filePath,
      lineNumber: inst.lineNumber,
    })),
  }));

  const compactComponents = hasSearchTerm
    ? report.components.map((c) => ({
        entityId: c.entityId,
        label: c.label,
        filePath: c.filePath,
        ...(c.lineNumber ? { lineNumber: c.lineNumber } : {}),
        atomicTier: c.atomicTier,
        uiKind: c.uiKind,
        stylingConventions: c.stylingConventions,
        propContract: c.propContract,
        tokensConsumed: c.tokensConsumed,
        renderedComponents: c.renderedComponents,
        variantAxes: c.variantAxes,
        arbitraryTailwind: c.arbitraryTailwind.slice(0, 5).map(stripSnippet),
        rawDomPrimitives: c.rawDomPrimitives.slice(0, 5).map(stripSnippet),
        inlineStyleLiterals: c.inlineStyleLiterals.slice(0, 5).map(stripSnippet),
        health: c.health,
      }))
    : report.components.map((c) => ({
        entityId: c.entityId,
        label: c.label,
        filePath: c.filePath,
        atomicTier: c.atomicTier,
        uiKind: c.uiKind,
        stylingConventions: c.stylingConventions,
      }));

  return {
    ...((report as any).configWarning
      ? { configWarning: (report as any).configWarning }
      : {}),
    plugin: report.plugin,
    system: report.system,
    baseline: report.baseline,
    summary: report.summary,
    agentExtendability: {
      score: report.agentExtendability.overallScore,
      overallScore: report.agentExtendability.overallScore,
      grade: report.agentExtendability.grade,
      measures: report.agentExtendability.measures,
      pavedRoadBlueprint: report.agentExtendability.pavedRoadBlueprint,
    },
    atomicConsolidation: compactAtomicConsolidation,
    semanticTokens,
    components: compactComponents,
    topIssuesSummary,
    recommendedHighlightNodeIds: report.recommendedHighlightNodeIds,
    agentGuidance: report.agentGuidance,
  };
}

export interface DiffDesignSystemOptions {
  repoPath: string;
  repoId?: string;
  repoName?: string;
  dbPath?: string;
  graph?: RepresentationGraph;
  /** Override the baseline snapshot path (default: `designSystem.baseline.path`). */
  baselinePath?: string;
  configOverrides?: Partial<DesignSystemConfig>;
}

/** Short labels (scope stripped) of the frontend packages in a report's scope. */
export function frontendPackageLabels(report: DesignSystemAnalysisReport): string[] {
  return report.system.packages
    .filter((p) => p.frontend)
    .map((p) => p.name?.replace(/^@[^/]+\//, "") ?? basename(p.dir === "." ? report.repoName : p.dir));
}

export interface DesignSystemDiffResult {
  /** Optional configuration or planned-package skip warning. */
  configWarning?: string;
  /** `NO_BASELINE`: nothing pinned to compare against, which is *unknown*, never a pass. */
  gateStatus: "PASS" | "WARN" | "NO_BASELINE";
  hasBaseline: boolean;
  baseline: { path: string; createdAt?: string; commitSha?: string; pluginVersion?: string };
  /** Frontend packages that were in scope for this diff. */
  frontendPackages: string[];
  summary: {
    newUndefinedTokenCount: number;
    resolvedUndefinedTokenCount: number;
    newArbitraryTailwindCount: number;
    resolvedArbitraryTailwindCount: number;
    newPrimitiveScaleSkipCount: number;
    newHardcodedLiteralCount: number;
    newInvariantViolationCount: number;
    newRawPrimitiveCount: number;
    newComposabilityIssueCount: number;
    newCallSiteOverrideCount: number;
    newContrastFailureCount: number;
    resolvedContrastFailureCount: number;
    regressedComponentCount: number;
    improvedComponentCount: number;
  };
  newIssues: {
    undefinedTokens: FindingRecord[];
    arbitraryTailwind: FindingRecord[];
    primitiveScaleSkips: FindingRecord[];
    hardcodedLiterals: FindingRecord[];
    invariantViolations: FindingRecord[];
    rawPrimitives: FindingRecord[];
    composabilityIssues: FindingRecord[];
    callSiteOverrides: FindingRecord[];
    contrastFailures: ContrastAuditItem[];
  };
  resolvedIssues: {
    undefinedTokens: string[];
    arbitraryTailwind: string[];
    contrastFailures: string[];
  };
  componentDeltas: Array<{
    entityId?: string;
    label: string;
    filePath: string;
    status: "IMPROVED" | "REGRESSED";
    added: number;
    resolved: number;
    addedFindings: string[];
  }>;
  /** Live (not diffed) totals so a `NO_BASELINE` result is still informative. */
  liveTotals: Record<string, number>;
  /** Non-blocking contextual advisories (e.g. role-based or missing-atom candidates, callSiteOverrides). */
  advisories?: DesignSystemAdvisoryFinding[];
  /** Findings suppressed via auditable `@chomp-allow` comments or `chomp.config.json#allow`. */
  waivedFindings?: WaivedFinding[];
  remediationGuidance: string[];
}

/**
 * Pins the current working tree as the diff baseline. Explicit by design: no other call ever
 * moves the baseline, so a re-audit can never silently move the goalposts of the gate.
 */
export async function snapshotDesignSystemBaseline(options: {
  repoPath: string;
  repoId?: string;
  repoName?: string;
  dbPath?: string;
  graph?: RepresentationGraph;
  baselinePath?: string;
  commitSha?: string;
  configOverrides?: Partial<DesignSystemConfig>;
}): Promise<{
  path: string;
  snapshot: DesignSystemBaselineSnapshot;
  workingTree: WorkingTreeCheck;
}> {
  const repoPath = resolve(options.repoPath);
  const plugin = createDesignSystemPlugin(options.configOverrides);
  const liveGraph = options.graph ?? analyzeTarget(repoPath);
  const res = await runChompPlugin(plugin, {
    repoPath,
    repoId: options.repoId,
    repoName: options.repoName,
    dbPath: options.dbPath,
    graph: liveGraph,
    persist: false,
  });
  const report = res.summary.report as DesignSystemAnalysisReport;
  const resolvedConfig = resolveDesignSystemConfig(repoPath, options.configOverrides);
  const path = options.baselinePath
    ? resolve(repoPath, options.baselinePath)
    : resolveBaselinePath(repoPath, resolvedConfig.config.baseline.path);
  const tree = checkWorkingTreeClean(repoPath, [
    ...new Set(report.system.packages.filter((p) => p.frontend).map((p) => p.dir)),
    "chomp.config.json",
  ]);
  const snapshot = buildBaselineSnapshot(
    report,
    res.pluginVersion,
    options.commitSha ?? tree.commitSha ?? liveGraph.commitSha,
    tree.clean === false,
    createRepoWaiverMatcher(repoPath),
  );
  writeBaselineSnapshot(path, snapshot);
  return { path, snapshot, workingTree: tree };
}

/**
 * Compares the live working-tree scan against the pinned baseline snapshot (`[PAT-MCP-02]`).
 * Findings are keyed by identity (file, component, value) and compared by occurrence count.
 */
export async function diffDesignSystem(
  options: DiffDesignSystemOptions
): Promise<DesignSystemDiffResult> {
  const repoPath = resolve(options.repoPath);
  const repoName = options.repoName ?? resolveRepoName(repoPath);
  const repoId =
    options.repoId ?? repoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");

  const resolvedConfig = resolveDesignSystemConfig(repoPath, options.configOverrides);
  const baselinePath = options.baselinePath
    ? resolve(repoPath, options.baselinePath)
    : resolveBaselinePath(repoPath, resolvedConfig.config.baseline.path);
  const baseline = readBaselineSnapshot(baselinePath);

  const liveGraph = options.graph ?? analyzeTarget(repoPath);
  const livePluginRes = await runChompPlugin(
    createDesignSystemPlugin(options.configOverrides),
    {
      repoPath,
      repoId,
      repoName,
      graph: liveGraph,
      persist: false,
    }
  );
  const liveReport = livePluginRes.summary.report as DesignSystemAnalysisReport;
  const waivers = createRepoWaiverMatcher(repoPath);
  const { records, failingContrast, advisories } = collectDesignSystemFindings(liveReport, {
    waivers,
  });
  const waivedFindings = waivers.getRecordedWaivers();
  const liveTotals = totalsByCategory(records);

  const emptyIssues: DesignSystemDiffResult["newIssues"] = {
    undefinedTokens: [],
    arbitraryTailwind: [],
    primitiveScaleSkips: [],
    hardcodedLiterals: [],
    invariantViolations: [],
    rawPrimitives: [],
    composabilityIssues: [],
    callSiteOverrides: [],
    contrastFailures: [],
  };

  const skippedPlannedInDiff = liveReport.coverage.skippedPlannedPackages ?? [];
  const diffConfigWarning = liveReport.system.configWarnings[0];
  const liveScannedFileCount =
    liveReport.summary.cssFilesScanned + liveReport.summary.componentFilesScanned;

  if (!baseline || (liveScannedFileCount === 0 && skippedPlannedInDiff.length > 0)) {
    return {
      ...(diffConfigWarning ? { configWarning: diffConfigWarning } : {}),
      gateStatus: "NO_BASELINE",
      hasBaseline: Boolean(baseline),
      baseline: { path: baselinePath },
      frontendPackages: frontendPackageLabels(liveReport),
      summary: {
        newUndefinedTokenCount: 0,
        resolvedUndefinedTokenCount: 0,
        newArbitraryTailwindCount: 0,
        resolvedArbitraryTailwindCount: 0,
        newPrimitiveScaleSkipCount: 0,
        newHardcodedLiteralCount: 0,
        newInvariantViolationCount: 0,
        newRawPrimitiveCount: 0,
        newComposabilityIssueCount: 0,
        newCallSiteOverrideCount: 0,
        newContrastFailureCount: 0,
        resolvedContrastFailureCount: 0,
        regressedComponentCount: 0,
        improvedComponentCount: 0,
      },
      newIssues: emptyIssues,
      resolvedIssues: { undefinedTokens: [], arbitraryTailwind: [], contrastFailures: [] },
      componentDeltas: [],
      liveTotals,
      remediationGuidance: [
        ...(diffConfigWarning ? [diffConfigWarning] : []),
        !baseline
          ? `No design-system baseline is pinned at ${baselinePath}. The gate cannot tell new drift from existing drift, so this is NOT a pass. Run chomp_audit_design_system on a clean working tree (it pins the baseline automatically and refuses when in-scope changes are uncommitted), or pin deliberately with \`chomp plugin baseline\` / set_baseline: true, then re-run the diff.`
          : `0 frontend files were scanned because all frontend packages are currently marked \`planned: true\`. Switch to \`feat/<slug>\` or run \`chomp_plan_architecture({ action: "graduate" })\` before running design-system diffs.`,
      ],
    };
  }

  const diff = diffFindings(baseline.counts, records);
  const byCategory = (cat: FindingRecord["category"]) =>
    diff.added.filter((r) => r.category === cat);
  const resolvedByCategory = (cat: FindingRecord["category"]) =>
    diff.resolved.filter((r) => r.key.startsWith(`${cat}|`));

  const baseFailing = new Set(baseline.failingContrast);
  const newContrastFailures = liveReport.diagnostics.contrastFailures.filter((c) =>
    (["root", "light", "dark"] as const).some((theme) => {
      const r = c[theme];
      return r && !r.passes && !baseFailing.has(`${c.pairId}::${theme}`);
    })
  );
  const liveFailingSet = new Set(failingContrast);
  const resolvedContrast = baseline.failingContrast.filter((id) => !liveFailingSet.has(id));

  // Per-component deltas (component label is the 3rd segment of the finding key)
  const labelFile = new Map<string, { entityId: string; filePath: string }>();
  for (const c of liveReport.components) {
    labelFile.set(`${c.filePath}|${c.label}`, { entityId: c.entityId, filePath: c.filePath });
  }
  const deltas = new Map<
    string,
    { entityId?: string; label: string; filePath: string; added: number; resolved: number; addedFindings: string[] }
  >();
  const deltaFor = (filePath: string, label: string) => {
    const k = `${filePath}|${label}`;
    let d = deltas.get(k);
    if (!d) {
      d = {
        entityId: labelFile.get(k)?.entityId,
        label,
        filePath,
        added: 0,
        resolved: 0,
        addedFindings: [],
      };
      deltas.set(k, d);
    }
    return d;
  };
  for (const r of diff.added) {
    const component = r.key.split("|")[2];
    if (!component) continue;
    const d = deltaFor(r.filePath, component);
    d.added++;
    if (d.addedFindings.length < 6) d.addedFindings.push(`${r.category}: ${r.label}`);
  }
  for (const r of diff.resolved) {
    const [, file, component] = r.key.split("|");
    if (!component) continue;
    deltaFor(file, component).resolved += r.removed;
  }
  const componentDeltas: DesignSystemDiffResult["componentDeltas"] = [...deltas.values()]
    .filter((d) => d.added > 0 || d.resolved > 0)
    .map((d) => ({
      ...(d.entityId ? { entityId: d.entityId } : {}),
      label: d.label,
      filePath: d.filePath,
      status: d.added > 0 ? ("REGRESSED" as const) : ("IMPROVED" as const),
      added: d.added,
      resolved: d.resolved,
      addedFindings: d.addedFindings,
    }))
    .sort((a, b) => b.added - a.added || a.label.localeCompare(b.label));

  const newIssues: DesignSystemDiffResult["newIssues"] = {
    undefinedTokens: byCategory("undefinedToken"),
    arbitraryTailwind: byCategory("arbitraryTailwind"),
    primitiveScaleSkips: byCategory("primitiveSkip"),
    hardcodedLiterals: byCategory("hardcodedLiteral"),
    invariantViolations: byCategory("invariantViolation"),
    rawPrimitives: byCategory("rawPrimitive"),
    composabilityIssues: byCategory("composability"),
    callSiteOverrides: byCategory("callSiteOverride"),
    contrastFailures: newContrastFailures,
  };

  const regressedComponentCount = componentDeltas.filter((d) => d.status === "REGRESSED").length;
  const improvedComponentCount = componentDeltas.filter((d) => d.status === "IMPROVED").length;
  const gateStatus: "PASS" | "WARN" =
    diff.added.length === 0 && newContrastFailures.length === 0 ? "PASS" : "WARN";

  const tokenHome = liveReport.system.primaryTokenFiles[0];
  const remediationGuidance: string[] = [];
  if (newIssues.undefinedTokens.length > 0) {
    const names = [...new Set(newIssues.undefinedTokens.map((u) => u.label))];
    remediationGuidance.push(
      `Define ${names.map((n) => `\`${n}\``).join(", ")}${tokenHome ? ` in \`${tokenHome}\`` : " in the stylesheet that owns your theme tokens"} (or replace with an existing semantic token from \`tokenCatalog.semantic\`).`
    );
  }
  if (newIssues.arbitraryTailwind.length > 0) {
    remediationGuidance.push(
      `Replace ${newIssues.arbitraryTailwind.length} newly introduced arbitrary Tailwind class(es) (${[...new Set(newIssues.arbitraryTailwind.map((a) => `\`${a.label}\``))].slice(0, 5).join(", ")}) with theme utilities or tokens.`
    );
  }
  if (newIssues.primitiveScaleSkips.length > 0) {
    remediationGuidance.push(
      `Replace raw primitive reference(s) (${[...new Set(newIssues.primitiveScaleSkips.map((s) => `\`${s.label}\``))].join(", ")}) with the semantic token that aliases them (see \`primitiveScaleSkips[].suggestedSemantic\` in the audit).`
    );
  }
  if (newIssues.hardcodedLiterals.length > 0) {
    remediationGuidance.push(
      `Replace ${newIssues.hardcodedLiterals.length} newly introduced hardcoded value(s) with tokens; check \`derivedTokens[].existingTokenMatch\` for the nearest existing token.`
    );
  }
  if (newIssues.invariantViolations.length > 0) {
    remediationGuidance.push(
      `Pass a semantic token / variant instead of raw color literals to ${[...new Set(newIssues.invariantViolations.map((v) => `\`${v.label}\``))].slice(0, 4).join(", ")}.`
    );
  }
  if (newIssues.rawPrimitives.length > 0) {
    remediationGuidance.push(
      `Use the shared atom instead of ${newIssues.rawPrimitives.length} newly introduced raw element(s) (${[...new Set(newIssues.rawPrimitives.map((r) => `\`${r.label}\``))].slice(0, 4).join(", ")}).`
    );
  }
  if (newIssues.composabilityIssues.length > 0) {
    remediationGuidance.push(
      `Remove hidden margins / fixed widths / data-layer imports from drop-in components: ${newIssues.composabilityIssues.slice(0, 3).map((c) => c.label).join("; ")}.`
    );
  }
  if (newContrastFailures.length > 0) {
    remediationGuidance.push(
      `Fix ${newContrastFailures.length} new WCAG 2.1 contrast failure(s) (${newContrastFailures.map((c) => `${c.foregroundToken} on ${c.backgroundToken}`).join(", ")}).`
    );
  }
  if (remediationGuidance.length === 0) {
    remediationGuidance.push(
      "Design System Gate PASSED: no findings beyond the pinned baseline (no new undefined tokens, arbitrary values, hardcoded literals, bypassed atoms, composability issues or contrast regressions)."
    );
  }

  return {
    ...(diffConfigWarning ? { configWarning: diffConfigWarning } : {}),
    gateStatus,
    hasBaseline: true,
    baseline: {
      path: baselinePath,
      createdAt: baseline.createdAt,
      ...(baseline.commitSha ? { commitSha: baseline.commitSha } : {}),
      pluginVersion: baseline.pluginVersion,
    },
    frontendPackages: frontendPackageLabels(liveReport),
    summary: {
      newUndefinedTokenCount: newIssues.undefinedTokens.length,
      resolvedUndefinedTokenCount: resolvedByCategory("undefinedToken").length,
      newArbitraryTailwindCount: newIssues.arbitraryTailwind.length,
      resolvedArbitraryTailwindCount: resolvedByCategory("arbitraryTailwind").length,
      newPrimitiveScaleSkipCount: newIssues.primitiveScaleSkips.length,
      newHardcodedLiteralCount: newIssues.hardcodedLiterals.length,
      newInvariantViolationCount: newIssues.invariantViolations.length,
      newRawPrimitiveCount: newIssues.rawPrimitives.length,
      newComposabilityIssueCount: newIssues.composabilityIssues.length,
      newCallSiteOverrideCount: newIssues.callSiteOverrides.length,
      newContrastFailureCount: newContrastFailures.length,
      resolvedContrastFailureCount: resolvedContrast.length,
      regressedComponentCount,
      improvedComponentCount,
    },
    newIssues,
    resolvedIssues: {
      undefinedTokens: resolvedByCategory("undefinedToken").map((r) => r.key.split("|")[3]),
      arbitraryTailwind: resolvedByCategory("arbitraryTailwind").map((r) => r.key.split("|")[3]),
      contrastFailures: resolvedContrast,
    },
    componentDeltas,
    liveTotals,
    ...(advisories.length > 0 ? { advisories: advisories.slice(0, 25) } : {}),
    ...(waivedFindings.length > 0 ? { waivedFindings } : {}),
    remediationGuidance,
  };
}
