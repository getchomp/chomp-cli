/**
 * packages/mcp/src/designSystem/typography.ts
 *
 * Composite Typography 6-tuple extraction (`fontFamily`, `fontSize`, `fontWeight`,
 * `lineHeight`, `letterSpacing`, `textTransform`), inferred role drift clustering
 * across CSS + Tailwind utilities, and contextual CSS override detection (descendant
 * heading overrides and cross-block BEM overrides).
 */

import type { TailwindTypographyUsageGroup } from "./astScanner.js";
import type { ParsedCssRule } from "./cssParser.js";
import {
  extractStyleVectorFromClassesAndInline,
  extractStyleVectorFromCssRule,
  type TokenLookupMaps,
} from "./styleVectors.js";
import type {
  CompositeTypeTuple,
  ContextualStyleOverrideFinding,
  InferredTypographyRole,
  TypographyRoleCluster,
} from "./types.js";
import { parseCssLengthToPx } from "./valueClusters.js";

const TYPOGRAPHY_PROPS = new Set([
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-transform",
]);

function inferTypographyRole(
  tuple: {
    fontFamily: string;
    fontSize: string;
    fontSizePx?: number;
    fontWeight: string;
    lineHeight: string;
    letterSpacing: string;
    textTransform: string;
  },
  headingTags?: readonly string[]
): InferredTypographyRole {
  const famLower = tuple.fontFamily.toLowerCase();
  const wt = Number(tuple.fontWeight);
  const px = tuple.fontSizePx;

  if (headingTags && headingTags.length > 0) return "heading";
  if (
    famLower !== "(unset)" &&
    /\b(?:mono|monospace|jetbrains|fira|consolas|menlo|sfmono)\b/.test(famLower)
  ) {
    return "code-mono";
  }
  if (tuple.textTransform === "uppercase") {
    return "label-eyebrow";
  }
  if (px !== undefined && (px >= 16 || (px >= 14.5 && Number.isFinite(wt) && wt >= 600))) {
    if (
      (!headingTags || headingTags.length === 0) &&
      tuple.fontFamily === "(inherit)" &&
      tuple.fontWeight === "(inherit)" &&
      tuple.lineHeight === "1"
    ) {
      return "other";
    }
    return "heading";
  }
  if (px !== undefined && px <= 11.5) {
    return "micro-badge";
  }
  if (px !== undefined && px > 11.5 && px < 16) {
    return "body";
  }
  return "other";
}

function buildCompositeSignature(t: {
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  letterSpacing: string;
  textTransform: string;
}): string {
  return [
    t.fontFamily,
    t.fontSize,
    t.fontWeight,
    t.lineHeight,
    t.letterSpacing,
    t.textTransform,
  ].join(" | ");
}

export interface TypographyExtractionResult {
  typographyTuples: CompositeTypeTuple[];
  typographyRoleClusters: TypographyRoleCluster[];
  contextualStyleOverrides: ContextualStyleOverrideFinding[];
}

