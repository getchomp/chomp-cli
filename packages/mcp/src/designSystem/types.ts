/**
 * packages/mcp/src/designSystem/types.ts
 *
 * Canonical types & framework-agnostic UI role conventions for `L1_DESIGN_SYSTEM`.
 * Leaf module in the `designSystem/` DAG (zero back-edges to `designSystemPlugin.ts`).
 */

import type { StructuralNode } from "@getchomp/core";
import type { DesignSystemConfig } from "./config.js";
import type { DesignSystemMergeDecision } from "./merges.js";
import type { DerivedTokenProposal, LiteralValueOccurrence } from "./valueClusters.js";

export type TokenTier = "primitive" | "semantic" | "component";
export type ThemeContext = "root" | "dark" | "light" | "theme-bridge";
export type StylingConvention =
  | "css-classes"
  | "css-modules"
  | "css-in-js"
  | "tailwind"
  | "inline-style"
  | "pixi-canvas";

export type AtomicTier =
  | "ROUTE"
  | "TEMPLATE"
  | "ORGANISM"
  | "MOLECULE"
  | "ATOM"
  | "UTILITY";

export type AtomicClassificationSource =
  | "convention-table"
  | "renders-topology"
  | "ast-footprint";

export interface UiRoleConventionRow {
  id: string;
  framework: string;
  role: AtomicTier;
  entityTypes?: string[];
  patternIdPrefixes?: string[];
  filePathPatterns?: RegExp[];
}

