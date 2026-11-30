/**
 * packages/mcp/src/designSystem/cssParser.ts
 *
 * Line-preserving CSS/SCSS/Less stylesheet parser: extracts token declarations,
 * var() references (preserving global-theme vs style-rule distinction),
 * parsed style rules with selector structure metadata, and color/length literals.
 */

import { compileRegexes, DEFAULT_DESIGN_SYSTEM_CONFIG, type DesignSystemConfig } from "./config.js";
import {
  detectStylesheetSyntax,
  extractPreprocessorVarReferences,
  LESS_AT_RULE_KEYWORDS,
  stripStylesheetCommentsPreservingLines,
  type StylesheetSyntax,
} from "./preprocessors.js";
import { isScaleStepTokenName } from "./tokens.js";
import type {
  CssTokenDeclaration,
  ThemeContext,
  TokenReferenceOccurrence,
  TokenTier,
} from "./types.js";
import {
  extractColorLiterals,
  extractLengthLiterals,
  isLengthSensitiveProperty,
  type LiteralValueOccurrence,
} from "./valueClusters.js";

export function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function offsetToLineNumber(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

export function getLineSnippet(lines: string[], lineNumber: number): string {
  const raw = lines[lineNumber - 1] ?? "";
  return raw.trim().slice(0, 200);
}

export function stripCssCommentsPreservingLines(cssText: string): string {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

export function classifyTokenTier(
  tokenName: string,
  inThemeBridge = false,
  tiers?: DesignSystemConfig["tokens"]["tiers"]
): TokenTier {
  if (inThemeBridge) {
    return "semantic";
  }
  if (tiers) {
    if (compileRegexes(tiers.component).some((re) => re.test(tokenName))) return "component";
    if (compileRegexes(tiers.semantic).some((re) => re.test(tokenName))) return "semantic";
    if (compileRegexes(tiers.primitive).some((re) => re.test(tokenName))) return "primitive";
  }
  const lower = tokenName.toLowerCase();
  if (
    /^(?:--|\$|@)primitive-/.test(lower) ||
    /^(?:--|\$|@)(?:space|spacing|size|radius|font-size|font-family|leading|tracking|shadow|z|opacity)-/.test(
      lower
    ) ||
    isScaleStepTokenName(lower)
  ) {
    return "primitive";
  }
  return "semantic";
}

export const VAR_REF_RE = /var\(\s*(--[a-zA-Z0-9_-]+)(\s*,)?/g;

/** Token names referenced with a fallback (`var(--x, #fff)`): an intentional customization hook, not a leak. */
export function extractVarFallbackNames(value: string): Set<string> {
  const names = new Set<string>();
  for (const m of value.matchAll(VAR_REF_RE)) {
    if (m[1] && m[2]) names.add(m[1]);
  }
  return names;
}

export function extractVarReferences(value: string): string[] {
  const refs: string[] = [];
  for (const m of value.matchAll(VAR_REF_RE)) {
    if (m[1] && !refs.includes(m[1])) {
      refs.push(m[1]);
    }
  }
  return refs;
}

export interface ParsedCssRule {
  selector: string;
  filePath: string;
  lineNumber: number;
  declarations: Array<{
    prop: string;
    value: string;
    lineNumber: number;
  }>;
  classesInSelector: string[];
  tokensConsumed: string[];
  /** Individual comma-separated selector parts (trimmed). */
  selectorParts?: string[];
  /** True when any selector part has multiple combinator-separated segments (e.g. `.drawer h1`). */
  isMultiSegment?: boolean;
  /** Heading tag names targeted as trailing segments (e.g. `h1` in `.drawer h1`). */
  headingTagsTargeted?: string[];
}

export interface ParsedCssStylesheet {
  filePath: string;
  tokenDeclarations: CssTokenDeclaration[];
  varReferences: TokenReferenceOccurrence[];
  /** Token names referenced from actual style rules (consumer roots for live BFS). */
  styleRuleTokenRefs: string[];
  styleRules: ParsedCssRule[];
  /** All CSS class selectors declared in non-global rules (including inside theme overrides). */
  definedClasses: string[];
  /** Hardcoded color/length literals found in non-token declarations. */
  literals: LiteralValueOccurrence[];
}

export interface ParseCssOptions {
  /** Compiled dark/light theme selector patterns (default: `DEFAULT_DESIGN_SYSTEM_CONFIG.themes`). */
  themes?: { dark: RegExp[]; light: RegExp[] };
  tiers?: DesignSystemConfig["tokens"]["tiers"];
  /** Stylesheet syntax mode (`css`, `scss`, or `less`; auto-detected from `filePath` by default). */
  syntax?: StylesheetSyntax;
  /** True when parsing `<style scoped>` or Svelte/Astro component-scoped `<style>` blocks. */
  defaultScoped?: boolean;
}

const CLASS_IN_SELECTOR_RE = /\.([a-zA-Z_][a-zA-Z0-9_-]*)/g;
const HEADING_SEGMENT_RE = /(?:^|[\s>+~])(h[1-6])(?:$|[.:#\s\[,+~>])/i;

const CSS_CONTAINER_AT_RULES = [
  "@media",
  "@supports",
  "@layer",
  "@container",
  "@scope",
  "@starting-style",
  "@document",
  "@mixin",
  "@include",
  "@if",
  "@else",
  "@each",
  "@for",
  "@while",
  "@at-root",
];
const NON_LITERAL_PROPS = new Set(["content", "font-family", "src", "quotes", "counter-reset"]);

function resolveNestedSelector(header: string, parent: string | undefined): string {
  if (!parent) return header;
  return header
    .split(",")
    .map((part) => {
      const p = part.trim();
      return p.includes("&") ? p.replace(/&/g, parent) : `${parent} ${p}`;
    })
    .join(", ");
}

function isGlobalSelector(header: string, themeRes: RegExp[]): boolean {
  for (const part of header.split(",")) {
    let rest = part;
    for (const re of themeRes) {
      rest = rest.replace(new RegExp(re.source, "gi"), " ");
    }
    rest = rest
      .replace(/:root|\bhtml\b|\bbody\b|\*|&/gi, " ")
      .replace(/:(?:where|is)\(\s*\)/g, " ")
      .replace(/[>+~\s]+/g, "");
    if (rest !== "" && !/^(?:\[[^\]]+\])+$/.test(rest)) return false;
  }
  return true;
}

function inspectSelectorStructure(selector: string): {
  selectorParts: string[];
  isMultiSegment: boolean;
  headingTagsTargeted: string[];
} {
  const selectorParts = selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let isMultiSegment = false;
  const headingSet = new Set<string>();
  for (const part of selectorParts) {
    // Strip :where(...) / :is(...) / attribute brackets before checking descendant combinators
    const simplified = part.replace(/\[[^\]]+\]/g, "").trim();
    if (/[\s>+~]+/.test(simplified)) {
      isMultiSegment = true;
      const hm = simplified.match(HEADING_SEGMENT_RE);
      if (hm?.[1]) {
        headingSet.add(hm[1].toLowerCase());
      }
    }
  }
  return {
    selectorParts,
    isMultiSegment,
    headingTagsTargeted: [...headingSet],
  };
}

export function parseCssStylesheet(
  filePath: string,
  rawText: string,
  options: ParseCssOptions = {}
): ParsedCssStylesheet {
  const darkRes =
    options.themes?.dark ?? compileRegexes(DEFAULT_DESIGN_SYSTEM_CONFIG.themes.dark);
  const lightRes =
    options.themes?.light ?? compileRegexes(DEFAULT_DESIGN_SYSTEM_CONFIG.themes.light);
  const themeRes = [...darkRes, ...lightRes];

  const syntax = options.syntax ?? detectStylesheetSyntax(filePath);
  const cleaned = stripStylesheetCommentsPreservingLines(rawText, syntax !== "css");
  const lineStarts = buildLineStarts(rawText);
  const rawLines = rawText.split(/\r?\n/);

  const tokenDeclarations: CssTokenDeclaration[] = [];
  const varReferences: TokenReferenceOccurrence[] = [];
  const styleRuleTokenRefSet = new Set<string>();
  const styleRules: ParsedCssRule[] = [];
  const definedClassSet = new Set<string>();
  const literals: LiteralValueOccurrence[] = [];

  const cleanPreprocFlags = (val: string) =>
    val.replace(/\s*!(?:default|global|important)\s*$/i, "").trim();

  const isPreprocTokenProp = (prop: string): boolean => {
    if (syntax === "scss" && /^\$[a-zA-Z_][a-zA-Z0-9_-]*$/.test(prop)) return true;
    if (
      syntax === "less" &&
      /^@[a-zA-Z_][a-zA-Z0-9_-]*$/.test(prop) &&
      !LESS_AT_RULE_KEYWORDS.has(prop.slice(1).toLowerCase())
    ) {
      return true;
    }
    return false;
  };

  const parseBlocks = (
    textSlice: string,
    baseOffset: number,
    enclosingAtRule?: string,
    parentSelector?: string
  ) => {
    let i = 0;
    const len = textSlice.length;

    while (i < len) {
      while (i < len && /\s/.test(textSlice[i]!)) i++;
      if (i >= len) break;

      const openBrace = textSlice.indexOf("{", i);
      const semicolon = textSlice.indexOf(";", i);

      if (semicolon !== -1 && (openBrace === -1 || semicolon < openBrace)) {
        if (syntax !== "css") {
          const stmtSlice = textSlice.slice(i, semicolon).trim();
          const colonIdx = stmtSlice.indexOf(":");
          if (colonIdx > 0) {
            const prop = stmtSlice.slice(0, colonIdx).trim();
            if (isPreprocTokenProp(prop)) {
              const value = cleanPreprocFlags(
                stmtSlice.slice(colonIdx + 1).replace(/\s+/g, " ").trim()
              );
              const stmtLine = offsetToLineNumber(lineStarts, baseOffset + i);
              const refs = [
                ...extractVarReferences(value),
                ...extractPreprocessorVarReferences(value, syntax),
              ];
              const fallbackNames = extractVarFallbackNames(value);
              for (const refName of refs) {
                varReferences.push({
                  name: refName,
                  filePath,
                  lineNumber: stmtLine,
                  snippet: getLineSnippet(rawLines, stmtLine),
                  kind: "css-var",
                  ...(fallbackNames.has(refName) ? { hasFallback: true } : {}),
                });
              }
              const isScopedTop = Boolean(options.defaultScoped && !parentSelector);
              tokenDeclarations.push({
                name: prop,
                value,
                tier: isScopedTop
                  ? "component"
                  : classifyTokenTier(prop, false, options.tiers),
                themeContext: "root",
                selector: parentSelector ?? ":root",
                filePath,
                lineNumber: stmtLine,
                referencedVars: refs,
                scope: isScopedTop ? "scoped" : "global",
              });
            }
          }
        }
        i = semicolon + 1;
        continue;
      }
      if (openBrace === -1) break;

      const rawHeader = textSlice.slice(i, openBrace).trim();
      const headerOffset = baseOffset + i;
      const headerLine = offsetToLineNumber(lineStarts, headerOffset);

      let depth = 1;
      let j = openBrace + 1;
      while (j < len && depth > 0) {
        if (textSlice[j] === "{") depth++;
        else if (textSlice[j] === "}") depth--;
        j++;
      }
      const bodyStartOffset = baseOffset + openBrace + 1;
      const bodySlice = textSlice.slice(openBrace + 1, Math.max(openBrace + 1, j - 1));

      if (CSS_CONTAINER_AT_RULES.some((at) => rawHeader.startsWith(at))) {
        parseBlocks(bodySlice, bodyStartOffset, rawHeader, parentSelector);
        i = j;
        continue;
      }

      if (
        rawHeader.startsWith("@keyframes") ||
        rawHeader.startsWith("@font-face") ||
        rawHeader.startsWith("@function")
      ) {
        i = j;
        continue;
      }

      if (rawHeader.startsWith("@property")) {
        const propName = rawHeader.slice("@property".length).trim();
        if (propName.startsWith("--")) {
          const initial = bodySlice.match(/initial-value\s*:\s*([^;]+)/);
          tokenDeclarations.push({
            name: propName,
            value: initial ? initial[1]!.replace(/\s+/g, " ").trim() : "",
            tier: classifyTokenTier(propName, false, options.tiers),
            themeContext: "root",
            selector: rawHeader,
            filePath,
            lineNumber: headerLine,
            referencedVars: [],
            scope: "global",
          });
        }
        i = j;
        continue;
      }

      const header = resolveNestedSelector(rawHeader, parentSelector);
      const isThemeBridge = header.startsWith("@theme");
      const hasRoot = /:root\b|(?:^|[\s,])html\b|:global\s*\(\s*:root\s*\)/i.test(header);
      const isGlobal =
        isThemeBridge ||
        hasRoot ||
        (!options.defaultScoped && isGlobalSelector(header, themeRes));

      const themeContexts: ThemeContext[] = [];
      let hasDark = false;
      let hasLight = false;
      if (isThemeBridge) {
        themeContexts.push("theme-bridge");
      } else {
        for (const part of header.split(",")) {
          const partScope = `${enclosingAtRule ?? ""} ${part}`;
          const partDark = darkRes.some((re) => re.test(partScope));
          const partLight = lightRes.some((re) => re.test(partScope));
          hasDark ||= partDark;
          hasLight ||= partLight;
          if (partDark && !themeContexts.includes("dark")) themeContexts.push("dark");
          if (partLight && !themeContexts.includes("light")) themeContexts.push("light");
          if (
            !partDark &&
            !partLight &&
            /:root\b|(?:^|[\s,])html\b/i.test(part) &&
            !themeContexts.includes("root")
          ) {
            themeContexts.push("root");
          }
        }
      }

      const declarations: Array<{
        prop: string;
        value: string;
        lineNumber: number;
      }> = [];
      const ruleTokensConsumed: string[] = [];
      const nestedBlocks: Array<{ start: number; end: number }> = [];

      let declStart = 0;
      let parenDepth = 0;
      for (let k = 0; k <= bodySlice.length; k++) {
        const ch = k < bodySlice.length ? bodySlice[k]! : ";";
        if (ch === "(") parenDepth++;
        else if (ch === ")" && parenDepth > 0) parenDepth--;
        else if (ch === "{" && parenDepth === 0) {
          let nestDepth = 1;
          let m = k + 1;
          while (m < bodySlice.length && nestDepth > 0) {
            if (bodySlice[m] === "{") nestDepth++;
            else if (bodySlice[m] === "}") nestDepth--;
            m++;
          }
          nestedBlocks.push({ start: declStart, end: m });
          k = m - 1;
          declStart = m;
          continue;
        } else if (ch === ";" && parenDepth === 0) {
          const rawDecl = bodySlice.slice(declStart, k);
          const colonIdx = rawDecl.indexOf(":");
          if (colonIdx > 0) {
            const prop = rawDecl.slice(0, colonIdx).trim();
            const value = rawDecl
              .slice(colonIdx + 1)
              .replace(/\s+/g, " ")
              .trim();
            const propOffset = bodyStartOffset + declStart + rawDecl.search(/\S/);
            const declLine = offsetToLineNumber(lineStarts, propOffset);
            const refs = [
              ...extractVarReferences(value),
              ...extractPreprocessorVarReferences(value, syntax),
            ];
            const fallbackNames = extractVarFallbackNames(value);

            for (const refName of refs) {
              varReferences.push({
                name: refName,
                filePath,
                lineNumber: declLine,
                snippet: getLineSnippet(rawLines, declLine),
                kind: "css-var",
                ...(fallbackNames.has(refName) ? { hasFallback: true } : {}),
              });
              if (!ruleTokensConsumed.includes(refName)) {
                ruleTokensConsumed.push(refName);
              }
            }

            if (prop.startsWith("--") || isPreprocTokenProp(prop)) {
              const cleanedTokenValue = cleanPreprocFlags(value);
              const contextsToEmit: ThemeContext[] =
                themeContexts.length > 0 ? themeContexts : ["root"];
              for (const ctx of contextsToEmit) {
                tokenDeclarations.push({
                  name: prop,
                  value: cleanedTokenValue,
                  tier: isGlobal
                    ? classifyTokenTier(prop, ctx === "theme-bridge", options.tiers)
                    : "component",
                  themeContext: ctx,
                  selector: enclosingAtRule ? `${enclosingAtRule} ${header}` : header,
                  filePath,
                  lineNumber: declLine,
                  referencedVars: refs,
                  scope: isGlobal ? "global" : "scoped",
                });
              }
              if (!isGlobal) {
                for (const refName of refs) styleRuleTokenRefSet.add(refName);
              }
            } else {
              for (const refName of refs) styleRuleTokenRefSet.add(refName);
              const propLower = prop.toLowerCase();
              declarations.push({
                prop: propLower,
                value,
                lineNumber: declLine,
              });
              if (!NON_LITERAL_PROPS.has(propLower)) {
                const snippet = getLineSnippet(rawLines, declLine);
                for (const c of extractColorLiterals(value)) {
                  literals.push({
                    kind: "color",
                    value: c,
                    surface: "css-rule",
                    context: propLower,
                    filePath,
                    lineNumber: declLine,
                    snippet,
                  });
                }
                if (isLengthSensitiveProperty(propLower)) {
                  for (const l of extractLengthLiterals(value)) {
                    literals.push({
                      kind: "length",
                      value: l,
                      surface: "css-rule",
                      context: propLower,
                      filePath,
                      lineNumber: declLine,
                      snippet,
                    });
                  }
                }
              }
            }
          }
          declStart = k + 1;
        }
      }

      if (!isThemeBridge && !isGlobal) {
        for (const m of header.matchAll(CLASS_IN_SELECTOR_RE)) {
          if (m[1]) definedClassSet.add(m[1]);
        }
      }

      if (!isThemeBridge && !hasRoot && !hasDark && !hasLight) {
        const classesInSelector: string[] = [];
        for (const m of header.matchAll(CLASS_IN_SELECTOR_RE)) {
          if (m[1] && !classesInSelector.includes(m[1])) {
            classesInSelector.push(m[1]);
          }
        }
        const normalizedSelector = header.replace(/\s+/g, " ");
        const { selectorParts, isMultiSegment, headingTagsTargeted } =
          inspectSelectorStructure(normalizedSelector);
        styleRules.push({
          selector: normalizedSelector,
          filePath,
          lineNumber: headerLine,
          declarations,
          classesInSelector,
          tokensConsumed: ruleTokensConsumed,
          selectorParts,
          isMultiSegment,
          headingTagsTargeted,
        });
      }

      for (const nb of nestedBlocks) {
        parseBlocks(
          bodySlice.slice(nb.start, nb.end),
          bodyStartOffset + nb.start,
          enclosingAtRule,
          header
        );
      }

      i = j;
    }
  };

  parseBlocks(cleaned, 0);

  return {
    filePath,
    tokenDeclarations,
    varReferences,
    styleRuleTokenRefs: [...styleRuleTokenRefSet],
    styleRules,
    definedClasses: [...definedClassSet],
    literals,
  };
}
