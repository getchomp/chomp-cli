/**
 * packages/mcp/src/designSystem/styleVectors.ts
 *
 * Resolves normalized 16-dimension `StylePropertyVector` shapes from CSS declarations,
 * Tailwind v4 utility classes, and JSX inline styles so similar components, UI shapes,
 * and composite typography can be compared structurally across styling conventions.
 */

import type { ElementStyleSnapshot } from "./astScanner.js";
import { substituteVars } from "./contrast.js";
import type { ParsedCssRule } from "./cssParser.js";
import type { CssTokenDeclaration, StylePropertyVector, StyleVectorDelta } from "./types.js";
import { parseCssLengthToPx } from "./valueClusters.js";

export interface TokenLookupMaps {
  root: Map<string, CssTokenDeclaration>;
  dark: Map<string, CssTokenDeclaration>;
  light: Map<string, CssTokenDeclaration>;
  bridge: Map<string, CssTokenDeclaration>;
}

export function buildTokenLookupMaps(decls: CssTokenDeclaration[]): TokenLookupMaps {
  const root = new Map<string, CssTokenDeclaration>();
  const dark = new Map<string, CssTokenDeclaration>();
  const light = new Map<string, CssTokenDeclaration>();
  const bridge = new Map<string, CssTokenDeclaration>();
  for (const d of decls) {
    if (d.scope === "scoped") continue;
    if (d.themeContext === "root") root.set(d.name, d);
    else if (d.themeContext === "dark") dark.set(d.name, d);
    else if (d.themeContext === "light") light.set(d.name, d);
    else if (d.themeContext === "theme-bridge") bridge.set(d.name, d);
  }
  return { root, dark, light, bridge };
}

export function resolveCssValue(raw: string, maps: TokenLookupMaps): string {
  const trimmed = raw.trim().replace(/\s*!important$/i, "").trim();
  if (!trimmed.includes("var(")) {
    return evaluateSimpleCalcs(trimmed);
  }
  const primaryMap = maps.dark.size > 0 ? maps.dark : maps.root;
  const sub = substituteVars(trimmed, primaryMap, maps.root, maps.bridge);
  if (sub === null) return trimmed;
  return evaluateSimpleCalcs(sub);
}

/** Evaluates simple 2-term `calc(A + B)` or `calc(A - B)` expressions when both terms convert to px. */
function evaluateSimpleCalcs(expr: string): string {
  return expr
    .trim()
    .replace(/calc\(\s*([^\s()+-]+)\s*([+-])\s*([^\s()]+)\s*\)/gi, (full, lhs: string, op: string, rhs: string) => {
      const a = parseCssLengthToPx(lhs);
      const b = parseCssLengthToPx(rhs);
      if (!a || !b) return full;
      const res = op === "+" ? a.px + b.px : a.px - b.px;
      return `${Math.round(res * 100) / 100}px`;
    });
}

function normalizeLengthString(raw: string): string {
  const trimmed = raw.trim();
  const parsed = parseCssLengthToPx(trimmed);
  if (!parsed) return trimmed;
  const px = Math.round(parsed.px * 100) / 100;
  return `${px}px`;
}

export function normalizePaddingValues(
  raw: string,
  maps: TokenLookupMaps
): { paddingX?: string; paddingY?: string } {
  const resolved = resolveCssValue(raw, maps);
  const parts = resolved.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    const v = normalizeLengthString(parts[0]!);
    return { paddingX: v, paddingY: v };
  }
  if (parts.length === 2) {
    return {
      paddingY: normalizeLengthString(parts[0]!),
      paddingX: normalizeLengthString(parts[1]!),
    };
  }
  if (parts.length === 3) {
    return {
      paddingY: `${normalizeLengthString(parts[0]!)}/${normalizeLengthString(parts[2]!)}`,
      paddingX: normalizeLengthString(parts[1]!),
    };
  }
  if (parts.length >= 4) {
    const top = normalizeLengthString(parts[0]!);
    const right = normalizeLengthString(parts[1]!);
    const bottom = normalizeLengthString(parts[2]!);
    const left = normalizeLengthString(parts[3]!);
    return {
      paddingY: top === bottom ? top : `${top}/${bottom}`,
      paddingX: right === left ? right : `${left}/${right}`,
    };
  }
  return {};
}