export const UI_ROLE_CONVENTIONS: readonly UiRoleConventionRow[] = [
  {
    id: "nextjs.route",
    framework: "Next.js",
    role: "ROUTE",
    entityTypes: ["NEXTJS_PAGE"],
    patternIdPrefixes: ["nextjs.page", "nextjs.app-page", "nextjs.pages-page"],
    filePathPatterns: [
      /(?:^|\/)app\/(?:.*\/)?page\.(?:tsx|jsx|ts|js)$/i,
      /(?:^|\/)pages\/(?!_app|_document|api\/).+\.(?:tsx|jsx|ts|js)$/i,
    ],
  },
  {
    id: "nextjs.template",
    framework: "Next.js",
    role: "TEMPLATE",
    entityTypes: ["NEXTJS_LAYOUT"],
    patternIdPrefixes: ["nextjs.layout", "nextjs.template"],
    filePathPatterns: [
      /(?:^|\/)app\/(?:.*\/)?(?:layout|template)\.(?:tsx|jsx|ts|js)$/i,
      /(?:^|\/)pages\/(?:_app|_document)\.(?:tsx|jsx|ts|js)$/i,
    ],
  },
  {
    id: "remix-react-router.route",
    framework: "Remix / React Router",
    role: "ROUTE",
    entityTypes: ["REMIX_ROUTE", "REACT_ROUTER_ROUTE", "ROUTE_MODULE"],
    patternIdPrefixes: ["remix.route", "react-router.route"],
    filePathPatterns: [
      /(?:^|\/)routes\/[^/]+\.(?:tsx|jsx|ts|js)$/i,
      /(?:^|\/)routes\/.+\/route\.(?:tsx|jsx|ts|js)$/i,
    ],
  },
  {
    id: "astro-svelte-vue.route",
    framework: "Astro / SvelteKit / Nuxt",
    role: "ROUTE",
    entityTypes: ["ASTRO_PAGE", "SVELTEKIT_PAGE", "NUXT_PAGE", "VUE_PAGE"],
    patternIdPrefixes: ["astro.page", "sveltekit.page", "nuxt.page", "vue.page"],
    filePathPatterns: [
      /(?:^|\/)routes\/(?:.*\/)?\+page\.(?:svelte|ts|js)$/i,
      /(?:^|\/)pages\/.+\.(?:astro|vue|svelte)$/i,
    ],
  },
  {
    id: "astro-svelte-vue.template",
    framework: "Astro / SvelteKit / Nuxt",
    role: "TEMPLATE",
    entityTypes: ["ASTRO_LAYOUT", "SVELTEKIT_LAYOUT", "NUXT_LAYOUT"],
    patternIdPrefixes: ["astro.layout", "sveltekit.layout", "nuxt.layout"],
    filePathPatterns: [
      /(?:^|\/)routes\/(?:.*\/)?\+layout\.(?:svelte|ts|js)$/i,
      /(?:^|\/)layouts\/.+\.(?:astro|vue|svelte|tsx|jsx)$/i,
    ],
  },
  {
    id: "generic-spa.route",
    framework: "Generic SPA / Views",
    role: "ROUTE",
    entityTypes: ["ROUTE", "SCREEN", "PAGE", "VIEW_SCREEN"],
    patternIdPrefixes: ["spa.route", "spa.screen", "swiftui.screen"],
    filePathPatterns: [
      /(?:^|\/)(?:screens|views|pages)\/[^/]+(?:Page|Screen|View|Route)\.(?:tsx|jsx|vue|svelte|swift)$/i,
    ],
  },
  {
    id: "generic-ui.template",
    framework: "Generic UI",
    role: "TEMPLATE",
    entityTypes: ["LAYOUT", "TEMPLATE", "APP_SHELL"],
    patternIdPrefixes: ["ui.layout", "ui.template"],
    filePathPatterns: [
      /(?:^|\/)(?:templates|shells|layouts)\/[^/]+\.(?:tsx|jsx|vue|svelte)$/i,
    ],
  },
  {
    id: "atomic-dir.atom",
    framework: "Atomic Design Convention",
    role: "ATOM",
    entityTypes: ["UI_ATOM", "UI_PRIMITIVE"],
    patternIdPrefixes: ["ui.atom", "ui.primitive"],
    filePathPatterns: [
      /(?:^|\/)(?:atoms|primitives|components\/ui|ui\/primitives)\/[^/]+\.(?:tsx|jsx|vue|svelte)$/i,
    ],
  },
  {
    id: "atomic-dir.molecule",
    framework: "Atomic Design Convention",
    role: "MOLECULE",
    entityTypes: ["UI_MOLECULE"],
    patternIdPrefixes: ["ui.molecule"],
    filePathPatterns: [
      /(?:^|\/)molecules\/[^/]+\.(?:tsx|jsx|vue|svelte)$/i,
    ],
  },
  {
    id: "atomic-dir.organism",
    framework: "Atomic Design Convention",
    role: "ORGANISM",
    entityTypes: ["UI_ORGANISM"],
    patternIdPrefixes: ["ui.organism"],
    filePathPatterns: [
      /(?:^|\/)(?:organisms|features|widgets)\/[^/]+\.(?:tsx|jsx|vue|svelte)$/i,
    ],
  },
];

export interface ComponentPropSignature {
  name: string;
  type: string;
  required: boolean;
  variants?: string[];
}

export interface JsxCallSiteRecord {
  targetComponent: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  passedProps: string[];
  hasInlineStyleOverride: boolean;
  inlineStyleProps: string[];
  arbitraryTailwindOverrides: string[];
  classNameOverride?: string;
  literalProps: Array<{ prop: string; value: string; kind: "color" }>;
}

