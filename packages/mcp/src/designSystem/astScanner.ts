/**
 * packages/mcp/src/designSystem/astScanner.ts
 *
 * Single-pass TypeScript/TSX AST scanner for component styling conventions, Tailwind v4 utilities,
 * magic spacing steps, intra-function className variable dataflow, JSX skeletons, prop contracts,
 * ancestor-propagated Tailwind color pairs, nested interactive checks, stateful UI shapes, and
 * canvas slot-recorder provenance (including local variable binding attribution).
 */

import { createHash } from "node:crypto";
import ts from "typescript";
import { looksLikeColorLiteral } from "./color.js";
import {
  DEFAULT_ATOM_CATALOG,
  DEFAULT_DESIGN_SYSTEM_CONFIG,
  type AtomDefinition,
  type AtomMatcher,
} from "./config.js";
import type { TailwindClassPairCandidate } from "./contrast.js";
import { getLineSnippet, VAR_REF_RE } from "./cssParser.js";
import { isPreprocessedUiComponentFile } from "./preprocessors.js";
import type {
  ArbitraryTailwindOccurrence,
  CanvasLiteralOccurrence,
  ComponentPropSignature,
  InlineStyleLiteralOccurrence,
  InvariantViolation,
  JsxCallSiteRecord,
  JsxSkeletonOccurrence,
  MagicSpacingOccurrence,
  NestedInteractiveFinding,
  PrimitiveScaleSkipOccurrence,
  RawDomPrimitiveOccurrence,
  StylingConvention,
  TokenReferenceOccurrence,
} from "./types.js";
import {
  arbitraryTailwindValue,
  extractColorLiterals,
  extractLengthLiterals,
  type LiteralValueOccurrence,
} from "./valueClusters.js";

/** Core Tailwind utility prefixes (v3 + v4), matched after stripping variant/important prefixes. */
const TAILWIND_CORE_UTILITY_RE =
  /^-?(flex|inline-flex|inline-grid|grid|block|inline-block|inline|contents|table|hidden|sr-only|not-sr-only|visible|invisible|collapse|isolate|isolation-|items-|justify-|content-|self-|place-|order-|grow|shrink|basis-|gap-|space-[xy]-|divide-|p[xytblrse]?-|m[xytblrse]?-|w-|h-|size-|min-[wh]-|max-[wh]-|aspect-|text-|font-|leading-|tracking-|indent-|align-|whitespace-|break-|truncate|line-clamp-|uppercase|lowercase|capitalize|normal-case|italic|not-italic|underline|no-underline|line-through|overline|decoration-|tabular-nums|oldstyle-nums|lining-nums|proportional-nums|antialiased|subpixel-antialiased|list-|object-|bg-|from-|via-|to-|fill-|stroke-|border|rounded|outline|ring|inset-ring|shadow|opacity-|mix-blend-|z-|relative|absolute|fixed|sticky|static|inset-|top-|right-|bottom-|left-|start-|end-|overflow-|overscroll-|scroll-|snap-|touch-|cursor-|select-|pointer-events-|resize|appearance-|will-change-|transition|duration-|ease-|delay-|animate-|transform|scale-|rotate-|translate-|skew-|origin-|backdrop-|grid-cols-|grid-rows-|col-|row-|auto-cols-|auto-rows-|accent-|caret-|group$|peer$)/;

const TAILWIND_VARIANT_PREFIX_RE = /^(?:(?:[a-z0-9_@/-]+|\[[^\]]+\]):)+/i;

export function isTailwindUtilityToken(token: string): boolean {
  if (!token) return false;
  if (token.includes("[") && TAILWIND_ARBITRARY_TEST_RE.test(token)) return true;
  let core = token.replace(TAILWIND_VARIANT_PREFIX_RE, "");
  if (core.startsWith("!")) core = core.slice(1);
  if (core.endsWith("!")) core = core.slice(0, -1);
  // Support opacity modifier like `bg-hud/80`, `text-accent/50`
  const slashIdx = core.indexOf("/");
  if (slashIdx > 0 && !core.includes("[")) {
    core = core.slice(0, slashIdx);
  }
  return TAILWIND_CORE_UTILITY_RE.test(core);
}

const TAILWIND_ARBITRARY_TEST_RE = /^[a-zA-Z0-9_:@/.-]+-\[[^\]]+\]!?$/;
export const ARBITRARY_TW_RE = /(?:^|\s)([a-zA-Z0-9_:@/.-]+-\[[^\]]+\]!?)/g;

const PALETTE_TW_RE =
  /(?:^|\s)(?:[a-z0-9-]+:)*(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|divide|accent|caret|shadow)-([a-z][a-z-]*?)-(\d{1,4})(?:\/\d+)?(?![\w-])/g;

export const TAILWIND_DEFAULT_PALETTES = new Set([
  "slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow", "lime",
  "green", "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia",
  "pink", "rose",
]);

const STANDARD_TAILWIND_PALETTE_STEPS = new Set([
  "50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950",
]);

const STANDARD_TAILWIND_SPACING_STEPS = new Set([
  "0", "0.5", "1", "1.5", "2", "2.5", "3", "3.5", "4", "5", "6", "7", "8", "9",
  "10", "11", "12", "14", "16", "20", "24", "28", "32", "36", "40", "44", "48",
  "52", "56", "60", "64", "72", "80", "96",
]);

const MAGIC_SPACING_UTIL_RE =
  /^(?:[a-z0-9-]+:)*-?(w|h|min-w|min-h|max-w|max-h|size|p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|ms|me|gap|gap-x|gap-y|space-x|space-y|top|right|bottom|left|inset|inset-x|inset-y)-(\d+(?:\.\d+)?)$/;

const CLASS_HELPER_CALLEES = new Set([
  "cva", "tv", "clsx", "cn", "twMerge", "classNames", "classnames", "cx", "twJoin",
]);

const CSS_IN_JS_MODULES = [
  "styled-components",
  "@emotion/styled",
  "@emotion/react",
  "@emotion/css",
  "@mui/material",
  "@mui/system",
  "@chakra-ui/react",
  "@mantine/core",
  "theme-ui",
  "@stitches/react",
  "@vanilla-extract/css",
  "@linaria/core",
  "goober",
];

export interface ScanOptions {
  /** Class names defined in the repo's own stylesheets (derived; replaces any hardcoded prefix). */
  knownCssClasses?: ReadonlySet<string>;
  /** Extra class-name prefixes that always count as stylesheet classes. */
  cssClassPrefixes?: readonly string[];
  /** Atom catalog used to detect raw DOM elements that should be shared atoms. */
  atomDefinitions?: readonly AtomDefinition[];
  /** Regex source: props matching it must not receive raw color literals. */
  colorPropPattern?: string;
  /** Factory function names that create a canvas slot recorder. Empty = no canvas-slot provenance. */
  canvasSlotRecorderFactories?: readonly string[];
  /** Helper names whose call result is a token-sourced canvas value (counted as "css" slots). */
  canvasCssValueHelpers?: readonly string[];
  /** Helper names whose first string-literal `--token` argument reads a CSS token onto canvas. */
  canvasTokenReaderHelpers?: readonly string[];
  /** Color utility slugs explicitly backed by repo CSS `@theme` / token declarations. */
  knownThemeColorSlugs?: ReadonlySet<string>;
  /** Typography size slugs defined as `@theme --text-<slug>` without color backing. */
  nonColorThemeTextSlugs?: ReadonlySet<string>;
  /** Spacing numeric steps explicitly defined as custom `--spacing-<N>` tokens. */
  knownThemeSpacingSteps?: ReadonlySet<string>;
}

function classifyArbitraryTailwindCategory(
  cls: string
): ArbitraryTailwindOccurrence["category"] {
  const base = cls.split(":").pop() ?? cls;
  if (/^(text|font|leading|tracking)-/.test(base)) return "typography";
  if (/^(w|h|min-w|min-h|max-w|max-h|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|top|right|bottom|left|inset)-/.test(base)) {
    return "spacing-sizing";
  }
  if (/^(rounded|border)-/.test(base)) return "radius-border";
  if (/^stroke-\[([^\]]+)\]$/.test(base)) {
    const inner = base.match(/^stroke-\[([^\]]+)\]$/)?.[1]?.trim() ?? "";
    if (/^-?\d+(\.\d+)?(px|rem|em|%)?$/.test(inner)) {
      return "radius-border";
    }
  }
  if (/^(bg|from|via|to|ring|fill|stroke)-/.test(base)) return "color";
  return "layout";
}

function atomMatcherHits(
  m: AtomMatcher,
  tagName: string,
  roleAttr: string | undefined,
  classAttr: string,
  getAttr: (name: string) => string | undefined
): boolean {
  if (m.tag !== undefined) {
    const tags = Array.isArray(m.tag) ? m.tag : [m.tag];
    if (!tags.includes(tagName)) return false;
  }
  if (m.role !== undefined && m.role !== roleAttr) return false;
  if (m.classPattern !== undefined) {
    try {
      if (!new RegExp(m.classPattern, "i").test(classAttr)) return false;
    } catch {
      return false;
    }
  }
  if (m.attrs) {
    for (const [k, v] of Object.entries(m.attrs)) {
      if (getAttr(k) !== v) return false;
    }
  }
  return (
    m.tag !== undefined ||
    m.role !== undefined ||
    m.classPattern !== undefined ||
    m.attrs !== undefined
  );
}

function scoreAtomMatcher(m: AtomMatcher): number {
  return (
    (m.role !== undefined ? 4 : 0) +
    (m.attrs ? Object.keys(m.attrs).length * 3 : 0) +
    (m.classPattern !== undefined ? 2 : 0) +
    (m.tag !== undefined ? 1 : 0)
  );
}

const SVG_PRIMITIVE_TAGS = new Set([
  "svg", "path", "circle", "rect", "line", "polyline", "polygon",
  "g", "defs", "clipPath", "linearGradient", "radialGradient", "stop",
  "mask", "pattern", "use", "symbol", "ellipse", "text", "tspan",
  "foreignObject", "marker", "filter", "feGaussianBlur", "feOffset",
  "feBlend", "feColorMatrix", "feMerge", "feMergeNode",
]);

function isInsideSvgSubtree(node: ts.Node, sf: ts.SourceFile): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isJsxElement(cur)) {
      const ancestorTag = cur.openingElement.tagName.getText(sf);
      if (ancestorTag === "foreignObject") return false;
      if (ancestorTag === "svg") return true;
    }
    cur = cur.parent;
  }
  return false;
}

const STATE_HOOK_NAMES = new Set([
  "useState", "useReducer", "useContext", "useSyncExternalStore", "useStore", "useSignal",
  "React.useState", "React.useReducer", "React.useContext",
]);

const INTERACTIVE_DOM_TAGS = new Set([
  "button", "a", "input", "select", "textarea", "summary",
]);

const INTERACTIVE_ARIA_ROLES = new Set([
  "button", "link", "tab", "radio", "checkbox", "switch", "menuitem", "option",
]);

export interface ElementStyleSnapshot {
  tag: string;
  role?: string;
  isRootElement: boolean;
  classes: string[];
  inlineStyle: Record<string, string>;
  lineNumber: number;
  snippet: string;
}

export interface TailwindTypographyUsageGroup {
  classes: string[];
  filePath: string;
  lineNumber: number;
  snippet: string;
}

export interface RawUiShapeCandidate {
  shapeKind: "Tabs" | "SegmentedControl" | "BadgePill";
  filePath: string;
  lineNumber: number;
  snippet: string;
  /** File character start offsets of inner raw buttons absorbed into Tabs/SegmentedControl. */
  absorbedButtonStarts: number[];
  /** Variant count (number of explicit tabs/options, or undefined when `.map()`). */
  variantCount?: number;
  containerClasses: string[];
  itemClasses: string[];
  inlineStyle: Record<string, string>;
}