export function extractStyleVectorFromCssRule(
  rule: ParsedCssRule,
  maps: TokenLookupMaps
): Partial<StylePropertyVector> {
  const vec: Partial<StylePropertyVector> = {};
  let padTop: string | undefined;
  let padBottom: string | undefined;
  let padLeft: string | undefined;
  let padRight: string | undefined;

  for (const decl of rule.declarations) {
    const val = resolveCssValue(decl.value, maps);
    switch (decl.prop) {
      case "height":
        vec.height = normalizeLengthString(val);
        break;
      case "min-height":
        vec.minHeight = normalizeLengthString(val);
        break;
      case "gap":
        vec.gap = normalizeLengthString(val);
        break;
      case "padding": {
        const { paddingX, paddingY } = normalizePaddingValues(decl.value, maps);
        if (paddingX) vec.paddingX = paddingX;
        if (paddingY) vec.paddingY = paddingY;
        break;
      }
      case "padding-inline":
        vec.paddingX = normalizeLengthString(val);
        break;
      case "padding-block":
        vec.paddingY = normalizeLengthString(val);
        break;
      case "padding-left":
        padLeft = normalizeLengthString(val);
        break;
      case "padding-right":
        padRight = normalizeLengthString(val);
        break;
      case "padding-top":
        padTop = normalizeLengthString(val);
        break;
      case "padding-bottom":
        padBottom = normalizeLengthString(val);
        break;
      case "font-family":
        vec.fontFamily = val.replace(/\s+/g, " ");
        break;
      case "font-size":
        vec.fontSize = normalizeLengthString(val);
        break;
      case "font-weight":
        vec.fontWeight = normalizeFontWeight(val);
        break;
      case "line-height":
        vec.lineHeight = val.endsWith("px") || val.endsWith("rem") ? normalizeLengthString(val) : val;
        break;
      case "letter-spacing":
        vec.letterSpacing = normalizeLengthString(val);
        break;
      case "text-transform":
        vec.textTransform = val.toLowerCase();
        break;
      case "border-radius":
        vec.borderRadius = normalizeLengthString(val);
        break;
      case "border-width":
        vec.borderWidth = normalizeLengthString(val);
        break;
      case "border-color":
        vec.borderColor = decl.value.trim();
        break;
      case "border": {
        if (val === "none" || val === "0") {
          vec.borderWidth = "0px";
        } else {
          const m = /^(0|\d*\.?\d+(?:px|rem))\s+\S+(?:\s+(.+))?$/.exec(val);
          if (m) {
            vec.borderWidth = normalizeLengthString(m[1]!);
            if (m[2]) vec.borderColor = m[2].trim();
          }
        }
        break;
      }
      case "background":
      case "background-color":
        if (!val.includes("gradient(")) {
          vec.background = decl.value.trim();
        }
        break;
      case "color":
        vec.textColor = decl.value.trim();
        break;
    }
  }

  if (padLeft || padRight) {
    vec.paddingX = padLeft && padRight && padLeft !== padRight ? `${padLeft}/${padRight}` : (padLeft ?? padRight);
  }
  if (padTop || padBottom) {
    vec.paddingY = padTop && padBottom && padTop !== padBottom ? `${padTop}/${padBottom}` : (padTop ?? padBottom);
  }

  return vec;
}

const TW_FONT_SIZES: Record<string, string> = {
  "2xs": "10px",
  xs: "12px",
  sm: "14px",
  base: "16px",
  lg: "18px",
  xl: "20px",
  "2xl": "24px",
  "3xl": "30px",
};

const TW_FONT_WEIGHTS: Record<string, string> = {
  thin: "100",
  extralight: "200",
  light: "300",
  normal: "400",
  medium: "500",
  semibold: "600",
  bold: "700",
  extrabold: "800",
  black: "900",
};

const TW_RADIUS: Record<string, string> = {
  "rounded-none": "0px",
  "rounded-xs": "2px",
  "rounded-sm": "2px",
  rounded: "4px",
  "rounded-md": "6px",
  "rounded-lg": "8px",
  "rounded-xl": "12px",
  "rounded-full": "9999px",
};

const TW_TRACKING: Record<string, string> = {
  tighter: "-0.05em",
  tight: "-0.025em",
  normal: "0em",
  wide: "0.025em",
  wider: "0.05em",
  widest: "0.1em",
};

const TW_LEADING: Record<string, string> = {
  none: "1",
  tight: "1.25",
  snug: "1.375",
  normal: "1.5",
  relaxed: "1.625",
  loose: "2",
};

export function normalizeFontWeight(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return TW_FONT_WEIGHTS[lower] ?? lower;
}

function twStepToPx(step: string): string | null {
  const n = Number(step);
  if (!Number.isFinite(n)) return null;
  return `${Math.round(n * 4 * 100) / 100}px`;
}