export interface JsxSkeletonOccurrence {
  skeletonHash: string;
  skeletonShape: string;
  canonicalSignature: string;
  rootTag: string;
  elementCount: number;
  customCount: number;
  depth: number;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface CssTokenDeclaration {
  name: string;
  value: string;
  tier: TokenTier;
  themeContext: ThemeContext;
  selector: string;
  filePath: string;
  lineNumber: number;
  referencedVars: string[];
  scope: "global" | "scoped";
}

export interface TokenReferenceOccurrence {
  name: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  kind: "css-var" | "ts-var" | "canvas-bridge" | "tailwind-theme";
  consumerLabel?: string;
  hasFallback?: boolean;
}

export interface UndefinedTokenDiagnostic {
  name: string;
  occurrenceCount: number;
  occurrences: Array<{
    filePath: string;
    lineNumber: number;
    snippet: string;
  }>;
}

export interface UndefinedCssClassDiagnostic {
  className: string;
  occurrenceCount: number;
  occurrences: Array<{
    filePath: string;
    lineNumber: number;
    snippet: string;
    componentName?: string;
  }>;
}

export interface DuplicateTokenDiagnostic {
  name: string;
  tier: TokenTier;
  distinctFileCount: number;
  isForkedValue: boolean;
  declarations: Array<{
    filePath: string;
    lineNumber: number;
    selector: string;
    themeContext: ThemeContext;
    value: string;
  }>;
}

export interface ContrastAuditItem {
  pairId: string;
  foregroundToken: string;
  backgroundToken: string;
  contextLabel: string;
  minRequiredRatio: number;
  dark?: {
    fgHex: string;
    bgHex: string;
    ratio: number;
    passes: boolean;
  };
  light?: {
    fgHex: string;
    bgHex: string;
    ratio: number;
    passes: boolean;
  };
  root?: {
    fgHex: string;
    bgHex: string;
    ratio: number;
    passes: boolean;
  };
  passesAll: boolean;
  filePath?: string;
  lineNumber?: number;
}

export interface ContrastUnresolvedItem {
  pairId: string;
  foregroundToken: string;
  backgroundToken: string;
  theme: "root" | "dark" | "light";
  reason:
    | "foreground-unresolved"
    | "background-unresolved"
    | "unsupported-color-syntax"
    | "background-translucent-without-base";
  detail?: string;
}

export interface ArbitraryTailwindOccurrence {
  className: string;
  category:
    | "typography"
    | "spacing-sizing"
    | "radius-border"
    | "color"
    | "layout";
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface MagicSpacingOccurrence {
  className: string;
  utilityPrefix: string;
  value: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface PrimitiveScaleSkipOccurrence {
  tokenOrClass: string;
  kind: "tailwind-primitive" | "css-primitive-var";
  suggestedSemantic: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface CanvasLiteralOccurrence {
  slot: string;
  prop: string;
  value: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface InlineStyleLiteralOccurrence {
  property: string;
  value: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface RawDomPrimitiveOccurrence {
  tagOrRole: string;
  tagName?: string;
  matchedByRoleOnly?: boolean;
  atomicTarget: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface StylePropertyVector {
  height?: string;
  minHeight?: string;
  paddingX?: string;
  paddingY?: string;
  gap?: string;
  fontFamily?: string;
  fontSize?: string;
  fontWeight?: string;
  lineHeight?: string;
  letterSpacing?: string;
  textTransform?: string;
  borderRadius?: string;
  borderWidth?: string;
  borderColor?: string;
  background?: string;
  textColor?: string;
}

export interface StyleVectorDelta {
  property: keyof StylePropertyVector;
  leftValue: string;
  rightValue: string;
}

export interface UnextractedUiShapeFinding {
  shapeKind: "Tabs" | "SegmentedControl" | "BadgePill";
  componentName: string;
  entityId?: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  detail: string;
  sharedAtomExists: boolean;
  existingSharedComponent?: string;
  tone: "info" | "warn";
  variantCount?: number;
  styleVector?: StylePropertyVector;
}

export interface SiblingAtomOverlapFinding {
  componentName: string;
  entityId: string;
  atomTarget: string;
  tagOrRole: string;
  existingSharedComponent?: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  reason: string;
}

export interface NestedInteractiveFinding {
  componentName: string;
  outerTag: string;
  innerTag: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface UnbackedSemanticTokenDiagnostic {
  name: string;
  tier: TokenTier;
  filePath: string;
  lineNumber: number;
  values: Partial<Record<ThemeContext, string>>;
}

export interface ThemeSymmetryFinding {
  kind: "missing-in-theme" | "reference-vs-literal" | "duplicate-parallel-token";
  tokenName: string;
  otherTokenName?: string;
  details: string;
  filePath: string;
  lineNumber: number;
  themes?: ThemeContext[];
}

export type InferredTypographyRole =
  | "heading"
  | "label-eyebrow"
  | "body"
  | "code-mono"
  | "micro-badge"
  | "other";

export interface CompositeTypeTuple {
  signature: string;
  fontFamily: string;
  fontSize: string;
  fontSizePx?: number;
  fontWeight: string;
  lineHeight: string;
  letterSpacing: string;
  textTransform: string;
  inferredRole: InferredTypographyRole;
  occurrenceCount: number;
  occurrences: Array<{
    source: "css" | "tailwind";
    symbol: string;
    filePath: string;
    lineNumber: number;
    snippet?: string;
  }>;
}

export interface TypographyRoleCluster {
  role: InferredTypographyRole;
  tupleCount: number;
  tuples: CompositeTypeTuple[];
  recommendation: string;
}

export interface ContextualStyleOverrideFinding {
  kind: "descendant-heading-override" | "cross-block-bem-override";
  selector: string;
  filePath: string;
  lineNumber: number;
  properties: string[];
  detail: string;
}

export type ComponentUiKind =
  | "component"
  | "route"
  | "template"
  | "canvas-renderer"
  | "utility";

export interface InboundCallSiteRecord {
  callerEntityId: string;
  callerLabel: string;
  callerTier: AtomicTier;
  filePath: string;
  lineNumber?: number;
  passedProps: string[];
  snippet?: string;
}

export interface DescendantHealthOffender {
  entityId: string;
  label: string;
  directScore: number;
  directIssueCount: number;
  filePath: string;
}

export interface SubtreeHealthSummary {
  directScore: number;
  directStatus: "healthy" | "warn" | "critical";
  directIssueCount: number;
  subtreeScore: number;
  subtreeStatus: "healthy" | "warn" | "critical";
  subtreeIssueCount: number;
  descendantOffenders: DescendantHealthOffender[];
}

export interface ComponentHealthSummary {
  score: number;
  status: "healthy" | "warn" | "critical";
  issueCount: number;
  /** Explainable weakest-link subtree health across reachable RENDERS descendants. */
  subtreeScore: number;
  subtreeStatus: "healthy" | "warn" | "critical";
  subtreeIssueCount: number;
  descendantOffenders: DescendantHealthOffender[];
  tokenAdherence: number | null;
  breakdown: {
    arbitraryTailwind: number;
    magicSpacing: number;
    primitiveSkips: number;
    hardcodedLiterals: number;
    rawDomBypasses: number;
    siblingAtomOverlaps: number;
    nestedInteractive: number;
    composabilityIssues: number;
    undefinedTokens: number;
    undefinedCssClasses: number;
    duplicateClones: number;
    callSiteOverrides: number;
  };
}

export interface SimilarComponentMatch {
  entityId: string;
  label: string;
  atomicTier: AtomicTier;
  filePath: string;
  lineNumber?: number;
  usageCount: number;
  healthScore: number;
  subtreeScore?: number;
  similarity: number;
  sharedSignals: string[];
  divergentSignals: string[];
  styleVectorDeltas?: StyleVectorDelta[];
  recommendedMergeSourceId: string;
}

export type TokenCategory =
  | "color"
  | "typography"
  | "spacing"
  | "radius"
  | "shadow"
  | "geometry"
  | "other";

export type TypographySubCategory =
  | "font-family"
  | "font-size"
  | "line-height"
  | "letter-spacing";

export interface TokenThemeResolvedValue {
  raw: string;
  resolved: string | null;
  hex?: string;
  alpha?: number;
  px?: number;
}

export interface TokenRegistryUsage {
  filePath: string;
  lineNumber: number;
  kind: "css-var" | "ts-var" | "canvas-bridge" | "tailwind-theme" | "css-alias";
  consumerLabel?: string;
  snippet: string;
}

export interface TokenSimilarMatch {
  name: string;
  tier: TokenTier;
  themeContext?: ThemeContext;
  distance?: number;
  pxDiff?: number;
  reason: string;
  usageCount: number;
  hexDark?: string;
  hexLight?: string;
}

export interface TokenRegistryEntry {
  name: string;
  tier: TokenTier;
  lineageRole?: "scale-primitive" | "semantic-role" | "component-slot" | "framework-bridge";
  backing?: "backed" | "unbacked-literal" | "primitive-scale";
  category: TokenCategory;
  subCategory?: TypographySubCategory;
  themeBridge: boolean;
  scope: "global" | "scoped";
  filePath: string;
  lineNumber: number;
  declarations: Array<{
    filePath: string;
    lineNumber: number;
    selector: string;
    themeContext: ThemeContext;
    value: string;
  }>;
  valuesByTheme: {
    root?: TokenThemeResolvedValue;
    dark?: TokenThemeResolvedValue;
    light?: TokenThemeResolvedValue;
    themeBridge?: TokenThemeResolvedValue;
  };
  referencedVars: string[];
  aliasedBy: string[];
  directUsageCount: number;
  transitiveUsageCount: number;
  usageCount: number;
  usages: TokenRegistryUsage[];
  contrastPairs: Array<{
    pairId: string;
    role: "fg" | "bg";
    peerToken: string;
    contextLabel: string;
    darkRatio?: number;
    lightRatio?: number;
    rootRatio?: number;
    passesAll: boolean;
  }>;
  matchingDerivedCluster?: {
    representative: string;
    occurrenceCount: number;
    distinctFileCount: number;
    members: Array<{ value: string; count: number }>;
  };
  health: {
    status: "healthy" | "warn" | "critical";
    score: number;
    issueCount: number;
    unused: boolean;
    isDuplicate: boolean;
    isForked: boolean;
    isUnbackedLiteral?: boolean;
    contrastFailures: number;
    matchingHardcodedCount: number;
  };
  similarTokens: TokenSimilarMatch[];
}

export interface ComponentDesignProfile {
  entityId: string;
  name: string;
  label: string;
  entityType: string;
  packageName: string;
  filePath: string;
  lineNumber?: number;
  atomicTier: AtomicTier;
  uiKind: ComponentUiKind;
  classificationSource: AtomicClassificationSource;
  conventionId?: string;
  rendersInDegree: number;
  rendersOutDegree: number;
  usageCount: number;
  inboundCallSites: InboundCallSiteRecord[];
  jsxDomElementCount: number;
  jsxCustomComponentCount: number;
  stateHookCount: number;
  propContract: ComponentPropSignature[];
  jsxCallSites: JsxCallSiteRecord[];
  jsxSkeletons: JsxSkeletonOccurrence[];
  usedInRoutes: string[];
  stylingConventions: StylingConvention[];
  cssClassesUsed: string[];
  undefinedCssClasses: string[];
  dynamicClassPrefixes: string[];
  tokensConsumed: string[];
  bridgedTokensConsumed: string[];
  undefinedTokens: UndefinedTokenDiagnostic[];
  arbitraryTailwind: ArbitraryTailwindOccurrence[];
  magicSpacingUtilities: MagicSpacingOccurrence[];
  primitiveScaleSkips: PrimitiveScaleSkipOccurrence[];
  inlineStyleLiterals: InlineStyleLiteralOccurrence[];
  canvasProvenance: {
    usesSlotRecorder: boolean;
    cssCount: number;
    tsConstCount: number;
    literalCount: number;
    literals: CanvasLiteralOccurrence[];
  };
  rawDomPrimitives: RawDomPrimitiveOccurrence[];
  siblingAtomOverlaps: SiblingAtomOverlapFinding[];
  nestedInteractive: NestedInteractiveFinding[];
  unextractedShapes: UnextractedUiShapeFinding[];
  styleVector?: StylePropertyVector;
  atomicCandidates: string[];
  renderedComponents: string[];
  domTags: string[];
  tailwindUtilityCount: number;
  variantAxes: Record<string, string[]>;
  literalValues: LiteralValueOccurrence[];
  invariantViolations: InvariantViolation[];
  composabilityIssues: ComposabilityIssue[];
  health: ComponentHealthSummary;
  observedStates: string[];
  similarComponents: SimilarComponentMatch[];
}

export interface InvariantViolation {
  parentComponent: string;
  childComponent: string;
  prop: string;
  value: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface ComposabilityIssue {
  kind: "root-margin" | "fixed-width" | "forbidden-import";
  component: string;
  detail: string;
  filePath: string;
  lineNumber: number;
  snippet?: string;
}

export interface RouteCompositionTreeNode {
  entityId: string;
  label: string;
  atomicTier: AtomicTier;
  filePath: string;
  children: RouteCompositionTreeNode[];
}

export interface RouteCompositionItem {
  routeId: string;
  routeLabel: string;
  filePath: string;
  frameworkConvention: string;
  enclosingTemplates: string[];
  tierBreakdown: {
    templates: string[];
    organisms: string[];
    molecules: string[];
    atoms: string[];
    utilities: string[];
  };
  compositionTree: RouteCompositionTreeNode;
  totalReachableComponents: number;
  sharedComponentsUsed: string[];
  routeExclusiveComponents: string[];
  inlineRawDomCount: number;
  compositionRatio: number;
  routeSmells: Array<{
    code:
      | "MONOLITHIC_ROUTE"
      | "ISOLATED_ROUTE_VOCABULARY"
      | "BYPASSED_ATOMS"
      | "MISSING_ATOM_LAYER";
    severity: "WARN" | "INFO";
    message: string;
  }>;
}

export interface AtomicHierarchySummary {
  tierCounts: Record<AtomicTier, number>;
  conventionsMatched: Array<{
    conventionId: string;
    framework: string;
    role: AtomicTier;
    matchCount: number;
  }>;
  byTier: Record<
    AtomicTier,
    Array<{
      entityId: string;
      label: string;
      filePath: string;
      lineNumber?: number;
      rendersInDegree: number;
      rendersOutDegree: number;
      domElements: number;
      customChildren: number;
      propCount: number;
      classificationSource: AtomicClassificationSource;
    }>
  >;
}

export interface BypassedAtomFinding {
  atomTarget: RawDomPrimitiveOccurrence["atomicTarget"];
  tier?: "invariant" | "advisory";
  tagName?: string;
  matchedByRoleOnly?: boolean;
  bypassingComponent: string;
  bypassingTier: AtomicTier;
  filePath: string;
  lineNumber: number;
  snippet: string;
  existingSharedComponent?: string;
  recommendation: string;
}

export interface ParallelTwinGroup {
  concept: string;
  components: Array<{
    entityId: string;
    label: string;
    atomicTier: AtomicTier;
    filePath: string;
    lineNumber?: number;
  }>;
  sharedSignals: string[];
  similarity: number;
  proposedProps: Array<{
    name: string;
    type: string;
    usedBy: number;
    required: boolean;
  }>;
  observedVariants: Record<string, string[]>;
  styleVectorDeltas?: Array<{
    leftLabel: string;
    rightLabel: string;
    deltas: StyleVectorDelta[];
  }>;
  recommendation: string;
}

export interface CallSiteOverrideFinding {
  parentComponent: string;
  childComponent: string;
  filePath: string;
  lineNumber: number;
  snippet: string;
  overrideKind: "inline-style" | "arbitrary-tailwind" | "both";
  details: string[];
}

export interface PropApiDriftGroup {
  semanticRole: string;
  variants: Array<{
    propName: string;
    components: string[];
  }>;
  canonicalRecommendation: string;
}

export interface AlignmentAuditSection {
  bypassedAtoms: BypassedAtomFinding[];
  siblingAtomOverlaps: SiblingAtomOverlapFinding[];
  nestedInteractive: NestedInteractiveFinding[];
  unextractedShapes: UnextractedUiShapeFinding[];
  parallelTwins: ParallelTwinGroup[];
  callSiteOverrides: CallSiteOverrideFinding[];
  propApiDrift: PropApiDriftGroup[];
  invariantViolations: InvariantViolation[];
  composabilityIssues: ComposabilityIssue[];
}

export interface StructuralJsxCloneGroup {
  skeletonHash: string;
  skeletonShape: string;
  elementCount: number;
  occurrenceCount: number;
  distinctFileCount: number;
  suggestedTier: "ATOM" | "MOLECULE" | "ORGANISM";
  suggestedComponentName: string;
  nameConfidence: "medium" | "low";
  compositional: boolean;
  occurrences: Array<{
    componentName: string;
    filePath: string;
    lineNumber: number;
    snippet: string;
  }>;
}

export interface DryAuditSection {
  structuralJsxClones: StructuralJsxCloneGroup[];
  atomicConsolidation: AtomicConsolidationCandidate[];
  duplicateCssTokens: DuplicateTokenDiagnostic[];
}

export interface AgentExtendabilityMeasures {
  tokenAdherence: number | null;
  atomAdoption: number | null;
  dryness: number | null;
  encapsulation: number | null;
}

export interface AgentExtendabilitySection {
  overallScore: number | null;
  grade: "A" | "B" | "C" | "D" | "F" | "N/A";
  evidenceNotes: string[];
  measures: AgentExtendabilityMeasures;
  pavedRoadBlueprint: {
    canonicalTokensByRole: {
      surfaces: string[];
      text: string[];
      borders: string[];
      accents: string[];
      states: string[];
    };
    reusableBuildingBlocks: Array<{
      entityId: string;
      label: string;
      atomicTier: AtomicTier;
      filePath: string;
      rendersInDegree: number;
      propSignature: string;
    }>;
    missingPrimitivesToExtract: string[];
    extensionRules: string[];
  };
}

export interface AtomicConsolidationCandidate {
  atomName: string;
  description: string;
  instanceCount: number;
  adopterCount: number;
  adoptionRate: number | null;
  distinctFiles: string[];
  existingSharedComponent?: {
    name: string;
    filePath: string;
    lineNumber?: number;
  };
  instances: Array<{
    componentName: string;
    filePath: string;
    lineNumber: number;
    snippet: string;
  }>;
  consolidationGuidance: string;
}

export interface DesignSystemSourceInfo {
  mode: "extract" | "adhere";
  modeReason: string;
  configPath: string | null;
  configWarnings: string[];
  packages: Array<{ dir: string; name?: string; frontend: boolean; reason: string }>;
  atomCatalog: string[];
  tokenSources: string[];
  tierSources: Record<"config" | "derived" | "scoped" | "theme-bridge", number>;
  themesObserved: Array<"root" | "dark" | "light" | "theme-bridge">;
  primaryTokenFiles: string[];
}

export interface CoverageSection {
  unsupportedFiles: Array<{ extension: string; count: number; sample: string[] }>;
  contrastUnresolved: ContrastUnresolvedItem[];
  tokensOutsideSystem: Array<{ name: string; filePath: string; lineNumber: number }>;
  skippedPlannedPackages?: string[];
  notes: string[];
}

export interface DesignSystemAnalysisReport {
  repoId: string;
  repoName: string;
  system: DesignSystemSourceInfo;
  coverage: CoverageSection;
  derivedTokens: DerivedTokenProposal[];
  summary: {
    cssFilesScanned: number;
    componentFilesScanned: number;
    componentsProfiled: number;
    routeCount: number;
    templateCount: number;
    organismCount: number;
    moleculeCount: number;
    atomCount: number;
    utilityCount: number;
    structuralJsxCloneCount: number;
    bypassedAtomCount: number;
    siblingAtomOverlapCount: number;
    nestedInteractiveCount: number;
    unextractedShapeCount: number;
    parallelTwinGroupCount: number;
    callSiteOverrideCount: number;
    propApiDriftGroupCount: number;
    agentExtendabilityScore: number | null;
    agentExtendabilityGrade: "A" | "B" | "C" | "D" | "F" | "N/A";
    totalDefinedTokens: number;
    primitiveTokenCount: number;
    semanticTokenCount: number;
    componentTokenCount: number;
    themeBridgeTokenCount: number;
    unbackedSemanticTokenCount: number;
    themeSymmetryIssueCount: number;
    undefinedTokenCount: number;
    undefinedCssClassCount: number;
    duplicateTokenCount: number;
    forkedTokenCount: number;
    unusedTokenCount: number;
    contrastPairsAudited: number;
    contrastCandidateCount: number;
    contrastFailureCount: number;
    contrastPairsUnresolved: number;
    hardcodedLiteralCount: number;
    derivedTokenProposalCount: number;
    invariantViolationCount: number;
    composabilityIssueCount: number;
    frontendPackageCount: number;
    unsupportedFileCount: number;
    arbitraryTailwindCount: number;
    magicSpacingCount: number;
    primitiveScaleSkipCount: number;
    inlineStyleLiteralCount: number;
    canvasCssSlotCount: number;
    canvasTsConstSlotCount: number;
    canvasLiteralSlotCount: number;
    rawDomPrimitiveCount: number;
    atomicConsolidationGroupCount: number;
    dynamicClassPrefixCount: number;
    unusedCssSelectorCount: number;
    typographyTupleCount: number;
    typographyDriftRoleCount: number;
    contextualOverrideCount: number;
    conventionBreakdown: Record<StylingConvention, number>;
  };
  routeComposition: RouteCompositionItem[];
  atomicHierarchy: AtomicHierarchySummary;
  alignmentAudit: AlignmentAuditSection;
  dryAudit: DryAuditSection;
  agentExtendability: AgentExtendabilitySection;
  tokenCatalog: {
    primitive: string[];
    semantic: string[];
    component: string[];
    themeBridge: string[];
  };
  tokenRegistry: TokenRegistryEntry[];
  mergeDecisions?: DesignSystemMergeDecision[];
  diagnostics: {
    undefinedTokens: UndefinedTokenDiagnostic[];
    undefinedCssClasses: UndefinedCssClassDiagnostic[];
    duplicateTokens: DuplicateTokenDiagnostic[];
    unusedTokens: Array<{
      name: string;
      tier: TokenTier;
      filePath: string;
      lineNumber: number;
    }>;
    unbackedSemanticTokens: UnbackedSemanticTokenDiagnostic[];
    themeSymmetryIssues: ThemeSymmetryFinding[];
    typographyTuples: CompositeTypeTuple[];
    typographyRoleClusters: TypographyRoleCluster[];
    contextualStyleOverrides: ContextualStyleOverrideFinding[];
    contrastFailures: ContrastAuditItem[];
    contrastAudits: ContrastAuditItem[];
    unusedCssSelectors: Array<{
      selector: string;
      filePath: string;
      lineNumber: number;
    }>;
    dynamicClassPrefixes: string[];
    hardcodedCssLiterals: LiteralValueOccurrence[];
  };
  atomicConsolidation: AtomicConsolidationCandidate[];
  components: ComponentDesignProfile[];
}

export type PrimaryEvidenceFinder = (node: StructuralNode) => {
  filePath?: string;
  lineNumber?: number;
};

export type ResolvedSystemConfig = DesignSystemConfig;