export function analyzeTypographyAndContextualOverrides(params: {
  styleRules: readonly ParsedCssRule[];
  tailwindGroups: ReadonlyArray<{
    componentName: string;
    group: TailwindTypographyUsageGroup;
  }>;
  tokenMaps: TokenLookupMaps;
}): TypographyExtractionResult {
  const tupleMap = new Map<string, CompositeTypeTuple>();

  const recordTuple = (
    raw: {
      fontFamily?: string;
      fontSize?: string;
      fontWeight?: string;
      lineHeight?: string;
      letterSpacing?: string;
      textTransform?: string;
    },
    occ: CompositeTypeTuple["occurrences"][number],
    headingTags?: readonly string[]
  ) => {
    const fontFamily = raw.fontFamily?.trim() || "(inherit)";
    const fontSize = raw.fontSize?.trim() || "(inherit)";
    const fontWeight = raw.fontWeight?.trim() || "(inherit)";
    const lineHeight = raw.lineHeight?.trim() || "(inherit)";
    const letterSpacing = raw.letterSpacing?.trim() || "(inherit)";
    const textTransform = raw.textTransform?.trim() || "none";
    const parsedSize = fontSize !== "(inherit)" ? parseCssLengthToPx(fontSize) : null;
    const fontSizePx = parsedSize ? Math.round(parsedSize.px * 100) / 100 : undefined;

    const signature = buildCompositeSignature({
      fontFamily,
      fontSize,
      fontWeight,
      lineHeight,
      letterSpacing,
      textTransform,
    });

    let existing = tupleMap.get(signature);
    if (!existing) {
      const inferredRole = inferTypographyRole(
        {
          fontFamily,
          fontSize,
          fontSizePx,
          fontWeight,
          lineHeight,
          letterSpacing,
          textTransform,
        },
        headingTags
      );
      existing = {
        signature,
        fontFamily,
        fontSize,
        ...(fontSizePx !== undefined ? { fontSizePx } : {}),
        fontWeight,
        lineHeight,
        letterSpacing,
        textTransform,
        inferredRole,
        occurrenceCount: 0,
        occurrences: [],
      };
      tupleMap.set(signature, existing);
    }
    existing.occurrenceCount++;
    existing.occurrences.push(occ);
  };

  // 1. Extract composite tuples from CSS style rules declaring >= 2 typography properties
  for (const rule of params.styleRules) {
    let typoPropCount = 0;
    for (const d of rule.declarations) {
      if (TYPOGRAPHY_PROPS.has(d.prop)) typoPropCount++;
    }
    if (typoPropCount < 2) continue;
    const vec = extractStyleVectorFromCssRule(rule, params.tokenMaps);
    recordTuple(
      vec,
      {
        source: "css",
        symbol: rule.selector,
        filePath: rule.filePath,
        lineNumber: rule.lineNumber,
      },
      rule.headingTagsTargeted
    );
  }

  // 2. Extract composite tuples from TSX/Tailwind typography utility combinations
  for (const { componentName, group } of params.tailwindGroups) {
    const vec = extractStyleVectorFromClassesAndInline(group.classes, {}, params.tokenMaps);
    const definedAxes = [
      vec.fontFamily,
      vec.fontSize,
      vec.fontWeight,
      vec.lineHeight,
      vec.letterSpacing,
      vec.textTransform,
    ].filter(Boolean).length;
    if (definedAxes < 2) continue;
    recordTuple(vec, {
      source: "tailwind",
      symbol: `${componentName} (${group.classes.join(" ")})`,
      filePath: group.filePath,
      lineNumber: group.lineNumber,
      snippet: group.snippet,
    });
  }

  const typographyTuples = [...tupleMap.values()].sort(
    (a, b) => b.occurrenceCount - a.occurrenceCount || a.signature.localeCompare(b.signature)
  );

  // 3. Group into TypographyRoleClusters where >= 2 distinct tuples share an inferred role
  const byRole = new Map<InferredTypographyRole, CompositeTypeTuple[]>();
  for (const t of typographyTuples) {
    if (t.inferredRole === "other") continue;
    let arr = byRole.get(t.inferredRole);
    if (!arr) {
      arr = [];
      byRole.set(t.inferredRole, arr);
    }
    arr.push(t);
  }

  const typographyRoleClusters: TypographyRoleCluster[] = [];
  for (const [role, tuples] of byRole.entries()) {
    if (tuples.length < 2) continue;
    typographyRoleClusters.push({
      role,
      tupleCount: tuples.length,
      tuples,
      recommendation: `Consolidate ${tuples.length} distinct '${role}' composite typography combinations into a single semantic text role class or component.`,
    });
  }
  typographyRoleClusters.sort((a, b) => b.tupleCount - a.tupleCount);

  // 4. Contextual CSS Override Detection
  const contextualStyleOverrides: ContextualStyleOverrideFinding[] = [];
  const OVERRIDE_SENSITIVE_PROPS = new Set([
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "letter-spacing",
    "text-transform",
    "margin",
    "margin-top",
    "margin-bottom",
    "padding",
    "background",
    "background-color",
    "color",
  ]);
  const BLOCK_BEM_CLASS_RE = /\.([a-zA-Z_][a-zA-Z0-9_-]*)/g;
  const STATE_PREFIX_RE = /^(?:is|has)-/;

  for (const rule of params.styleRules) {
    if (!rule.isMultiSegment) continue;
    const overrideProps = rule.declarations
      .map((d) => d.prop)
      .filter((p) => OVERRIDE_SENSITIVE_PROPS.has(p));
    if (overrideProps.length === 0) continue;

    if (rule.headingTagsTargeted && rule.headingTagsTargeted.length > 0) {
      contextualStyleOverrides.push({
        kind: "descendant-heading-override",
        selector: rule.selector,
        filePath: rule.filePath,
        lineNumber: rule.lineNumber,
        properties: [...new Set(overrideProps)],
        detail: `Contextual descendant selector '${rule.selector}' overrides heading (${rule.headingTagsTargeted.join(", ")}) styling (${[...new Set(overrideProps)].join(", ")}) inside a container instead of using a canonical heading class/atom.`,
      });
      continue;
    }

    // Check cross-block BEM override (`.blockA .blockB` or `.blockA .blockB__elem` where blockA !== blockB)
    for (const part of rule.selectorParts ?? [rule.selector]) {
      const cleaned = part.replace(/\[[^\]]+\]/g, "").trim();
      const segments = cleaned.split(/\s*[>+~ ]\s*/).filter(Boolean);
      if (segments.length < 2) continue;
      const rootClasses = [...(segments[0]!.matchAll(BLOCK_BEM_CLASS_RE))]
        .map((m) => m[1]!)
        .filter((c) => !STATE_PREFIX_RE.test(c));
      const leafClasses = [...(segments[segments.length - 1]!.matchAll(BLOCK_BEM_CLASS_RE))].map(
        (m) => m[1]!
      );
      if (rootClasses.length === 0 || leafClasses.length === 0) continue;
      const rootBlock = rootClasses[0]!.split("__")[0]!.split("--")[0]!;
      const leafBlock = leafClasses[0]!.split("__")[0]!.split("--")[0]!;
      if (
        rootBlock &&
        leafBlock &&
        rootBlock !== leafBlock &&
        !rootBlock.startsWith(leafBlock) &&
        !leafBlock.startsWith(rootBlock)
      ) {
        contextualStyleOverrides.push({
          kind: "cross-block-bem-override",
          selector: rule.selector,
          filePath: rule.filePath,
          lineNumber: rule.lineNumber,
          properties: [...new Set(overrideProps)],
          detail: `Cross-block selector '${rule.selector}' overrides '.${leafBlock}' styles from inside '.${rootBlock}' (${[...new Set(overrideProps)].join(", ")}).`,
        });
        break;
      }
    }
  }

  return {
    typographyTuples,
    typographyRoleClusters,
    contextualStyleOverrides,
  };
}