export function extractStyleVectorFromClassesAndInline(
  classes: readonly string[],
  inlineStyle: Record<string, string>,
  maps: TokenLookupMaps
): Partial<StylePropertyVector> {
  const vec: Partial<StylePropertyVector> = {};

  for (const rawCls of classes) {
    // Only base (non-hover/state) utilities define resting geometry & typography
    if (rawCls.includes(":") && !rawCls.startsWith("[")) continue;
    const cls = rawCls;

    const bracketMatch = /^([a-z-]+)-\[([^\]]+)\]$/.exec(cls);
    if (bracketMatch) {
      const prefix = bracketMatch[1]!;
      const payload = resolveCssValue(bracketMatch[2]!.replace(/_/g, " "), maps);
      if (prefix === "h") vec.height = normalizeLengthString(payload);
      else if (prefix === "min-h") vec.minHeight = normalizeLengthString(payload);
      else if (prefix === "px") vec.paddingX = normalizeLengthString(payload);
      else if (prefix === "py") vec.paddingY = normalizeLengthString(payload);
      else if (prefix === "p") {
        vec.paddingX = normalizeLengthString(payload);
        vec.paddingY = normalizeLengthString(payload);
      } else if (prefix === "gap") vec.gap = normalizeLengthString(payload);
      else if (prefix === "text") {
        if (/px|rem|em|clamp/.test(payload)) vec.fontSize = normalizeLengthString(payload);
        else vec.textColor = payload;
      } else if (prefix === "leading") vec.lineHeight = payload;
      else if (prefix === "tracking") vec.letterSpacing = payload;
      else if (prefix === "rounded") vec.borderRadius = normalizeLengthString(payload);
      else if (prefix === "bg") vec.background = payload;
      else if (prefix === "font") vec.fontWeight = normalizeFontWeight(payload);
      continue;
    }

    if (cls.startsWith("h-")) {
      const px = twStepToPx(cls.slice(2));
      if (px) vec.height = px;
    } else if (cls.startsWith("min-h-")) {
      const px = twStepToPx(cls.slice(6));
      if (px) vec.minHeight = px;
    } else if (cls.startsWith("px-")) {
      const px = twStepToPx(cls.slice(3));
      if (px) vec.paddingX = px;
    } else if (cls.startsWith("py-")) {
      const px = twStepToPx(cls.slice(3));
      if (px) vec.paddingY = px;
    } else if (cls.startsWith("p-")) {
      const px = twStepToPx(cls.slice(2));
      if (px) {
        vec.paddingX = px;
        vec.paddingY = px;
      }
    } else if (cls.startsWith("gap-")) {
      const px = twStepToPx(cls.slice(4));
      if (px) vec.gap = px;
    } else if (cls.startsWith("font-")) {
      const slug = cls.slice(5);
      if (TW_FONT_WEIGHTS[slug]) {
        vec.fontWeight = TW_FONT_WEIGHTS[slug];
      } else if (maps.bridge.has(`--font-${slug}`)) {
        vec.fontFamily = resolveCssValue(maps.bridge.get(`--font-${slug}`)!.value, maps);
      } else {
        vec.fontFamily = slug;
      }
    } else if (cls.startsWith("text-")) {
      const slug = cls.slice(5);
      const bridgeText = maps.bridge.get(`--text-${slug}`);
      if (bridgeText) {
        vec.fontSize = normalizeLengthString(resolveCssValue(bridgeText.value, maps));
      } else if (TW_FONT_SIZES[slug]) {
        vec.fontSize = TW_FONT_SIZES[slug];
      } else if (!/^(?:left|center|right|justify|start|end|wrap|nowrap|ellipsis|clip)$/.test(slug)) {
        vec.textColor = `var(--color-${slug})`;
      }
    } else if (cls.startsWith("leading-")) {
      const slug = cls.slice(8);
      if (TW_LEADING[slug]) vec.lineHeight = TW_LEADING[slug];
      else if (maps.bridge.has(`--leading-${slug}`)) {
        vec.lineHeight = resolveCssValue(maps.bridge.get(`--leading-${slug}`)!.value, maps);
      } else if (/^\d+(?:\.\d+)?$/.test(slug)) {
        vec.lineHeight = twStepToPx(slug) ?? slug;
      }
    } else if (cls.startsWith("tracking-")) {
      const slug = cls.slice(9);
      vec.letterSpacing = TW_TRACKING[slug] ?? (maps.bridge.has(`--tracking-${slug}`)
        ? resolveCssValue(maps.bridge.get(`--tracking-${slug}`)!.value, maps)
        : slug);
    } else if (cls === "uppercase" || cls === "lowercase" || cls === "capitalize" || cls === "normal-case") {
      vec.textTransform = cls === "normal-case" ? "none" : cls;
    } else if (TW_RADIUS[cls]) {
      vec.borderRadius = TW_RADIUS[cls];
    } else if (cls === "border") {
      vec.borderWidth = "1px";
    } else if (cls === "border-0") {
      vec.borderWidth = "0px";
    } else if (cls === "border-2") {
      vec.borderWidth = "2px";
    } else if (cls.startsWith("border-") && !/^(?:t|r|b|l|x|y|s|e|collapse|separate|solid|dashed|dotted|double|none)/.test(cls.slice(7))) {
      vec.borderColor = `var(--color-${cls.slice(7)})`;
    } else if (cls.startsWith("bg-") && !/^(?:clip-|origin-|gradient-|linear-|radial-|none|auto|cover|contain|center|transparent)/.test(cls.slice(3))) {
      vec.background = `var(--color-${cls.slice(3)})`;
    }
  }

  // Inline styles override class defaults
  if (inlineStyle.height) vec.height = normalizeLengthString(inlineStyle.height);
  if (inlineStyle.minHeight) vec.minHeight = normalizeLengthString(inlineStyle.minHeight);
  if (inlineStyle.gap) vec.gap = normalizeLengthString(inlineStyle.gap);
  if (inlineStyle.fontFamily) vec.fontFamily = inlineStyle.fontFamily;
  if (inlineStyle.fontSize) vec.fontSize = normalizeLengthString(inlineStyle.fontSize);
  if (inlineStyle.fontWeight) vec.fontWeight = normalizeFontWeight(inlineStyle.fontWeight);
  if (inlineStyle.lineHeight) vec.lineHeight = inlineStyle.lineHeight;
  if (inlineStyle.letterSpacing) vec.letterSpacing = inlineStyle.letterSpacing;
  if (inlineStyle.textTransform) vec.textTransform = inlineStyle.textTransform;
  if (inlineStyle.borderRadius) vec.borderRadius = normalizeLengthString(inlineStyle.borderRadius);
  if (inlineStyle.backgroundColor ?? inlineStyle.background) {
    vec.background = inlineStyle.backgroundColor ?? inlineStyle.background;
  }
  if (inlineStyle.color) vec.textColor = inlineStyle.color;

  return vec;
}