export interface ScannedComponentBucket {
  name: string;
  lineNumber: number;
  endLineNumber: number;
  isExported: boolean;
  jsxDomElementCount: number;
  jsxCustomComponentCount: number;
  stateHookCount: number;
  propContract: ComponentPropSignature[];
  jsxCallSites: JsxCallSiteRecord[];
  jsxSkeletons: JsxSkeletonOccurrence[];
  stylingConventions: Set<StylingConvention>;
  cssClassesUsed: Set<string>;
  cssClassOccurrences: Array<{ className: string; lineNumber: number; snippet: string }>;
  dynamicClassPrefixes: Set<string>;
  tokensConsumed: Set<string>;
  arbitraryTailwind: ArbitraryTailwindOccurrence[];
  magicSpacingUtilities: MagicSpacingOccurrence[];
  primitiveScaleSkips: PrimitiveScaleSkipOccurrence[];
  inlineStyleLiterals: InlineStyleLiteralOccurrence[];
  usesSlotRecorder: boolean;
  canvasCssCount: number;
  canvasTsConstCount: number;
  canvasLiteralCount: number;
  canvasLiterals: CanvasLiteralOccurrence[];
  rawDomPrimitives: RawDomPrimitiveOccurrence[];
  /** Parallel char offsets (`node.getStart(sf)`) aligned with `rawDomPrimitives`. */
  rawDomOffsets: number[];
  nestedInteractive: NestedInteractiveFinding[];
  uiShapeCandidates: RawUiShapeCandidate[];
  elementStyleSnapshots: ElementStyleSnapshot[];
  tailwindTypographyGroups: TailwindTypographyUsageGroup[];
  renderedComponents: Set<string>;
  paletteClassCandidates: Array<{
    className: string;
    palette: string;
    step: string;
    filePath: string;
    lineNumber: number;
    snippet: string;
  }>;
  tsTokenRefs: TokenReferenceOccurrence[];
  literalValues: LiteralValueOccurrence[];
  domTags: Set<string>;
  invariantViolations: InvariantViolation[];
  tailwindUtilityCount: number;
  tailwindClassesUsed: Array<{ className: string; lineNumber: number; snippet: string }>;
  rootElement?: {
    tag: string;
    classes: string;
    styleProps: Record<string, string>;
    lineNumber: number;
    snippet: string;
  };
}

export interface ScannedFileAstResult {
  filePath: string;
  definedFontVars: Array<{
    name: string;
    lineNumber: number;
    scope?: "global" | "scoped";
    fontFamily?: string;
  }>;
  tokenReferences: TokenReferenceOccurrence[];
  cssImports: string[];
  tailwindClassPairs: TailwindClassPairCandidate[];
  importedModules: string[];
  importedBindings: Map<string, { specifier: string; importedName: string }>;
  reExports: Array<{ exportedName: string; sourceName: string; specifier: string }>;
  variantAxes: Record<string, string[]>;
  functionsAndClasses: Map<string, ScannedComponentBucket>;
}

const NON_TRIVIAL_INLINE_STYLE_PROPS = new Set([
  "color", "background", "backgroundColor", "border", "borderColor", "borderRadius",
  "padding", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight",
  "margin", "marginTop", "marginBottom", "marginLeft", "marginRight",
  "fontSize", "fontFamily", "boxShadow", "gap",
]);

const STYLE_VECTOR_INLINE_PROPS = new Set([
  "height", "minHeight", "padding", "paddingInline", "paddingBlock",
  "paddingLeft", "paddingRight", "paddingTop", "paddingBottom",
  "gap", "fontFamily", "fontSize", "fontWeight", "lineHeight",
  "letterSpacing", "textTransform", "borderRadius", "border",
  "borderWidth", "borderColor", "background", "backgroundColor", "color",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft", "width", "minWidth",
]);

const NON_COLOR_TEXT_SLUGS = new Set([
  "xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl",
  "left", "center", "right", "justify", "start", "end",
  "wrap", "nowrap", "balance", "pretty",
  "ellipsis", "clip",
  "transparent", "current", "inherit",
]);

const NON_COLOR_BG_SLUGS = new Set([
  "none", "auto", "cover", "contain",
  "center", "top", "bottom", "left", "right",
  "left-top", "left-bottom", "right-top", "right-bottom",
  "repeat", "no-repeat", "repeat-x", "repeat-y", "repeat-round", "repeat-space",
  "fixed", "local", "scroll",
  "transparent", "current", "inherit",
]);

const NON_COLOR_BG_PREFIXES = [
  "clip-", "origin-", "gradient-", "linear-", "radial-", "conic-", "size-", "position-",
];

function isDefaultTailwindPaletteSlug(
  slug: string,
  knownThemeColorSlugs?: ReadonlySet<string>
): boolean {
  if (knownThemeColorSlugs?.has(slug)) return false;
  if (slug === "white" || slug === "black") return true;
  const m = /^([a-z-]+)-(\d{1,4})$/.exec(slug);
  if (!m || !TAILWIND_DEFAULT_PALETTES.has(m[1]!)) return false;
  if (!knownThemeColorSlugs) return true;
  return STANDARD_TAILWIND_PALETTE_STEPS.has(m[2]!);
}

function extractColorUtilitySlugsFromTokens(
  tokens: readonly string[],
  knownThemeColorSlugs?: ReadonlySet<string>,
  nonColorThemeTextSlugs?: ReadonlySet<string>
): Map<string, { bg: string[]; fg: string[] }> {
  const byVariant = new Map<string, { bg: string[]; fg: string[] }>();
  for (const tok of tokens) {
    const colonIdx = tok.lastIndexOf(":");
    const variant = colonIdx >= 0 ? tok.slice(0, colonIdx) : "";
    const base = colonIdx >= 0 ? tok.slice(colonIdx + 1) : tok;
    if (base.startsWith("bg-")) {
      const slug = base.slice(3);
      if (
        !slug ||
        slug.includes("[") ||
        slug.includes("/") ||
        NON_COLOR_BG_SLUGS.has(slug) ||
        NON_COLOR_BG_PREFIXES.some((p) => slug.startsWith(p)) ||
        isDefaultTailwindPaletteSlug(slug, knownThemeColorSlugs)
      ) {
        continue;
      }
      let bucket = byVariant.get(variant);
      if (!bucket) {
        bucket = { bg: [], fg: [] };
        byVariant.set(variant, bucket);
      }
      if (!bucket.bg.includes(slug)) bucket.bg.push(slug);
    } else if (base.startsWith("text-")) {
      const slug = base.slice(5);
      if (
        !slug ||
        slug.includes("[") ||
        slug.includes("/") ||
        NON_COLOR_TEXT_SLUGS.has(slug) ||
        nonColorThemeTextSlugs?.has(slug) ||
        isDefaultTailwindPaletteSlug(slug, knownThemeColorSlugs)
      ) {
        continue;
      }
      let bucket = byVariant.get(variant);
      if (!bucket) {
        bucket = { bg: [], fg: [] };
        byVariant.set(variant, bucket);
      }
      if (!bucket.fg.includes(slug)) bucket.fg.push(slug);
    }
  }
  return byVariant;
}

function isTypographyTailwindClass(tok: string): boolean {
  const base = tok.replace(TAILWIND_VARIANT_PREFIX_RE, "");
  return /^(?:text|font|leading|tracking|uppercase|lowercase|capitalize|normal-case|italic|not-italic|tabular-nums)/.test(
    base
  );
}