export function resolveComponentStyleVector(
  snapshots: readonly ElementStyleSnapshot[],
  cssRulesByClass: ReadonlyMap<string, ParsedCssRule[]>,
  maps: TokenLookupMaps
): StylePropertyVector | undefined {
  if (snapshots.length === 0) return undefined;
  // Prefer primary control element (button/input/select/root) snapshot
  const preferred =
    snapshots.find((s) => s.tag === "button" || s.tag === "input" || s.tag === "select" || s.role === "button") ??
    snapshots[0]!;

  const merged: StylePropertyVector = {};
  for (const cls of preferred.classes) {
    for (const rule of cssRulesByClass.get(cls) ?? []) {
      Object.assign(merged, extractStyleVectorFromCssRule(rule, maps));
    }
  }
  Object.assign(
    merged,
    extractStyleVectorFromClassesAndInline(preferred.classes, preferred.inlineStyle, maps)
  );

  return Object.keys(merged).length >= 2 ? merged : undefined;
}

const STYLE_VECTOR_KEYS: Array<keyof StylePropertyVector> = [
  "height",
  "minHeight",
  "paddingX",
  "paddingY",
  "gap",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textTransform",
  "borderRadius",
  "borderWidth",
  "borderColor",
  "background",
  "textColor",
];

function normalizeDeltaVal(prop: keyof StylePropertyVector, v: string): string {
  const s = v.trim().toLowerCase();
  if (/^(?:height|minHeight|paddingX|paddingY|gap|fontSize|borderRadius|borderWidth)$/.test(prop)) {
    return normalizeLengthString(s);
  }
  return s.replace(/\s+/g, " ");
}

export function computeStyleVectorDeltas(
  left: StylePropertyVector | undefined,
  right: StylePropertyVector | undefined
): StyleVectorDelta[] {
  if (!left || !right) return [];
  const deltas: StyleVectorDelta[] = [];
  for (const prop of STYLE_VECTOR_KEYS) {
    const lv = left[prop];
    const rv = right[prop];
    if (lv === undefined && rv === undefined) continue;
    const normL = lv !== undefined ? normalizeDeltaVal(prop, lv) : "(unset)";
    const normR = rv !== undefined ? normalizeDeltaVal(prop, rv) : "(unset)";
    if (normL !== normR) {
      // Only report unset-vs-set for core geometry/border dimensions where divergence matters
      if ((lv === undefined || rv === undefined) && !/^(?:height|minHeight|paddingX|paddingY|borderRadius|borderWidth|fontSize|fontWeight)$/.test(prop)) {
        continue;
      }
      deltas.push({
        property: prop,
        leftValue: lv ?? "(unset)",
        rightValue: rv ?? "(unset)",
      });
    }
  }
  return deltas;
}