export function scanTsxOrTsFile(
  filePath: string,
  sourceText: string,
  scanOptions: ScanOptions = {}
): ScannedFileAstResult {
  const knownCssClasses = scanOptions.knownCssClasses;
  const cssClassPrefixes = scanOptions.cssClassPrefixes ?? [];
  const atomDefinitions = scanOptions.atomDefinitions ?? DEFAULT_ATOM_CATALOG;
  const knownThemeColorSlugs = scanOptions.knownThemeColorSlugs;
  const nonColorThemeTextSlugs = scanOptions.nonColorThemeTextSlugs;
  const knownThemeSpacingSteps = scanOptions.knownThemeSpacingSteps;

  const colorPropRe = (() => {
    try {
      return new RegExp(
        scanOptions.colorPropPattern ?? DEFAULT_DESIGN_SYSTEM_CONFIG.invariants.colorPropPattern
      );
    } catch {
      return new RegExp(DEFAULT_DESIGN_SYSTEM_CONFIG.invariants.colorPropPattern);
    }
  })();
  const slotRecorderFactories = scanOptions.canvasSlotRecorderFactories ?? [];
  const canvasCssValueHelpers = scanOptions.canvasCssValueHelpers ?? [];
  const canvasTokenReaderHelpers = scanOptions.canvasTokenReaderHelpers ?? [];
  const isKnownCssClass = (tok: string): boolean =>
    Boolean(knownCssClasses?.has(tok)) || cssClassPrefixes.some((p) => tok.startsWith(p));

  const scriptKind =
    filePath.endsWith(".tsx") || isPreprocessedUiComponentFile(filePath)
      ? ts.ScriptKind.TSX
      : /\.(jsx|js|mjs|cjs)$/i.test(filePath)
        ? ts.ScriptKind.JSX
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );
  const rawLines = sourceText.split(/\r?\n/);
  const getLine = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const definedFontVars: ScannedFileAstResult["definedFontVars"] = [];
  const tokenReferences: TokenReferenceOccurrence[] = [];
  const cssImports: string[] = [];
  const tailwindClassPairs: TailwindClassPairCandidate[] = [];
  const seenLocalTwPairs = new Set<string>();

  const recordTailwindClassBranches = (
    branches: string[][],
    lineNumber: number,
    inheritedBgByVariant?: ReadonlyMap<string, string[]>
  ) => {
    for (const tokens of branches) {
      if (tokens.length === 0) continue;
      const byVariant = extractColorUtilitySlugsFromTokens(
        tokens,
        knownThemeColorSlugs,
        nonColorThemeTextSlugs
      );
      for (const [variant, { bg, fg }] of byVariant.entries()) {
        const effBg =
          bg.length > 0
            ? bg
            : inheritedBgByVariant?.get(variant) ??
              (variant !== "" ? inheritedBgByVariant?.get("") : undefined) ??
              [];
        if (effBg.length === 0 || fg.length === 0) continue;
        for (const fgSlug of fg) {
          for (const bgSlug of effBg) {
            const key = `${fgSlug}::${bgSlug}`;
            if (!seenLocalTwPairs.has(key)) {
              seenLocalTwPairs.add(key);
              tailwindClassPairs.push({ fgSlug, bgSlug, filePath, lineNumber });
            }
          }
        }
      }
    }
  };

  const functionsAndClasses: ScannedFileAstResult["functionsAndClasses"] = new Map();

  const typeMembersByName = new Map<string, ts.NodeArray<ts.TypeElement>>();
  const typeExtendsByName = new Map<string, string[]>();
  const typeAliasNodeByName = new Map<string, ts.TypeNode>();
  const importedModules: string[] = [];
  const importedBindings = new Map<string, { specifier: string; importedName: string }>();
  const reExports: Array<{ exportedName: string; sourceName: string; specifier: string }> = [];
  const cssModuleBindings = new Set<string>();
  const variantAxes: Record<string, string[]> = {};
  const consumedStringNodes = new Set<ts.Node>();
  let hasPixiImport = false;
  let hasCssInJs = false;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      importedModules.push(spec);
      const clause = stmt.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) {
          importedBindings.set(clause.name.text, { specifier: spec, importedName: "default" });
        }
        if (clause.namedBindings) {
          if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue;
              importedBindings.set(el.name.text, {
                specifier: spec,
                importedName: (el.propertyName ?? el.name).text,
              });
            }
          } else if (ts.isNamespaceImport(clause.namedBindings)) {
            importedBindings.set(clause.namedBindings.name.text, {
              specifier: spec,
              importedName: "*",
            });
          }
        }
      }
      if (spec === "pixi.js" || spec.startsWith("pixi.js/") || spec === "pixi-viewport") {
        hasPixiImport = true;
      }
      if (CSS_IN_JS_MODULES.some((m) => spec === m || spec.startsWith(`${m}/`))) {
        hasCssInJs = true;
      }
      if (/\.module\.(?:css|scss|sass|less)$/.test(spec)) {
        if (clause?.name) cssModuleBindings.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          cssModuleBindings.add(clause.namedBindings.name.text);
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text;
      if (!stmt.exportClause) {
        reExports.push({ exportedName: "*", sourceName: "*", specifier: spec });
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          reExports.push({
            exportedName: el.name.text,
            sourceName: (el.propertyName ?? el.name).text,
            specifier: spec,
          });
        }
      }
    }
    if (ts.isInterfaceDeclaration(stmt) && stmt.name) {
      typeMembersByName.set(stmt.name.text, stmt.members);
      const ext: string[] = [];
      for (const h of stmt.heritageClauses ?? []) {
        if (h.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const t of h.types) ext.push(t.expression.getText(sf));
      }
      typeExtendsByName.set(stmt.name.text, ext);
    } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name) {
      typeAliasNodeByName.set(stmt.name.text, stmt.type);
      if (ts.isTypeLiteralNode(stmt.type)) {
        typeMembersByName.set(stmt.name.text, stmt.type.members);
      }
    }
  }

  const literalUnionValues = (t: ts.TypeNode | undefined): string[] | undefined => {
    if (!t) return undefined;
    const node = ts.isParenthesizedTypeNode(t) ? t.type : t;
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      return [node.literal.text];
    }
    if (ts.isUnionTypeNode(node)) {
      const vals: string[] = [];
      for (const part of node.types) {
        if (ts.isLiteralTypeNode(part) && ts.isStringLiteral(part.literal)) {
          vals.push(part.literal.text);
        } else if (ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword) {
          continue;
        } else if (part.kind === ts.SyntaxKind.UndefinedKeyword) {
          continue;
        } else {
          return vals.length > 0 ? vals : undefined;
        }
      }
      return vals.length > 0 ? vals : undefined;
    }
    return undefined;
  };

  const collectPropsFromTypeNode = (
    typeNode: ts.TypeNode,
    into: Map<string, ComponentPropSignature>,
    visited: Set<string>
  ): void => {
    const addMembers = (members: ts.NodeArray<ts.TypeElement>) => {
      for (const m of members) {
        if (ts.isPropertySignature(m) && m.name) {
          const propName = m.name.getText(sf);
          const full = m.type ? m.type.getText(sf).replace(/\s+/g, " ").trim() : "unknown";
          const variants = literalUnionValues(m.type);
          into.set(propName, {
            name: propName,
            type: full.slice(0, 160),
            required: !m.questionToken,
            ...(variants ? { variants } : {}),
          });
        }
      }
    };
    const addByName = (name: string) => {
      if (visited.has(name)) return;
      visited.add(name);
      if (/(?:Button|Input|Select|Textarea|Fieldset|Optgroup|Option)HTMLAttributes/i.test(name)) {
        if (!into.has("disabled")) {
          into.set("disabled", { name: "disabled", type: "boolean", required: false });
        }
      }
      const members = typeMembersByName.get(name);
      if (members) addMembers(members);
      for (const parent of typeExtendsByName.get(name) ?? []) addByName(parent);
      const alias = typeAliasNodeByName.get(name);
      if (alias && !ts.isTypeLiteralNode(alias)) collectPropsFromTypeNode(alias, into, visited);
    };
    if (ts.isTypeLiteralNode(typeNode)) {
      addMembers(typeNode.members);
    } else if (ts.isTypeReferenceNode(typeNode)) {
      addByName(typeNode.typeName.getText(sf));
    } else if (ts.isIntersectionTypeNode(typeNode)) {
      for (const part of typeNode.types) collectPropsFromTypeNode(part, into, visited);
    } else if (ts.isParenthesizedTypeNode(typeNode)) {
      collectPropsFromTypeNode(typeNode.type, into, visited);
    }
  };

  const extractPropContractFromFunc = (
    fn: ts.FunctionLikeDeclarationBase,
    fallbackPropsType?: ts.TypeNode
  ): ComponentPropSignature[] => {
    const propsMap = new Map<string, ComponentPropSignature>();
    const firstParam = fn.parameters[0];
    const declared = firstParam?.type ?? fallbackPropsType;
    if (declared) collectPropsFromTypeNode(declared, propsMap, new Set());

    if (firstParam && ts.isObjectBindingPattern(firstParam.name)) {
      for (const el of firstParam.name.elements) {
        if (ts.isIdentifier(el.name)) {
          const propName =
            el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          const existing = propsMap.get(propName);
          if (existing) {
            if (el.initializer) existing.required = false;
          } else {
            propsMap.set(propName, {
              name: propName,
              type: "unknown",
              required: !el.initializer,
            });
          }
        }
      }
    }

    return [...propsMap.values()];
  };

  const ensureOwnerBucket = (
    name: string,
    lineNumber: number,
    endLineNumber: number,
    isExported: boolean
  ): ScannedComponentBucket => {
    let b = functionsAndClasses.get(name);
    if (!b) {
      b = {
        name,
        lineNumber,
        endLineNumber,
        isExported,
        jsxDomElementCount: 0,
        jsxCustomComponentCount: 0,
        stateHookCount: 0,
        propContract: [],
        jsxCallSites: [],
        jsxSkeletons: [],
        stylingConventions: new Set(),
        cssClassesUsed: new Set(),
        cssClassOccurrences: [],
        dynamicClassPrefixes: new Set(),
        tokensConsumed: new Set(),
        arbitraryTailwind: [],
        magicSpacingUtilities: [],
        primitiveScaleSkips: [],
        inlineStyleLiterals: [],
        usesSlotRecorder: false,
        canvasCssCount: 0,
        canvasTsConstCount: 0,
        canvasLiteralCount: 0,
        canvasLiterals: [],
        rawDomPrimitives: [],
        rawDomOffsets: [],
        nestedInteractive: [],
        uiShapeCandidates: [],
        elementStyleSnapshots: [],
        tailwindTypographyGroups: [],
        renderedComponents: new Set(),
        paletteClassCandidates: [],
        tsTokenRefs: [],
        literalValues: [],
        domTags: new Set(),
        invariantViolations: [],
        tailwindUtilityCount: 0,
        tailwindClassesUsed: [],
      };
      functionsAndClasses.set(name, b);
    }
    return b;
  };

  const moduleBucket = ensureOwnerBucket("__module__", 1, rawLines.length, true);

  // Scope stacks for Upgrade 1A (className bindings), 1B (slot recorder bindings), 2/4 (JSX stacks)
  const classEnvStack: Array<Map<string, { branches: string[][]; dynamicPrefixes: string[] }>> = [
    new Map(),
  ];
  const slotBindingStack: Array<
    Map<
      string,
      Array<{
        kind: "lit" | "tsConst" | "css";
        rawVal: string;
        lineNumber: number;
        snippet: string;
        used: boolean;
      }>
    >
  > = [new Map()];
  const interactiveAncestorStack: Array<{ label: string; lineNumber: number }> = [];
  const bgAncestorStack: Array<Map<string, string[]>> = [];

  const lookupClassBinding = (
    name: string
  ): { branches: string[][]; dynamicPrefixes: string[] } | undefined => {
    for (let i = classEnvStack.length - 1; i >= 0; i--) {
      const hit = classEnvStack[i]!.get(name);
      if (hit) return hit;
    }
    return undefined;
  };

  const lookupSlotBinding = (name: string) => {
    for (let i = slotBindingStack.length - 1; i >= 0; i--) {
      const hit = slotBindingStack[i]!.get(name);
      if (hit) return hit;
    }
    return undefined;
  };

  const recordSlotVarOrigin = (
    varName: string,
    entry: {
      kind: "lit" | "tsConst" | "css";
      rawVal: string;
      lineNumber: number;
      snippet: string;
      used: boolean;
    }
  ) => {
    const scope = slotBindingStack[slotBindingStack.length - 1]!;
    let list = scope.get(varName);
    if (!list) {
      list = [];
      scope.set(varName, list);
    }
    list.push(entry);
  };

  const MAX_CLASS_BRANCHES = 24;

  const collectClassTokenBranchesWithEnv = (
    expr: ts.Expression,
    depth = 0,
    dynamicPrefixesOut?: Set<string>
  ): string[][] => {
    if (depth > 8) return [[]];
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return [expr.text.split(/\s+/).filter(Boolean)];
    }
    if (ts.isIdentifier(expr)) {
      const bound = lookupClassBinding(expr.text);
      if (bound && dynamicPrefixesOut) {
        for (const p of bound.dynamicPrefixes) dynamicPrefixesOut.add(p);
      }
      return bound ? bound.branches.map((b) => [...b]) : [[]];
    }
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isTypeAssertionExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    ) {
      return collectClassTokenBranchesWithEnv(expr.expression, depth + 1, dynamicPrefixesOut);
    }
    if (ts.isTemplateExpression(expr)) {
      const rawHead = expr.head.text;
      let headPrefixStem: string | null = null;
      if (/[a-zA-Z0-9_-]-$/.test(rawHead)) {
        const lastSpace = rawHead.lastIndexOf(" ");
        headPrefixStem = rawHead.slice(lastSpace + 1);
      }
      const base: string[] = rawHead
        .split(/\s+/)
        .filter((t) => Boolean(t) && t !== headPrefixStem);
      let branches: string[][] = [base];
      let pendingStem = headPrefixStem;

      for (const span of expr.templateSpans) {
        const subBranches = collectClassTokenBranchesWithEnv(
          span.expression,
          depth + 1,
          dynamicPrefixesOut
        );
        const nonEmptySub = subBranches.filter((b) => b.length > 0);
        const spanText = span.literal.text;
        let nextStem: string | null = null;
        if (/[a-zA-Z0-9_-]-$/.test(spanText)) {
          const lastSpace = spanText.lastIndexOf(" ");
          nextStem = spanText.slice(lastSpace + 1);
        }
        const tailTokens = spanText
          .split(/\s+/)
          .filter((t) => Boolean(t) && t !== nextStem);

        if (pendingStem && nonEmptySub.length === 0 && dynamicPrefixesOut) {
          dynamicPrefixesOut.add(`${pendingStem}*`);
        }

        const next: string[][] = [];
        for (const prefix of branches) {
          for (const sub of subBranches) {
            if (pendingStem && sub.length > 0 && !/^\s/.test(span.literal.text)) {
              const joinedFirst = `${pendingStem}${sub[0]!}`;
              next.push([...prefix, joinedFirst, ...sub.slice(1), ...tailTokens]);
            } else {
              next.push([...prefix, ...sub, ...tailTokens]);
            }
            if (next.length >= MAX_CLASS_BRANCHES) break;
          }
          if (next.length >= MAX_CLASS_BRANCHES) break;
        }
        branches = next;
        pendingStem = nextStem;
      }
      if (pendingStem && dynamicPrefixesOut) {
        dynamicPrefixesOut.add(`${pendingStem}*`);
      }
      return branches;
    }
    if (ts.isConditionalExpression(expr)) {
      return [
        ...collectClassTokenBranchesWithEnv(expr.whenTrue, depth + 1, dynamicPrefixesOut),
        ...collectClassTokenBranchesWithEnv(expr.whenFalse, depth + 1, dynamicPrefixesOut),
      ].slice(0, MAX_CLASS_BRANCHES);
    }
    if (ts.isBinaryExpression(expr)) {
      if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        return [
          [],
          ...collectClassTokenBranchesWithEnv(expr.right, depth + 1, dynamicPrefixesOut),
        ].slice(0, MAX_CLASS_BRANCHES);
      }
      if (
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ) {
        return [
          ...collectClassTokenBranchesWithEnv(expr.left, depth + 1, dynamicPrefixesOut),
          ...collectClassTokenBranchesWithEnv(expr.right, depth + 1, dynamicPrefixesOut),
        ].slice(0, MAX_CLASS_BRANCHES);
      }
      if (expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = collectClassTokenBranchesWithEnv(expr.left, depth + 1, dynamicPrefixesOut);
        const right = collectClassTokenBranchesWithEnv(expr.right, depth + 1, dynamicPrefixesOut);
        const combined: string[][] = [];
        for (const l of left) {
          for (const r of right) {
            combined.push([...l, ...r]);
            if (combined.length >= MAX_CLASS_BRANCHES) break;
          }
          if (combined.length >= MAX_CLASS_BRANCHES) break;
        }
        return combined;
      }
    }
    if (ts.isArrayLiteralExpression(expr)) {
      let combined: string[][] = [[]];
      for (const el of expr.elements) {
        if (ts.isOmittedExpression(el)) continue;
        const inner = ts.isSpreadElement(el) ? el.expression : el;
        const argBranches = collectClassTokenBranchesWithEnv(inner, depth + 1, dynamicPrefixesOut);
        if (argBranches.every((b) => b.length === 0)) continue;
        const next: string[][] = [];
        for (const cur of combined) {
          for (const ab of argBranches) {
            next.push([...cur, ...ab]);
            if (next.length >= MAX_CLASS_BRANCHES) break;
          }
          if (next.length >= MAX_CLASS_BRANCHES) break;
        }
        combined = next;
      }
      return combined;
    }
    if (ts.isCallExpression(expr)) {
      if (ts.isPropertyAccessExpression(expr.expression)) {
        const methodName = expr.expression.name.text;
        const recv = expr.expression.expression;
        if (methodName === "join" || methodName === "filter" || methodName === "concat" || methodName === "flat") {
          return collectClassTokenBranchesWithEnv(recv, depth + 1, dynamicPrefixesOut);
        }
      }
      let combined: string[][] = [[]];
      for (const arg of expr.arguments) {
        const argBranches = collectClassTokenBranchesWithEnv(arg, depth + 1, dynamicPrefixesOut);
        if (argBranches.every((b) => b.length === 0)) continue;
        const next: string[][] = [];
        for (const cur of combined) {
          for (const ab of argBranches) {
            next.push([...cur, ...ab]);
            if (next.length >= MAX_CLASS_BRANCHES) break;
          }
          if (next.length >= MAX_CLASS_BRANCHES) break;
        }
        combined = next;
      }
      return combined;
    }
    return [[]];
  };

  const maybeBindClassVariable = (name: string, init: ts.Expression) => {
    const dynSet = new Set<string>();
    const branches = collectClassTokenBranchesWithEnv(init, 0, dynSet).filter((b) => b.length > 0);
    if (branches.length === 0 && dynSet.size === 0) return;
    const flatTokens = branches.flat();
    const plausible = flatTokens.every((t) => /^[!@-]?[a-zA-Z0-9_.:/\[\]-]+$/.test(t));
    if (!plausible) return;
    classEnvStack[classEnvStack.length - 1]!.set(name, {
      branches,
      dynamicPrefixes: [...dynSet],
    });
  };

  const hasExportModifier = (node: ts.Node): boolean => {
    if (!ts.canHaveModifiers(node)) return false;
    const mods = ts.getModifiers(node);
    return Boolean(
      mods?.some(
        (m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword
      )
    );
  };

  const inspectClassTokens = (
    rawClassStr: string,
    lineNumber: number,
    snippet: string,
    bucket: ScannedComponentBucket
  ) => {
    const tokens = rawClassStr
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const typoTokensInGroup: string[] = [];

    for (const tok of tokens) {
      if (isKnownCssClass(tok)) {
        bucket.stylingConventions.add("css-classes");
        bucket.cssClassesUsed.add(tok);
        bucket.cssClassOccurrences.push({ className: tok, lineNumber, snippet });
      } else if (isTailwindUtilityToken(tok) || tok.includes("[")) {
        bucket.stylingConventions.add("tailwind");
        if (!tok.includes("[")) {
          bucket.tailwindUtilityCount++;
          bucket.tailwindClassesUsed.push({ className: tok, lineNumber, snippet });
          const magicMatch = MAGIC_SPACING_UTIL_RE.exec(tok);
          if (magicMatch && magicMatch[1] && magicMatch[2]) {
            const step = magicMatch[2];
            if (
              Number(step) > 0 &&
              !STANDARD_TAILWIND_SPACING_STEPS.has(step) &&
              !knownThemeSpacingSteps?.has(step)
            ) {
              bucket.magicSpacingUtilities.push({
                className: tok,
                utilityPrefix: magicMatch[1],
                value: step,
                filePath,
                lineNumber,
                snippet,
              });
            }
          }
        }
        if (isTypographyTailwindClass(tok)) {
          typoTokensInGroup.push(tok);
        }
      } else if (/^[a-z][a-z0-9_-]+$/i.test(tok) && !tok.endsWith("-")) {
        bucket.cssClassesUsed.add(tok);
        bucket.cssClassOccurrences.push({ className: tok, lineNumber, snippet });
      }
    }

    if (typoTokensInGroup.length >= 2) {
      bucket.tailwindTypographyGroups.push({
        classes: typoTokensInGroup,
        filePath,
        lineNumber,
        snippet,
      });
    }

    for (const m of rawClassStr.matchAll(ARBITRARY_TW_RE)) {
      const cls = m[1];
      if (!cls) continue;
      bucket.stylingConventions.add("tailwind");
      bucket.arbitraryTailwind.push({
        className: cls,
        category: classifyArbitraryTailwindCategory(cls),
        filePath,
        lineNumber,
        snippet,
      });
    }

    for (const m of rawClassStr.matchAll(PALETTE_TW_RE)) {
      const cls = m[0]?.trim();
      if (!cls || !m[1] || !m[2]) continue;
      bucket.paletteClassCandidates.push({
        className: cls,
        palette: m[1],
        step: m[2],
        filePath,
        lineNumber,
        snippet,
      });
    }

    for (const m of rawClassStr.matchAll(ARBITRARY_TW_RE)) {
      const cls = m[1];
      const raw = cls ? arbitraryTailwindValue(cls) : null;
      if (!cls || !raw) continue;
      const colors = extractColorLiterals(raw);
      const lengths = colors.length === 0 ? extractLengthLiterals(raw) : [];
      for (const c of colors) {
        bucket.literalValues.push({
          kind: "color",
          value: c,
          surface: "tailwind-arbitrary",
          context: cls,
          filePath,
          lineNumber,
          snippet,
        });
      }
      for (const l of lengths) {
        bucket.literalValues.push({
          kind: "length",
          value: l,
          surface: "tailwind-arbitrary",
          context: cls,
          filePath,
          lineNumber,
          snippet,
        });
      }
    }
  };

  const getJsxAttributeString = (
    attrs: ts.JsxAttributes,
    attrName: string
  ): string | undefined => {
    for (const prop of attrs.properties) {
      if (
        ts.isJsxAttribute(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === attrName &&
        prop.initializer
      ) {
        if (ts.isStringLiteral(prop.initializer)) {
          return prop.initializer.text;
        }
        if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          const branches = collectClassTokenBranchesWithEnv(prop.initializer.expression);
          const merged = [...new Set(branches.flat())];
          if (merged.length > 0) return merged.join(" ");
          if (ts.isStringLiteralLike(prop.initializer.expression)) {
            return prop.initializer.expression.text;
          }
          if (ts.isTemplateExpression(prop.initializer.expression)) {
            return (
              prop.initializer.expression.head.text +
              prop.initializer.expression.templateSpans
                .map((s) => s.literal.text)
                .join("")
            );
          }
        }
      }
    }
    return undefined;
  };

  const extractInlineStyleRecord = (attrs: ts.JsxAttributes): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const attr of attrs.properties) {
      if (
        ts.isJsxAttribute(attr) &&
        ts.isIdentifier(attr.name) &&
        attr.name.text === "style" &&
        attr.initializer &&
        ts.isJsxExpression(attr.initializer) &&
        attr.initializer.expression &&
        ts.isObjectLiteralExpression(attr.initializer.expression)
      ) {
        for (const sp of attr.initializer.expression.properties) {
          if (!ts.isPropertyAssignment(sp)) continue;
          const spName = sp.name.getText(sf);
          if (!STYLE_VECTOR_INLINE_PROPS.has(spName)) continue;
          if (ts.isStringLiteralLike(sp.initializer)) {
            out[spName] = sp.initializer.text;
          } else if (ts.isNumericLiteral(sp.initializer)) {
            out[spName] = `${sp.initializer.text}px`;
          }
        }
      }
    }
    return out;
  };

  interface InternalSkeletonNode {
    canonicalSig: string;
    shapeStr: string;
    rootTag: string;
    elementCount: number;
    rawDomCount: number;
    customCount: number;
    hasSemanticClassOrRole: boolean;
    depth: number;
  }

  const computeJsxSkeletonNode = (
    jsxNode: ts.JsxElement | ts.JsxSelfClosingElement
  ): InternalSkeletonNode | null => {
    const opening = ts.isJsxElement(jsxNode) ? jsxNode.openingElement : jsxNode;
    const tagName = opening.tagName.getText(sf);
    if (SVG_PRIMITIVE_TAGS.has(tagName)) return null;
    const isCustomTag = /^[A-Z]/.test(tagName) || tagName.includes(".");
    const isRawDomTag = !isCustomTag && /^[a-z]/.test(tagName);

    const roleAttr = getJsxAttributeString(opening.attributes, "role");
    const classAttr = getJsxAttributeString(opening.attributes, "className") ?? "";
    const firstSemanticClass = classAttr
      .split(/\s+/)
      .map((t) => t.trim())
      .find((t) => t !== "" && isKnownCssClass(t));
    const cleanBlockClass = firstSemanticClass
      ? firstSemanticClass.split("--")[0]
      : undefined;
    const hasOwnSemantic = Boolean(roleAttr || cleanBlockClass);

    const tagDescriptor = roleAttr
      ? `${tagName}[role=${roleAttr}]`
      : cleanBlockClass
        ? `${tagName}.${cleanBlockClass}`
        : tagName;

    if (ts.isJsxSelfClosingElement(jsxNode)) {
      return {
        canonicalSig: tagDescriptor,
        shapeStr: tagDescriptor,
        rootTag: tagDescriptor,
        elementCount: 1,
        rawDomCount: isRawDomTag ? 1 : 0,
        customCount: isCustomTag ? 1 : 0,
        hasSemanticClassOrRole: hasOwnSemantic,
        depth: 1,
      };
    }

    const childSkeletons: InternalSkeletonNode[] = [];
    const collectDirectJsxChildren = (childrenNodes: ts.NodeArray<ts.Node>) => {
      for (const child of childrenNodes) {
        if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
          const sk = computeJsxSkeletonNode(child);
          if (sk) childSkeletons.push(sk);
        } else if (ts.isJsxFragment(child)) {
          collectDirectJsxChildren(child.children);
        } else if (ts.isJsxExpression(child) && child.expression) {
          const walkExpr = (exprNode: ts.Node) => {
            if (ts.isJsxElement(exprNode) || ts.isJsxSelfClosingElement(exprNode)) {
              const sk = computeJsxSkeletonNode(exprNode);
              if (sk) childSkeletons.push(sk);
              return;
            }
            if (ts.isJsxFragment(exprNode)) {
              collectDirectJsxChildren(exprNode.children);
              return;
            }
            ts.forEachChild(exprNode, walkExpr);
          };
          walkExpr(child.expression);
        }
      }
    };

    collectDirectJsxChildren(jsxNode.children);

    if (childSkeletons.length === 0) {
      return {
        canonicalSig: tagDescriptor,
        shapeStr: tagDescriptor,
        rootTag: tagDescriptor,
        elementCount: 1,
        rawDomCount: isRawDomTag ? 1 : 0,
        customCount: isCustomTag ? 1 : 0,
        hasSemanticClassOrRole: hasOwnSemantic,
        depth: 1,
      };
    }

    let totalElements = 1;
    let totalCustom = isCustomTag ? 1 : 0;
    let totalRawDom = isRawDomTag ? 1 : 0;
    let anySemantic = hasOwnSemantic;
    let maxChildDepth = 0;
    const dedupedChildSigs: string[] = [];
    const dedupedChildShapes: string[] = [];

    for (const c of childSkeletons) {
      totalElements += c.elementCount;
      totalCustom += c.customCount;
      totalRawDom += c.rawDomCount;
      if (c.hasSemanticClassOrRole) anySemantic = true;
      if (c.depth > maxChildDepth) maxChildDepth = c.depth;
      const prevSig = dedupedChildSigs[dedupedChildSigs.length - 1];
      if (prevSig === c.canonicalSig || prevSig === `${c.canonicalSig}+`) {
        dedupedChildSigs[dedupedChildSigs.length - 1] = `${c.canonicalSig}+`;
        dedupedChildShapes[dedupedChildShapes.length - 1] = `${c.shapeStr}+`;
      } else {
        dedupedChildSigs.push(c.canonicalSig);
        dedupedChildShapes.push(c.shapeStr);
      }
    }

    const canonicalSig = `${tagDescriptor}>(${dedupedChildSigs.join(",")})`;
    const shapeStr = `${tagDescriptor} > [${dedupedChildShapes.slice(0, 4).join(", ")}${dedupedChildShapes.length > 4 ? ", ..." : ""}]`;

    return {
      canonicalSig,
      shapeStr,
      rootTag: tagDescriptor,
      elementCount: totalElements,
      rawDomCount: totalRawDom,
      customCount: totalCustom,
      hasSemanticClassOrRole: anySemantic,
      depth: 1 + maxChildDepth,
    };
  };

  /** Detects raw unextracted Tabs, SegmentedControl, and BadgePill shapes on JSX nodes. */
  const inspectUiShapeCandidate = (
    jsxNode: ts.JsxElement,
    bucket: ScannedComponentBucket
  ) => {
    const opening = jsxNode.openingElement;
    const containerTag = opening.tagName.getText(sf);
    if (/^[A-Z]/.test(containerTag) || SVG_PRIMITIVE_TAGS.has(containerTag)) return;

    const containerRole = getJsxAttributeString(opening.attributes, "role");
    const containerClassStr = getJsxAttributeString(opening.attributes, "className") ?? "";
    const containerClasses = containerClassStr.split(/\s+/).filter(Boolean);
    const lineNumber = getLine(opening.getStart(sf));
    const snippet = getLineSnippet(rawLines, lineNumber);

    // 1. Collect direct interactive tab/toggle triggers inside this container (explicit or mapped)
    const directTriggers: Array<{
      startOffset: number;
      tag: string;
      role?: string;
      classes: string[];
      hasAriaSelected: boolean;
      hasAriaPressed: boolean;
      hasAriaChecked: boolean;
      hasDataActiveAttr: boolean;
      hasConditionalClassName: boolean;
      hasOnClick: boolean;
    }> = [];
    let hasMappedTrigger = false;

    const inspectChildJsxTrigger = (el: ts.JsxElement | ts.JsxSelfClosingElement, fromMap: boolean) => {
      const elOpen = ts.isJsxElement(el) ? el.openingElement : el;
      const elTag = elOpen.tagName.getText(sf);
      const elRole = getJsxAttributeString(elOpen.attributes, "role");
      const isTrigger =
        elTag === "button" || elRole === "tab" || elRole === "radio" || elRole === "menuitem";
      if (!isTrigger) return;
      const clsStr = getJsxAttributeString(elOpen.attributes, "className") ?? "";
      const hasAttr = (name: string) =>
        elOpen.attributes.properties.some(
          (p) => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === name
        );
      const clsAttrNode = elOpen.attributes.properties.find(
        (p): p is ts.JsxAttribute =>
          ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && (p.name.text === "className" || p.name.text === "class")
      );
      let hasConditionalClassName = false;
      if (clsAttrNode?.initializer && ts.isJsxExpression(clsAttrNode.initializer) && clsAttrNode.initializer.expression) {
        const expr = clsAttrNode.initializer.expression;
        const branches = collectClassTokenBranchesWithEnv(expr);
        hasConditionalClassName =
          branches.length > 1 ||
          ts.isConditionalExpression(expr) ||
          ts.isTemplateExpression(expr) ||
          ts.isCallExpression(expr) ||
          ts.isBinaryExpression(expr);
      }
      directTriggers.push({
        startOffset: elOpen.getStart(sf),
        tag: elTag,
        role: elRole,
        classes: clsStr.split(/\s+/).filter(Boolean),
        hasAriaSelected: hasAttr("aria-selected"),
        hasAriaPressed: hasAttr("aria-pressed"),
        hasAriaChecked: hasAttr("aria-checked"),
        hasDataActiveAttr: hasAttr("data-state") || hasAttr("data-active") || hasAttr("data-selected"),
        hasConditionalClassName,
        hasOnClick: hasAttr("onClick"),
      });
      if (fromMap) hasMappedTrigger = true;
    };

    const scanContainerChildren = (children: ts.NodeArray<ts.JsxChild>) => {
      for (const ch of children) {
        if (ts.isJsxElement(ch) || ts.isJsxSelfClosingElement(ch)) {
          inspectChildJsxTrigger(ch, false);
        } else if (ts.isJsxFragment(ch)) {
          scanContainerChildren(ch.children);
        } else if (ts.isJsxExpression(ch) && ch.expression) {
          const findMappedRoot = (n: ts.Node) => {
            if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
              inspectChildJsxTrigger(n, true);
              return;
            }
            if (ts.isJsxFragment(n)) {
              scanContainerChildren(n.children);
              return;
            }
            ts.forEachChild(n, findMappedRoot);
          };
          findMappedRoot(ch.expression);
        }
      }
    };
    scanContainerChildren(jsxNode.children);

    const hasEnoughTriggers = directTriggers.length >= 2 || (hasMappedTrigger && directTriggers.length === 1);
    const hasExplicitAriaToggle =
      containerRole === "tablist" ||
      containerRole === "radiogroup" ||
      directTriggers.some(
        (t) =>
          t.role === "tab" ||
          t.role === "radio" ||
          t.hasAriaSelected ||
          t.hasAriaPressed ||
          t.hasAriaChecked ||
          t.hasDataActiveAttr
      );
    const hasConditionalGroupToggle =
      directTriggers.length <= 6 &&
      directTriggers.every((t) => t.hasOnClick) &&
      ((hasMappedTrigger && directTriggers.some((t) => t.hasConditionalClassName)) ||
        directTriggers.every((t) => t.hasConditionalClassName));

    if (hasEnoughTriggers && (hasExplicitAriaToggle || hasConditionalGroupToggle)) {
      const itemClasses = [...new Set(directTriggers.flatMap((t) => t.classes))];
      const hasTabSemantics =
        containerRole === "tablist" ||
        directTriggers.some((t) => t.role === "tab" || t.hasAriaSelected) ||
        containerClasses.some((c) => /^border-b(?:-\d+)?$/.test(c) || c.endsWith("__tabs")) ||
        itemClasses.some((c) => c.includes("border-b") || /tab/i.test(c));
      const hasEnclosedTrack =
        containerRole === "group" ||
        (containerClasses.some((c) => c.startsWith("rounded")) &&
          containerClasses.some((c) => c === "border" || c.startsWith("bg-")));
      const shapeKind: "Tabs" | "SegmentedControl" =
        containerRole === "radiogroup" ||
        directTriggers.some((t) => t.role === "radio" || t.hasAriaPressed || t.hasAriaChecked) ||
        (!hasTabSemantics && hasEnclosedTrack)
          ? "SegmentedControl"
          : hasTabSemantics
            ? "Tabs"
            : "SegmentedControl";

      bucket.uiShapeCandidates.push({
        shapeKind,
        filePath,
        lineNumber,
        snippet,
        absorbedButtonStarts: directTriggers.map((t) => t.startOffset),
        variantCount: hasMappedTrigger ? undefined : directTriggers.length,
        containerClasses,
        itemClasses,
        inlineStyle: extractInlineStyleRecord(opening.attributes),
      });
      return;
    }

    // 2. Compact inline non-interactive pill/chip BadgePill candidate (Tailwind pill OR CSS class verified by styleVector)
    if ((containerTag === "span" || containerTag === "code" || containerTag === "div") && !containerRole) {
      const childJsxCount = jsxNode.children.filter(
        (c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)
      ).length;
      const hasRoundedPill = containerClasses.some((c) => c === "rounded-full" || c === "rounded-md" || c === "rounded");
      const hasBgOrBorder = containerClasses.some((c) => c.startsWith("bg-") || c === "border" || c.startsWith("border-"));
      const hasCompactType = containerClasses.some((c) => /^text-(?:2xs|xs|hud-2xs|hud-xs|\[\d+px\])$/.test(c));
      const hasInlineFlex = containerClasses.some((c) => c === "inline-flex" || c === "inline-block");
      const hasKnownCssBadgeClass = containerClasses.some(isKnownCssClass);
      if (
        childJsxCount <= 2 &&
        (((containerClasses.includes("rounded-full") || (hasInlineFlex && hasRoundedPill && hasCompactType)) && hasBgOrBorder) ||
          hasKnownCssBadgeClass)
      ) {
        bucket.uiShapeCandidates.push({
          shapeKind: "BadgePill",
          filePath,
          lineNumber,
          snippet,
          absorbedButtonStarts: [],
          containerClasses,
          itemClasses: [],
          inlineStyle: extractInlineStyleRecord(opening.attributes),
        });
      }
    }
  };

  const emitSlotRecording = (
    bucket: ScannedComponentBucket,
    slotName: string,
    propName: string,
    kind: "lit" | "tsConst" | "css",
    rawVal: string,
    lineNumber: number,
    snippet: string
  ) => {
    if (kind === "lit") {
      const isTrivialOpaqueAlpha = propName.endsWith("alpha") && rawVal.trim() === "1";
      if (!isTrivialOpaqueAlpha) {
        bucket.canvasLiteralCount++;
        bucket.canvasLiterals.push({
          slot: slotName,
          prop: propName,
          value: rawVal,
          filePath,
          lineNumber,
          snippet,
        });
      }
    } else if (kind === "tsConst") {
      bucket.canvasTsConstCount++;
    } else {
      bucket.canvasCssCount++;
    }
  };

  const visit = (node: ts.Node, currentBucket: ScannedComponentBucket) => {
    let activeBucket = currentBucket;
    let pushedFnScope = false;

    if (ts.isFunctionDeclaration(node) && node.name) {
      activeBucket = ensureOwnerBucket(
        node.name.text,
        getLine(node.getStart(sf)),
        getLine(node.getEnd()),
        hasExportModifier(node)
      );
      if (activeBucket.propContract.length === 0) {
        activeBucket.propContract = extractPropContractFromFunc(node);
      }
      pushedFnScope = true;
    } else if (ts.isClassDeclaration(node) && node.name) {
      activeBucket = ensureOwnerBucket(
        node.name.text,
        getLine(node.getStart(sf)),
        getLine(node.getEnd()),
        hasExportModifier(node)
      );
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer) ||
        ts.isCallExpression(node.initializer))
    ) {
      const isFuncLike =
        ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer) ||
        (ts.isCallExpression(node.initializer) &&
          /^(memo|forwardRef|React\.memo|React\.forwardRef)$/.test(
            node.initializer.expression.getText(sf)
          ));
      if (isFuncLike) {
        const varStmt = node.parent?.parent;
        const exported = varStmt ? hasExportModifier(varStmt) : false;
        activeBucket = ensureOwnerBucket(
          node.name.text,
          getLine(node.getStart(sf)),
          getLine(node.getEnd()),
          exported
        );
        const annotationProps =
          node.type && ts.isTypeReferenceNode(node.type) && node.type.typeArguments?.length
            ? node.type.typeArguments[0]
            : undefined;
        if (
          activeBucket.propContract.length === 0 &&
          (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
        ) {
          activeBucket.propContract = extractPropContractFromFunc(node.initializer, annotationProps);
        } else if (
          activeBucket.propContract.length === 0 &&
          ts.isCallExpression(node.initializer) &&
          node.initializer.arguments.length > 0 &&
          (ts.isArrowFunction(node.initializer.arguments[0]) ||
            ts.isFunctionExpression(node.initializer.arguments[0]))
        ) {
          const genericProps =
            node.initializer.typeArguments && node.initializer.typeArguments.length >= 2
              ? node.initializer.typeArguments[1]
              : node.initializer.typeArguments?.[0];
          activeBucket.propContract = extractPropContractFromFunc(
            node.initializer.arguments[0],
            annotationProps ?? genericProps
          );
        }
        pushedFnScope = true;
      }
    }

    if (pushedFnScope) {
      classEnvStack.push(new Map());
      slotBindingStack.push(new Map());
    }

    // Track intra-function & module variable bindings for className dataflow & canvas slot recorder locals
    let capturedSlotRecorderVarInit = false;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      maybeBindClassVariable(node.name.text, node.initializer);
      if (slotRecorderFactories.length > 0 && ts.isCallExpression(node.initializer)) {
        const calleeText = node.initializer.expression.getText(sf);
        if (/^(?:[a-zA-Z_$][a-zA-Z0-9_$]*\.)?(lit|css|tsConst)$/.test(calleeText)) {
          if (calleeText.includes(".")) {
            activeBucket.usesSlotRecorder = true;
            activeBucket.stylingConventions.add("pixi-canvas");
          }
          const method = calleeText.split(".").pop() as "lit" | "css" | "tsConst";
          const valArg =
            method === "lit" && node.initializer.arguments.length >= 2
              ? node.initializer.arguments[1]
              : node.initializer.arguments[0];
          const initLine = getLine(node.initializer.getStart(sf));
          recordSlotVarOrigin(node.name.text, {
            kind: method,
            rawVal: valArg?.getText(sf) ?? "?",
            lineNumber: initLine,
            snippet: getLineSnippet(rawLines, initLine),
            used: false,
          });
          capturedSlotRecorderVarInit = true;
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      maybeBindClassVariable(node.left.text, node.right);
      if (slotRecorderFactories.length > 0 && ts.isCallExpression(node.right)) {
        const calleeText = node.right.expression.getText(sf);
        if (/^(?:[a-zA-Z_$][a-zA-Z0-9_$]*\.)?(lit|css|tsConst)$/.test(calleeText)) {
          if (calleeText.includes(".")) {
            activeBucket.usesSlotRecorder = true;
            activeBucket.stylingConventions.add("pixi-canvas");
          }
          const method = calleeText.split(".").pop() as "lit" | "css" | "tsConst";
          const valArg =
            method === "lit" && node.right.arguments.length >= 2
              ? node.right.arguments[1]
              : node.right.arguments[0];
          const assignLine = getLine(node.right.getStart(sf));
          recordSlotVarOrigin(node.left.text, {
            kind: method,
            rawVal: valArg?.getText(sf) ?? "?",
            lineNumber: assignLine,
            snippet: getLineSnippet(rawLines, assignLine),
            used: false,
          });
          capturedSlotRecorderVarInit = true;
        }
      }
    }

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.endsWith(".css")) {
        cssImports.push(spec);
      }
    }

    if (ts.isPropertyAssignment(node)) {
      if (
        ts.isIdentifier(node.name) &&
        (node.name.text === "variable" || node.name.text === "cssVariable") &&
        ts.isStringLiteralLike(node.initializer) &&
        /^--[a-zA-Z0-9_-]+$/.test(node.initializer.text)
      ) {
        let fontFamily: string | undefined;
        if (ts.isObjectLiteralExpression(node.parent)) {
          for (const prop of node.parent.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              (prop.name.text === "name" || prop.name.text === "family") &&
              ts.isStringLiteralLike(prop.initializer)
            ) {
              fontFamily = `"${prop.initializer.text}"`;
              break;
            }
          }
          if (!fontFamily && node.parent.parent && ts.isCallExpression(node.parent.parent)) {
            const calleeName = node.parent.parent.expression.getText(sf).split(".").pop() ?? "";
            if (calleeName && !/^(?:localFont|defineConfig|font)$/.test(calleeName)) {
              fontFamily = `"${calleeName.replace(/_/g, " ")}"`;
            }
          }
        }
        definedFontVars.push({
          name: node.initializer.text,
          lineNumber: getLine(node.getStart(sf)),
          scope: "global",
          ...(fontFamily ? { fontFamily } : {}),
        });
      } else if (ts.isStringLiteralLike(node.name) && /^--[a-zA-Z0-9_-]+$/.test(node.name.text)) {
        definedFontVars.push({
          name: node.name.text,
          lineNumber: getLine(node.getStart(sf)),
          scope: "scoped",
        });
      }
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const text = node.text;
      const lineNumber = getLine(node.getStart(sf));
      const snippet = getLineSnippet(rawLines, lineNumber);
      for (const m of text.matchAll(VAR_REF_RE)) {
        const tokenName = m[1];
        if (!tokenName) continue;
        const ref: TokenReferenceOccurrence = {
          name: tokenName,
          filePath,
          lineNumber,
          snippet,
          kind: "ts-var",
          ...(m[2] ? { hasFallback: true } : {}),
        };
        tokenReferences.push(ref);
        activeBucket.tokensConsumed.add(tokenName);
        activeBucket.tsTokenRefs.push(ref);
      }

      const parent = node.parent;
      const isModuleSpecifier =
        parent !== undefined &&
        (ts.isImportDeclaration(parent) ||
          ts.isExportDeclaration(parent) ||
          ts.isLiteralTypeNode(parent) ||
          ts.isExternalModuleReference(parent));
      if (!isModuleSpecifier && text.includes("bg-") && text.includes("text-")) {
        recordTailwindClassBranches([text.split(/\s+/).filter(Boolean)], lineNumber);
      }
      const isCanvasLitArg =
        parent !== undefined &&
        ts.isCallExpression(parent) &&
        /(?:^|\.)lit$/.test(parent.expression.getText(sf));
      if (
        !isModuleSpecifier &&
        !isCanvasLitArg &&
        !consumedStringNodes.has(node) &&
        looksLikeColorLiteral(text)
      ) {
        let context: string | undefined;
        let surface: LiteralValueOccurrence["surface"] = "string-literal";
        const attr =
          parent && ts.isJsxAttribute(parent)
            ? parent
            : parent && ts.isJsxExpression(parent) && parent.parent && ts.isJsxAttribute(parent.parent)
              ? parent.parent
              : undefined;
        if (attr && ts.isIdentifier(attr.name)) {
          context = attr.name.text;
          surface = "jsx-prop";
        } else if (parent && ts.isPropertyAssignment(parent)) {
          context = parent.name.getText(sf);
        }
        if (!context || !/^(?:href|id|key|name|htmlFor|to|src|alt)$/.test(context)) {
          activeBucket.literalValues.push({
            kind: "color",
            value: text.trim(),
            surface,
            ...(context ? { context } : {}),
            filePath,
            lineNumber,
            snippet,
          });
        }
      }
    }

    if (hasCssInJs && ts.isTaggedTemplateExpression(node)) {
      activeBucket.stylingConventions.add("css-in-js");
      const tpl = node.template;
      const tplText = ts.isNoSubstitutionTemplateLiteral(tpl)
        ? tpl.text
        : tpl.head.text + tpl.templateSpans.map((sp) => sp.literal.text).join(" ");
      const tplLine = getLine(node.getStart(sf));
      const tplSnippet = getLineSnippet(rawLines, tplLine);
      for (const c of extractColorLiterals(tplText)) {
        activeBucket.literalValues.push({
          kind: "color",
          value: c,
          surface: "string-literal",
          context: "css-in-js",
          filePath,
          lineNumber: tplLine,
          snippet: tplSnippet,
        });
      }
    }

    // JSX Attribute scanning (with intra-function variable expansion for className={ident})
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      const attrName = node.name.text;
      const lineNumber = getLine(node.getStart(sf));
      const snippet = getLineSnippet(rawLines, lineNumber);

      if ((attrName === "className" || attrName === "class") && node.initializer) {
        if (ts.isStringLiteral(node.initializer)) {
          consumedStringNodes.add(node.initializer);
          inspectClassTokens(node.initializer.text, lineNumber, snippet, activeBucket);
        } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          const expr = node.initializer.expression;
          if (ts.isStringLiteralLike(expr)) {
            consumedStringNodes.add(expr);
            inspectClassTokens(expr.text, lineNumber, snippet, activeBucket);
          } else if (ts.isTemplateExpression(expr)) {
            inspectClassTokens(expr.head.text, lineNumber, snippet, activeBucket);
            const headTrimmed = expr.head.text;
            if (/[a-zA-Z0-9_-]-$/.test(headTrimmed)) {
              const lastSpace = headTrimmed.lastIndexOf(" ");
              const prefix = headTrimmed.slice(lastSpace + 1);
              if (prefix) activeBucket.dynamicClassPrefixes.add(`${prefix}*`);
            }
            for (const span of expr.templateSpans) {
              inspectClassTokens(
                span.literal.text,
                getLine(span.getStart(sf)),
                getLineSnippet(rawLines, getLine(span.getStart(sf))),
                activeBucket
              );
              if (/[a-zA-Z0-9_-]-$/.test(span.literal.text)) {
                const lastSpace = span.literal.text.lastIndexOf(" ");
                const prefix = span.literal.text.slice(lastSpace + 1);
                if (prefix) activeBucket.dynamicClassPrefixes.add(`${prefix}*`);
              }
            }
          }

          const seenBoundIdents = new Set<string>();
          const walkClassExpr = (sub: ts.Node) => {
            if (ts.isStringLiteral(sub) || ts.isNoSubstitutionTemplateLiteral(sub)) {
              if (!consumedStringNodes.has(sub)) {
                consumedStringNodes.add(sub);
                const subLine = getLine(sub.getStart(sf));
                inspectClassTokens(
                  sub.text,
                  subLine,
                  getLineSnippet(rawLines, subLine),
                  activeBucket
                );
              }
            } else if (ts.isIdentifier(sub)) {
              // Expand intra-function/module className variable bindings at usage site
              const parent = sub.parent;
              const isMethodOrPropName =
                parent &&
                ((ts.isPropertyAccessExpression(parent) && parent.name === sub) ||
                  (ts.isPropertyAssignment(parent) && parent.name === sub));
              if (!isMethodOrPropName && !seenBoundIdents.has(sub.text)) {
                const bound = lookupClassBinding(sub.text);
                if (bound) {
                  seenBoundIdents.add(sub.text);
                  for (const dp of bound.dynamicPrefixes) {
                    activeBucket.dynamicClassPrefixes.add(dp);
                  }
                  for (const branch of bound.branches) {
                    if (branch.length > 0) {
                      inspectClassTokens(branch.join(" "), lineNumber, snippet, activeBucket);
                    }
                  }
                }
              }
            } else if (
              ts.isPropertyAccessExpression(sub) &&
              ts.isIdentifier(sub.expression) &&
              cssModuleBindings.has(sub.expression.text)
            ) {
              activeBucket.stylingConventions.add("css-modules");
              activeBucket.cssClassesUsed.add(sub.name.text);
            } else if (
              ts.isElementAccessExpression(sub) &&
              ts.isIdentifier(sub.expression) &&
              cssModuleBindings.has(sub.expression.text) &&
              ts.isStringLiteralLike(sub.argumentExpression)
            ) {
              activeBucket.stylingConventions.add("css-modules");
              activeBucket.cssClassesUsed.add(sub.argumentExpression.text);
            }
            ts.forEachChild(sub, walkClassExpr);
          };
          if (ts.isTemplateExpression(expr)) {
            for (const span of expr.templateSpans) walkClassExpr(span.expression);
          } else if (!ts.isStringLiteralLike(expr)) {
            walkClassExpr(expr);
          }
        }
      } else if (
        attrName === "style" &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        ts.isObjectLiteralExpression(node.initializer.expression)
      ) {
        activeBucket.stylingConventions.add("inline-style");
        for (const prop of node.initializer.expression.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = prop.name.getText(sf);
          if (!NON_TRIVIAL_INLINE_STYLE_PROPS.has(propName)) continue;
          const init = prop.initializer;
          if (ts.isStringLiteralLike(init)) {
            consumedStringNodes.add(init);
            const val = init.text.trim();
            if (
              !val.includes("var(") &&
              !/^(0|0px|none|auto|inherit|transparent|100%|50%)$/i.test(val)
            ) {
              const propLine = getLine(prop.getStart(sf));
              activeBucket.inlineStyleLiterals.push({
                property: propName,
                value: val,
                filePath,
                lineNumber: propLine,
                snippet: getLineSnippet(rawLines, propLine),
              });
            }
          } else if (ts.isNumericLiteral(init)) {
            const numVal = Number(init.text);
            if (numVal !== 0) {
              const propLine = getLine(prop.getStart(sf));
              activeBucket.inlineStyleLiterals.push({
                property: propName,
                value: `${init.text}px`,
                filePath,
                lineNumber: propLine,
                snippet: getLineSnippet(rawLines, propLine),
              });
            }
          }
        }
      } else if (hasCssInJs && attrName === "sx") {
        activeBucket.stylingConventions.add("css-in-js");
      }
    }

    if (ts.isJsxElement(node)) {
      const sk = computeJsxSkeletonNode(node);
      if (
        sk &&
        sk.elementCount >= 3 &&
        sk.elementCount <= 35 &&
        sk.depth >= 2 &&
        ((/^[a-z]/.test(sk.rootTag) &&
          sk.rawDomCount >= 2 &&
          (sk.hasSemanticClassOrRole || sk.rawDomCount >= 4)) ||
          sk.customCount >= 3)
      ) {
        const lineNumber = getLine(node.openingElement.getStart(sf));
        const skeletonHash = createHash("sha256")
          .update(sk.canonicalSig)
          .digest("hex")
          .slice(0, 12);
        activeBucket.jsxSkeletons.push({
          skeletonHash,
          skeletonShape: sk.shapeStr,
          canonicalSignature: sk.canonicalSig,
          rootTag: sk.rootTag,
          elementCount: sk.elementCount,
          customCount: sk.customCount,
          depth: sk.depth,
          filePath,
          lineNumber,
          snippet: getLineSnippet(rawLines, lineNumber),
        });
      }
      inspectUiShapeCandidate(node, activeBucket);

      // Evaluate openingElement against enclosing ancestors before pushing this container's own context
      visit(node.openingElement, activeBucket);

      const openEl = node.openingElement;
      const openTag = openEl.tagName.getText(sf);
      const openIsCustom = /^[A-Z]/.test(openTag) || openTag.includes(".");
      const openRole = getJsxAttributeString(openEl.attributes, "role");
      const openLine = getLine(openEl.getStart(sf));

      let pushedElInteractive = false;
      if (
        !openIsCustom &&
        (INTERACTIVE_DOM_TAGS.has(openTag) ||
          (openRole !== undefined && INTERACTIVE_ARIA_ROLES.has(openRole)))
      ) {
        const outerLabel = openRole ? `${openTag}[role="${openRole}"]` : openTag;
        interactiveAncestorStack.push({ label: outerLabel, lineNumber: openLine });
        pushedElInteractive = true;
      }

      let pushedElBg = false;
      const openClassBranches: string[][] = [];
      for (const attr of openEl.attributes.properties) {
        if (
          ts.isJsxAttribute(attr) &&
          ts.isIdentifier(attr.name) &&
          (attr.name.text === "className" || attr.name.text === "class") &&
          attr.initializer
        ) {
          if (ts.isStringLiteral(attr.initializer)) {
            openClassBranches.push(attr.initializer.text.split(/\s+/).filter(Boolean));
          } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            openClassBranches.push(
              ...collectClassTokenBranchesWithEnv(attr.initializer.expression)
            );
          }
        }
      }
      const branchForBg =
        openClassBranches.find((b) => b.some((t) => /(?:^|:)bg-/.test(t))) ??
        openClassBranches[0] ??
        [];
      if (branchForBg.length > 0) {
        const ownColorSlugs = extractColorUtilitySlugsFromTokens(
          branchForBg,
          knownThemeColorSlugs,
          nonColorThemeTextSlugs
        );
        const prevBg =
          bgAncestorStack.length > 0 ? bgAncestorStack[bgAncestorStack.length - 1] : undefined;
        const bgEntries = new Map<string, string[]>();
        if (prevBg) {
          for (const [v, bgs] of prevBg.entries()) bgEntries.set(v, [...bgs]);
        }
        let addedOwnBg = false;
        for (const [v, { bg }] of ownColorSlugs.entries()) {
          if (bg.length > 0) {
            bgEntries.set(v, [...bg]);
            addedOwnBg = true;
          }
        }
        if (addedOwnBg) {
          bgAncestorStack.push(bgEntries);
          pushedElBg = true;
        }
      }

      try {
        for (const ch of node.children) visit(ch, activeBucket);
        visit(node.closingElement, activeBucket);
      } finally {
        if (pushedElInteractive) interactiveAncestorStack.pop();
        if (pushedElBg) bgAncestorStack.pop();
      }
      return;
    }

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = node.tagName.getText(sf);
      const lineNumber = getLine(node.getStart(sf));
      const snippet = getLineSnippet(rawLines, lineNumber);
      const isCustom = /^[A-Z]/.test(tagName) || tagName.includes(".");
      const roleAttr = getJsxAttributeString(node.attributes, "role");
      const classAttr = getJsxAttributeString(node.attributes, "className") ??
        getJsxAttributeString(node.attributes, "class") ?? "";
      const inlineStyle = extractInlineStyleRecord(node.attributes);

      // Nearest ancestor background lookup for cross-element contrast pairing
      const inheritedBgByVariant =
        bgAncestorStack.length > 0 ? bgAncestorStack[bgAncestorStack.length - 1] : undefined;

      const elementClassBranches: string[][] = [];
      for (const attr of node.attributes.properties) {
        if (
          ts.isJsxAttribute(attr) &&
          ts.isIdentifier(attr.name) &&
          (attr.name.text === "className" || attr.name.text === "class") &&
          attr.initializer
        ) {
          if (ts.isStringLiteral(attr.initializer)) {
            elementClassBranches.push(attr.initializer.text.split(/\s+/).filter(Boolean));
          } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            elementClassBranches.push(
              ...collectClassTokenBranchesWithEnv(attr.initializer.expression)
            );
          }
        }
      }
      if (elementClassBranches.length > 0) {
        recordTailwindClassBranches(elementClassBranches, lineNumber, inheritedBgByVariant);
      }

      const isInteractiveElement =
        !isCustom &&
        (INTERACTIVE_DOM_TAGS.has(tagName) ||
          (roleAttr !== undefined && INTERACTIVE_ARIA_ROLES.has(roleAttr)));
      if (isInteractiveElement && interactiveAncestorStack.length > 0) {
        const outer = interactiveAncestorStack[interactiveAncestorStack.length - 1]!;
        const innerLabel = roleAttr ? `${tagName}[role="${roleAttr}"]` : tagName;
        activeBucket.nestedInteractive.push({
          componentName: activeBucket.name,
          outerTag: outer.label,
          innerTag: innerLabel,
          filePath,
          lineNumber,
          snippet,
        });
      }

      const isFirstElement = !activeBucket.rootElement && activeBucket.name !== "__module__";
      if (!isCustom || isFirstElement) {
        const classList = classAttr.split(/\s+/).filter(Boolean);
        if (isFirstElement || classList.length > 0 || Object.keys(inlineStyle).length > 0) {
          activeBucket.elementStyleSnapshots.push({
            tag: tagName,
            ...(roleAttr ? { role: roleAttr } : {}),
            isRootElement: isFirstElement,
            classes: classList,
            inlineStyle,
            lineNumber,
            snippet,
          });
        }
      }

      if (isFirstElement) {
        const rootStyleProps: Record<string, string> = {};
        for (const [k, v] of Object.entries(inlineStyle)) {
          if (/^(?:margin|marginTop|marginRight|marginBottom|marginLeft|width|minWidth)$/.test(k)) {
            rootStyleProps[k] = v;
          }
        }
        activeBucket.rootElement = {
          tag: tagName,
          classes: classAttr,
          styleProps: rootStyleProps,
          lineNumber,
          snippet,
        };
      }

      if (isCustom) {
        activeBucket.jsxCustomComponentCount++;
        activeBucket.renderedComponents.add(tagName);

        const passedProps: string[] = [];
        const inlineStyleProps: string[] = [];
        const arbitraryTailwindOverrides: string[] = [];
        const literalProps: JsxCallSiteRecord["literalProps"] = [];
        let classNameOverride: string | undefined;

        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name)) {
            const pName = prop.name.text;
            passedProps.push(pName);
            if (colorPropRe.test(pName) && prop.initializer) {
              const lit = ts.isStringLiteral(prop.initializer)
                ? prop.initializer
                : ts.isJsxExpression(prop.initializer) &&
                    prop.initializer.expression &&
                    ts.isStringLiteralLike(prop.initializer.expression)
                  ? prop.initializer.expression
                  : undefined;
              if (lit && looksLikeColorLiteral(lit.text)) {
                literalProps.push({ prop: pName, value: lit.text.trim(), kind: "color" });
                activeBucket.invariantViolations.push({
                  parentComponent: activeBucket.name,
                  childComponent: tagName,
                  prop: pName,
                  value: lit.text.trim(),
                  filePath,
                  lineNumber,
                  snippet,
                });
              }
            }
            if (
              pName === "style" &&
              prop.initializer &&
              ts.isJsxExpression(prop.initializer) &&
              prop.initializer.expression &&
              ts.isObjectLiteralExpression(prop.initializer.expression)
            ) {
              for (const sp of prop.initializer.expression.properties) {
                if (ts.isPropertyAssignment(sp)) {
                  const spName = sp.name.getText(sf);
                  if (NON_TRIVIAL_INLINE_STYLE_PROPS.has(spName)) {
                    inlineStyleProps.push(spName);
                  }
                }
              }
            } else if (pName === "className") {
              const clsStr = getJsxAttributeString(node.attributes, "className");
              if (clsStr) {
                classNameOverride = clsStr;
                for (const m of clsStr.matchAll(ARBITRARY_TW_RE)) {
                  if (m[1]) arbitraryTailwindOverrides.push(m[1]);
                }
              }
            }
          }
        }

        activeBucket.jsxCallSites.push({
          targetComponent: tagName,
          filePath,
          lineNumber,
          snippet,
          passedProps,
          hasInlineStyleOverride: inlineStyleProps.length > 0,
          inlineStyleProps,
          arbitraryTailwindOverrides,
          literalProps,
          ...(classNameOverride ? { classNameOverride } : {}),
        });
      } else if (!SVG_PRIMITIVE_TAGS.has(tagName) && !isInsideSvgSubtree(node, sf)) {
        activeBucket.jsxDomElementCount++;
        activeBucket.domTags.add(tagName);
        const getAttr = (n: string) => getJsxAttributeString(node.attributes, n);
        let bestAtomDef: AtomDefinition | undefined;
        let bestAtomScore = 0;
        let bestMatcherHasLiteralTag = false;
        for (const def of atomDefinitions) {
          for (const m of def.matchers) {
            if (!atomMatcherHits(m, tagName, roleAttr, classAttr, getAttr)) continue;
            const specificity = scoreAtomMatcher(m);
            if (specificity > bestAtomScore) {
              bestAtomScore = specificity;
              bestAtomDef = def;
              bestMatcherHasLiteralTag = m.tag !== undefined && m.tag === tagName;
            } else if (specificity === bestAtomScore && bestAtomDef === def && m.tag === tagName) {
              bestMatcherHasLiteralTag = true;
            }
          }
        }
        if (bestAtomDef) {
          const literalTagMatched =
            bestMatcherHasLiteralTag ||
            bestAtomDef.matchers.some(
              (m) => m.tag === tagName && atomMatcherHits(m, tagName, roleAttr, classAttr, getAttr)
            );
          const firstClass = classAttr.split(/\s+/).find(Boolean);
          activeBucket.rawDomPrimitives.push({
            tagOrRole: `<${tagName}${roleAttr ? ` role="${roleAttr}"` : ""}${firstClass ? ` className="${firstClass}"` : ""}>`,
            tagName,
            matchedByRoleOnly: !literalTagMatched,
            atomicTarget: bestAtomDef.name,
            filePath,
            lineNumber,
            snippet,
          });
          activeBucket.rawDomOffsets.push(node.getStart(sf));
        }
      }
    }

    if (hasPixiImport && ts.isNewExpression(node)) {
      const ctorText = node.expression.getText(sf);
      if (/^(?:PIXI\.)?(Application|Container|Graphics|Sprite|Text|BitmapText|Rectangle)$/.test(ctorText)) {
        activeBucket.stylingConventions.add("pixi-canvas");
      }
    }

    if (ts.isCallExpression(node)) {
      const calleeText = node.expression.getText(sf);
      const lineNumber = getLine(node.getStart(sf));
      const snippet = getLineSnippet(rawLines, lineNumber);

      const calleeLast = calleeText.split(".").pop() ?? calleeText;
      if (hasCssInJs && /^(?:styled|css|keyframes|createGlobalStyle)$/.test(calleeLast)) {
        activeBucket.stylingConventions.add("css-in-js");
      }
      if (CLASS_HELPER_CALLEES.has(calleeLast)) {
        const walkHelperArg = (sub: ts.Node) => {
          if (ts.isPropertyAssignment(sub) && sub.name.getText(sf) === "defaultVariants") return;
          if (ts.isStringLiteral(sub) || ts.isNoSubstitutionTemplateLiteral(sub)) {
            const subLine = getLine(sub.getStart(sf));
            recordTailwindClassBranches([sub.text.split(/\s+/).filter(Boolean)], subLine);
            if (!consumedStringNodes.has(sub)) {
              consumedStringNodes.add(sub);
              inspectClassTokens(
                sub.text,
                subLine,
                getLineSnippet(rawLines, subLine),
                activeBucket
              );
            }
          } else if (
            ts.isPropertyAccessExpression(sub) &&
            ts.isIdentifier(sub.expression) &&
            cssModuleBindings.has(sub.expression.text)
          ) {
            activeBucket.stylingConventions.add("css-modules");
            activeBucket.cssClassesUsed.add(sub.name.text);
          }
          ts.forEachChild(sub, walkHelperArg);
        };
        for (const arg of node.arguments) walkHelperArg(arg);

        if (calleeLast === "cva" || calleeLast === "tv") {
          for (const arg of node.arguments) {
            if (!ts.isObjectLiteralExpression(arg)) continue;
            for (const prop of arg.properties) {
              if (
                !ts.isPropertyAssignment(prop) ||
                prop.name.getText(sf) !== "variants" ||
                !ts.isObjectLiteralExpression(prop.initializer)
              ) {
                continue;
              }
              for (const axis of prop.initializer.properties) {
                if (!ts.isPropertyAssignment(axis) || !ts.isObjectLiteralExpression(axis.initializer)) {
                  continue;
                }
                const axisName = axis.name.getText(sf).replace(/^["']|["']$/g, "");
                const values = axis.initializer.properties
                  .filter(ts.isPropertyAssignment)
                  .map((v) => v.name.getText(sf).replace(/^["']|["']$/g, ""));
                const existing = new Set(variantAxes[axisName] ?? []);
                for (const v of values) existing.add(v);
                variantAxes[axisName] = [...existing].sort();
              }
            }
          }
        }
      }

      if (
        hasPixiImport &&
        (/^draw[A-Z][a-zA-Z0-9]*$/.test(calleeText) ||
          /\.(circle|rect|roundRect|fill|stroke|moveTo|lineTo|addChild|canvas)$/.test(calleeText))
      ) {
        activeBucket.stylingConventions.add("pixi-canvas");
      }

      if (STATE_HOOK_NAMES.has(calleeText)) {
        activeBucket.stateHookCount++;
      }

      if (slotRecorderFactories.includes(calleeText)) {
        activeBucket.usesSlotRecorder = true;
        activeBucket.stylingConventions.add("pixi-canvas");
      } else if (
        (canvasTokenReaderHelpers.includes(calleeText) || calleeText.endsWith(".getPropertyValue")) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text.trim().startsWith("--")
      ) {
        const tokenName = node.arguments[0].text.trim();
        tokenReferences.push({
          name: tokenName,
          filePath,
          lineNumber,
          snippet,
          kind: "canvas-bridge",
        });
        activeBucket.tokensConsumed.add(tokenName);
      } else if (
        slotRecorderFactories.length > 0 &&
        calleeText === "t" &&
        node.arguments.length >= 3
      ) {
        activeBucket.usesSlotRecorder = true;
        activeBucket.stylingConventions.add("pixi-canvas");
        const slotArg = node.arguments[0]!;
        const propArg = node.arguments[1]!;
        const valArg = node.arguments[2]!;
        const slotName = ts.isStringLiteralLike(slotArg) ? slotArg.text : slotArg.getText(sf);
        const propName = ts.isStringLiteralLike(propArg) ? propArg.text : propArg.getText(sf);

        if (ts.isCallExpression(valArg)) {
          const valCallee = valArg.expression.getText(sf);
          if (valCallee === "lit" || valCallee.endsWith(".lit")) {
            const rawVal = valArg.arguments[0]?.getText(sf) ?? "?";
            emitSlotRecording(
              activeBucket,
              slotName,
              propName,
              "lit",
              rawVal,
              getLine(valArg.getStart(sf)),
              getLineSnippet(rawLines, getLine(valArg.getStart(sf)))
            );
          } else if (valCallee === "tsConst" || valCallee.endsWith(".tsConst")) {
            emitSlotRecording(activeBucket, slotName, propName, "tsConst", "", lineNumber, snippet);
          } else if (
            valCallee === "css" ||
            valCallee.endsWith(".css") ||
            canvasCssValueHelpers.includes(valCallee) ||
            canvasTokenReaderHelpers.includes(valCallee)
          ) {
            emitSlotRecording(activeBucket, slotName, propName, "css", "", lineNumber, snippet);
          }
        } else if (ts.isIdentifier(valArg)) {
          // Local variable bound to `lit(...)` / `css(...)` / `tsConst(...)`
          const origins = lookupSlotBinding(valArg.text);
          if (origins) {
            for (const o of origins) {
              o.used = true;
              emitSlotRecording(
                activeBucket,
                slotName,
                propName,
                o.kind,
                o.rawVal,
                o.lineNumber,
                o.snippet
              );
            }
          }
        }
      } else if (
        !capturedSlotRecorderVarInit &&
        !(
          ts.isVariableDeclaration(node.parent) &&
          ts.isIdentifier(node.parent.name)
        ) &&
        !(
          ts.isBinaryExpression(node.parent) &&
          node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(node.parent.left)
        ) &&
        slotRecorderFactories.length > 0 &&
        /^(?:[a-zA-Z_$][a-zA-Z0-9_$]*\.)?(css|tsConst|lit)$/.test(calleeText) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression.getText(sf) === "t")
      ) {
        const method = calleeText.split(".").pop() as "css" | "tsConst" | "lit";
        const hasDotReceiver = calleeText.includes(".");
        if (hasDotReceiver || activeBucket.usesSlotRecorder) {
          activeBucket.usesSlotRecorder = true;
          activeBucket.stylingConventions.add("pixi-canvas");
          if (method === "css") {
            activeBucket.canvasCssCount++;
          } else if (method === "tsConst") {
            activeBucket.canvasTsConstCount++;
          } else {
            const slotOrValArg = node.arguments[0];
            const valArg = node.arguments.length >= 2 ? node.arguments[1] : node.arguments[0];
            const rawVal = valArg?.getText(sf) ?? "?";
            const slotName =
              node.arguments.length >= 2 && slotOrValArg && ts.isStringLiteralLike(slotOrValArg)
                ? slotOrValArg.text
                : "canvas";
            emitSlotRecording(activeBucket, slotName, "value", "lit", rawVal, lineNumber, snippet);
          }
        }
      }
    }

    try {
      ts.forEachChild(node, (child) => visit(child, activeBucket));
    } finally {
      if (pushedFnScope) {
        classEnvStack.pop();
        const poppedSlots = slotBindingStack.pop();
        if (poppedSlots && activeBucket.usesSlotRecorder) {
          for (const origins of poppedSlots.values()) {
            for (const o of origins) {
              if (!o.used) {
                emitSlotRecording(
                  activeBucket,
                  "canvas",
                  "value",
                  o.kind,
                  o.rawVal,
                  o.lineNumber,
                  o.snippet
                );
              }
            }
          }
        }
      }
    }
  };

  visit(sf, moduleBucket);

  return {
    filePath,
    definedFontVars,
    tokenReferences,
    cssImports,
    tailwindClassPairs,
    importedModules,
    importedBindings,
    reExports,
    variantAxes,
    functionsAndClasses,
  };
}
