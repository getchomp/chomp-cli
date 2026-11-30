/**
 * packages/mcp/src/designSystem/contrast.ts
 *
 * WCAG 2.1 Color & Theme Contrast Engine (`dark` vs `light`, or single-theme `root`),
 * discovering foreground/background pairs from config, CSS rules, naming conventions,
 * and JSX Tailwind classes (with `@theme --text-*` font-size guard).
 */

import {
  compositeOver,
  computeRelativeLuminance,
  computeWcagContrastRatio,
  parseCssColorString,
  rgbaToHex,
  type RgbaColor,
} from "./color.js";
import type { ParsedCssRule } from "./cssParser.js";
import type { ContrastAuditItem, ContrastUnresolvedItem, CssTokenDeclaration } from "./types.js";

export {
  computeRelativeLuminance,
  computeWcagContrastRatio,
  parseCssColorString,
  type RgbaColor,
};

export const CANVAS_TOKEN_PROBES = [
  "--background",
  "--color-background",
  "--bg",
  "--surface-canvas",
  "--surface",
  "--color-bg",
];

export const VAR_EXPR_RE =
  /var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g;

/** Resolves `var(--x)` chains textually; returns `null` when a token has no value and no fallback. */
export function substituteVars(
  value: string,
  themeMap: Map<string, CssTokenDeclaration>,
  rootMap: Map<string, CssTokenDeclaration>,
  bridgeMap: Map<string, CssTokenDeclaration> = new Map(),
  depth = 0
): string | null {
  if (depth > 8) return null;
  let failed = false;
  const out = value.replace(VAR_EXPR_RE, (_m, name: string, fallback?: string) => {
    const decl = themeMap.get(name) ?? rootMap.get(name) ?? bridgeMap.get(name);
    if (decl) {
      const resolved = substituteVars(decl.value, themeMap, rootMap, bridgeMap, depth + 1);
      if (resolved !== null) return resolved;
    }
    if (fallback !== undefined && fallback.trim() !== "") {
      const fb = substituteVars(fallback.trim(), themeMap, rootMap, bridgeMap, depth + 1);
      if (fb !== null) return fb;
    }
    failed = true;
    return "";
  });
  return failed ? null : out.trim();
}

const BARE_HSL_RE =
  /^-?\d*\.?\d+(?:deg)?\s+-?\d*\.?\d+%\s+-?\d*\.?\d+%(?:\s*\/\s*[\d.%]+)?$/;

/** shadcn-style bare HSL triplets (`--background: 0 0% 100%`) are colors consumed as `hsl(var(--background))`. */
export function normalizeBareHsl(value: string): string {
  return BARE_HSL_RE.test(value.trim()) ? `hsl(${value.trim()})` : value;
}

type TokenColorResolution =
  | { ok: true; color: RgbaColor }
  | { ok: false; reason: "undefined" | "unsupported"; detail?: string };

export const TW_ALPHA_RE = /^--alpha\(\s*(.+)\s*\/\s*([\d.]+)(%?)\s*\)$/i;

export function parseColorWithAlphaSyntax(value: string | null): RgbaColor | null {
  if (!value) return null;
  const alphaMatch = TW_ALPHA_RE.exec(value);
  if (alphaMatch) {
    const inner = parseCssColorString(normalizeBareHsl(alphaMatch[1]!));
    const rawFactor = Number(alphaMatch[2]);
    if (!inner || !Number.isFinite(rawFactor)) return null;
    const factor = Math.max(0, Math.min(1, alphaMatch[3] === "%" ? rawFactor / 100 : rawFactor));
    return { ...inner, a: inner.a * factor };
  }
  return parseCssColorString(normalizeBareHsl(value));
}

export function resolveThemeTokenColor(
  tokenName: string,
  themeMap: Map<string, CssTokenDeclaration>,
  rootMap: Map<string, CssTokenDeclaration>,
  bridgeMap: Map<string, CssTokenDeclaration> = new Map()
): TokenColorResolution {
  if (!themeMap.has(tokenName) && !rootMap.has(tokenName) && !bridgeMap.has(tokenName)) {
    return { ok: false, reason: "undefined" };
  }
  const decl = (themeMap.get(tokenName) ?? rootMap.get(tokenName) ?? bridgeMap.get(tokenName))!;
  const substituted = substituteVars(decl.value, themeMap, rootMap, bridgeMap);
  if (substituted === null) {
    return { ok: false, reason: "unsupported", detail: `unresolvable var() in "${decl.value}"` };
  }
  const alphaMatch = TW_ALPHA_RE.exec(substituted);
  if (alphaMatch) {
    const innerColor = parseCssColorString(normalizeBareHsl(alphaMatch[1]!));
    const rawFactor = Number(alphaMatch[2]);
    if (!innerColor || !Number.isFinite(rawFactor)) {
      return { ok: false, reason: "unsupported", detail: `"${substituted.slice(0, 60)}"` };
    }
    const factor = Math.max(0, Math.min(1, alphaMatch[3] === "%" ? rawFactor / 100 : rawFactor));
    return { ok: true, color: { ...innerColor, a: innerColor.a * factor } };
  }
  const color = parseCssColorString(normalizeBareHsl(substituted));
  if (!color) {
    return { ok: false, reason: "unsupported", detail: `"${substituted.slice(0, 60)}"` };
  }
  return { ok: true, color };
}

export interface TailwindClassPairCandidate {
  fgSlug: string;
  bgSlug: string;
  filePath?: string;
  lineNumber?: number;
}

export interface ContrastEvaluationOptions {
  pairs?: Array<{ fg: string; bg: string; label?: string; minRatio?: number }>;
  minRatio?: number;
  discoverFromRules?: boolean;
  discoverFromNaming?: boolean;
  discoverFromTailwindClasses?: boolean;
  tailwindClassPairs?: TailwindClassPairCandidate[];
  canvasToken?: string;
}

export interface ContrastEvaluation {
  audits: ContrastAuditItem[];
  unresolved: ContrastUnresolvedItem[];
}

type PairDiscovery = "config" | "rule" | "naming" | "tailwind-jsx";

const BARE_VAR_REF_RE = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/;

export function evaluateContrast(
  tokenDeclarations: CssTokenDeclaration[],
  styleRules: ParsedCssRule[],
  options: ContrastEvaluationOptions = {}
): ContrastEvaluation {
  const minRatio = options.minRatio ?? 4.5;
  const rootMap = new Map<string, CssTokenDeclaration>();
  const darkMap = new Map<string, CssTokenDeclaration>();
  const lightMap = new Map<string, CssTokenDeclaration>();
  const bridgeMap = new Map<string, CssTokenDeclaration>();

  for (const decl of tokenDeclarations) {
    if (decl.scope === "scoped") continue;
    if (decl.themeContext === "root") rootMap.set(decl.name, decl);
    else if (decl.themeContext === "dark") darkMap.set(decl.name, decl);
    else if (decl.themeContext === "light") lightMap.set(decl.name, decl);
    else if (decl.themeContext === "theme-bridge") bridgeMap.set(decl.name, decl);
  }

  const definedNames = new Set<string>([
    ...rootMap.keys(),
    ...darkMap.keys(),
    ...lightMap.keys(),
  ]);
  const allKnownTokenNames = new Set<string>([
    ...definedNames,
    ...bridgeMap.keys(),
  ]);
  const knownLowerToCanonical = new Map<string, string>();
  for (const n of allKnownTokenNames) {
    if (!knownLowerToCanonical.has(n.toLowerCase())) {
      knownLowerToCanonical.set(n.toLowerCase(), n);
    }
  }
  const bridgeLowerNames = new Set<string>();
  for (const n of bridgeMap.keys()) bridgeLowerNames.add(n.toLowerCase());

  // Tailwind v4 `@theme` `--text-<slug>` declares font-size utilities (`text-hud-2xs`), not colors.
  const isNonColorBridgeTextSlug = (slug: string): boolean =>
    bridgeLowerNames.has(`--text-${slug.toLowerCase()}`) &&
    !bridgeLowerNames.has(`--text-color-${slug.toLowerCase()}`) &&
    !bridgeLowerNames.has(`--color-${slug.toLowerCase()}`);

  const canonicalizeBridgeToken = (tokenName: string): string => {
    if (definedNames.has(tokenName)) return tokenName;
    const bridgeDecl = bridgeMap.get(tokenName);
    if (!bridgeDecl || !tokenName.toLowerCase().startsWith("--color-")) return tokenName;
    const m = BARE_VAR_REF_RE.exec(bridgeDecl.value.trim());
    if (!m) return tokenName;
    const target = knownLowerToCanonical.get(m[1]!.toLowerCase()) ?? m[1]!;
    const stem = tokenName.slice("--color-".length);
    if (definedNames.has(target) && target.toLowerCase() === `--${stem.toLowerCase()}`) {
      return target;
    }
    return tokenName;
  };

  const pairs: Array<{
    pairId: string;
    fg: string;
    bg: string;
    label: string;
    minRatio: number;
    discovery: PairDiscovery;
  }> = [];
  const seen = new Set<string>();
  const addPair = (
    fg: string,
    bg: string,
    label: string,
    discovery: PairDiscovery,
    pairMin?: number,
    pairId?: string
  ) => {
    const key = `${fg}::${bg}`;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({
      pairId: pairId ?? `${discovery}:${fg}-on-${bg}`,
      fg,
      bg,
      label,
      minRatio: pairMin ?? minRatio,
      discovery,
    });
  };

  for (const p of options.pairs ?? []) {
    addPair(
      p.fg,
      p.bg,
      p.label ?? `${p.fg} on ${p.bg}`,
      "config",
      p.minRatio,
      `config:${p.fg}-on-${p.bg}`
    );
  }

  if (options.discoverFromRules !== false) {
    for (const rule of styleRules) {
      let fgVar: string | undefined;
      let bgVar: string | undefined;
      for (const d of rule.declarations) {
        if (d.prop === "color") {
          const m = d.value.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/);
          if (m) fgVar = m[1];
        } else if (d.prop === "background" || d.prop === "background-color") {
          const m = d.value.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/);
          if (m) bgVar = m[1];
        }
      }
      if (fgVar && bgVar) {
        addPair(
          fgVar,
          bgVar,
          `CSS rule '${rule.selector}' (${fgVar} on ${bgVar})`,
          "rule",
          undefined,
          `rule:${rule.selector}:${fgVar}-on-${bgVar}`
        );
      }
    }
  }

  if (options.discoverFromNaming !== false) {
    for (const name of [...allKnownTokenNames].sort()) {
      const lower = name.toLowerCase();
      let fgCandidate: string | undefined;
      let bgCandidates: string[] = [];

      const suffix = lower.match(/^(--.+)-(?:foreground|fg|contrast)$/);
      const onMatch = !suffix ? lower.match(/^(.*-)on-(.+)$/) : null;
      const surfaceMatch = !suffix && !onMatch ? lower.match(/^(--.+)-surface$/) : null;

      if (lower === "--foreground") {
        fgCandidate = name;
        bgCandidates = ["--background"];
      } else if (suffix) {
        fgCandidate = name;
        bgCandidates = [suffix[1]!];
      } else if (onMatch) {
        fgCandidate = name;
        bgCandidates = [
          `${onMatch[1]}${onMatch[2]}`,
          ...(onMatch[1] === "--" ? [`--color-${onMatch[2]}`] : []),
        ];
      } else if (surfaceMatch) {
        const fgMatch = knownLowerToCanonical.get(surfaceMatch[1]!);
        if (fgMatch) {
          const canonFg = canonicalizeBridgeToken(fgMatch);
          const canonBg = canonicalizeBridgeToken(name);
          if (canonFg !== canonBg) {
            addPair(canonFg, canonBg, `${canonFg} on ${canonBg} (naming convention)`, "naming");
          }
        }
        continue;
      }

      if (!fgCandidate) continue;
      for (const candidateBg of bgCandidates) {
        const resolvedBg = knownLowerToCanonical.get(candidateBg.toLowerCase());
        if (resolvedBg) {
          const canonFg = canonicalizeBridgeToken(fgCandidate);
          const canonBg = canonicalizeBridgeToken(resolvedBg);
          if (canonFg !== canonBg) {
            addPair(canonFg, canonBg, `${canonFg} on ${canonBg} (naming convention)`, "naming");
          }
          break;
        }
      }
    }
  }

  const hasDark = darkMap.size > 0;
  const hasLight = lightMap.size > 0;
  const themes: Array<{ key: "root" | "dark" | "light"; map: Map<string, CssTokenDeclaration> }> = [
    hasLight ? { key: "light", map: lightMap } : { key: "root", map: rootMap },
    ...(hasDark ? [{ key: "dark" as const, map: darkMap }] : []),
  ];

  const unresolvedTailwindCandidates = new Map<string, ContrastUnresolvedItem>();
  if (options.discoverFromTailwindClasses !== false && options.tailwindClassPairs?.length) {
    const resolveTwToken = (slug: string, role: "fg" | "bg"): string | undefined => {
      const candidates =
        bridgeMap.size > 0
          ? role === "fg"
            ? [`--text-color-${slug}`, `--color-${slug}`]
            : [`--background-color-${slug}`, `--color-${slug}`]
          : [`--color-${slug}`, `--${slug}`];
      for (const c of candidates) {
        const found = knownLowerToCanonical.get(c.toLowerCase());
        if (found) return found;
      }
      return undefined;
    };

    for (const tw of options.tailwindClassPairs) {
      if (isNonColorBridgeTextSlug(tw.fgSlug)) continue;
      const rawFg = resolveTwToken(tw.fgSlug, "fg");
      const rawBg = resolveTwToken(tw.bgSlug, "bg");
      if (rawFg && rawBg) {
        const canonFg = canonicalizeBridgeToken(rawFg);
        const canonBg = canonicalizeBridgeToken(rawBg);
        if (canonFg !== canonBg) {
          addPair(
            canonFg,
            canonBg,
            `JSX classes 'text-${tw.fgSlug} bg-${tw.bgSlug}' (${canonFg} on ${canonBg})`,
            "tailwind-jsx",
            undefined,
            `tailwind:${canonFg}-on-${canonBg}`
          );
        }
      } else if (rawFg || rawBg) {
        const canonFg = rawFg ? canonicalizeBridgeToken(rawFg) : `--color-${tw.fgSlug}`;
        const canonBg = rawBg ? canonicalizeBridgeToken(rawBg) : `--color-${tw.bgSlug}`;
        const bareKey = `--${tw.fgSlug}::--${tw.bgSlug}`;
        const directKey = `${canonFg}::${canonBg}`;
        if (!seen.has(bareKey) && !seen.has(directKey)) {
          const pairId = `tailwind:text-${tw.fgSlug}-on-bg-${tw.bgSlug}`;
          if (!unresolvedTailwindCandidates.has(pairId)) {
            unresolvedTailwindCandidates.set(pairId, {
              pairId,
              foregroundToken: canonFg,
              backgroundToken: canonBg,
              theme: hasLight ? "light" : "root",
              reason: rawFg ? "background-unresolved" : "foreground-unresolved",
              detail: `Tailwind utility '${rawFg ? `bg-${tw.bgSlug}` : `text-${tw.fgSlug}`}' has no matching token in ${bridgeMap.size > 0 ? "@theme" : "stylesheets"}`,
            });
          }
        }
      }
    }
  }

  const probe = [options.canvasToken, ...CANVAS_TOKEN_PROBES].filter(
    (t): t is string => Boolean(t)
  );
  const canvasFor = (themeMap: Map<string, CssTokenDeclaration>): RgbaColor | null => {
    for (const t of probe) {
      const r = resolveThemeTokenColor(t, themeMap, rootMap, bridgeMap);
      if (r.ok && r.color.a >= 0.999) return r.color;
    }
    return null;
  };

  const audits: ContrastAuditItem[] = [];
  const unresolved: ContrastUnresolvedItem[] = [...unresolvedTailwindCandidates.values()];

  for (const pair of pairs) {
    const fgKnown = allKnownTokenNames.has(pair.fg);
    const bgKnown = allKnownTokenNames.has(pair.bg);
    if (pair.discovery !== "config" && (!fgKnown || !bgKnown)) continue;

    const results: Partial<
      Record<"root" | "dark" | "light", NonNullable<ContrastAuditItem["dark"]>>
    > = {};
    let anyEvaluated = false;

    for (const theme of themes) {
      const fgRes = resolveThemeTokenColor(pair.fg, theme.map, rootMap, bridgeMap);
      const bgRes = resolveThemeTokenColor(pair.bg, theme.map, rootMap, bridgeMap);
      const report = (reason: ContrastUnresolvedItem["reason"], detail?: string) => {
        unresolved.push({
          pairId: pair.pairId,
          foregroundToken: pair.fg,
          backgroundToken: pair.bg,
          theme: theme.key,
          reason,
          ...(detail ? { detail } : {}),
        });
      };
      if (!fgRes.ok) {
        report(
          fgRes.reason === "undefined" ? "foreground-unresolved" : "unsupported-color-syntax",
          fgRes.reason === "unsupported" ? fgRes.detail : undefined
        );
        continue;
      }
      if (!bgRes.ok) {
        report(
          bgRes.reason === "undefined" ? "background-unresolved" : "unsupported-color-syntax",
          bgRes.reason === "unsupported" ? bgRes.detail : undefined
        );
        continue;
      }
      let bg = bgRes.color;
      if (bg.a < 0.999) {
        const canvas = canvasFor(theme.map);
        if (!canvas) {
          report("background-translucent-without-base");
          continue;
        }
        bg = compositeOver(bg, canvas);
      }
      const fg = compositeOver(fgRes.color, bg);
      const ratio = computeWcagContrastRatio(fg, bg);
      results[theme.key] = {
        fgHex: rgbaToHex(fg),
        bgHex: rgbaToHex(bg),
        ratio,
        passes: ratio >= pair.minRatio,
      };
      anyEvaluated = true;
    }

    if (!anyEvaluated) continue;

    const evaluated = Object.values(results);
    const passesAll = evaluated.every((r) => r.passes);
    const primaryDecl =
      (results.light && !results.light.passes
        ? lightMap.get(pair.fg) ?? lightMap.get(pair.bg)
        : undefined) ??
      darkMap.get(pair.fg) ??
      rootMap.get(pair.fg) ??
      bridgeMap.get(pair.fg) ??
      darkMap.get(pair.bg) ??
      rootMap.get(pair.bg) ??
      bridgeMap.get(pair.bg);

    audits.push({
      pairId: pair.pairId,
      foregroundToken: pair.fg,
      backgroundToken: pair.bg,
      contextLabel: pair.label,
      minRequiredRatio: pair.minRatio,
      ...(results.dark ? { dark: results.dark } : {}),
      ...(results.light ? { light: results.light } : {}),
      ...(results.root ? { root: results.root } : {}),
      passesAll,
      ...(primaryDecl
        ? { filePath: primaryDecl.filePath, lineNumber: primaryDecl.lineNumber }
        : {}),
    });
  }

  return { audits, unresolved };
}

/** Back-compat wrapper returning only evaluated audits. */
export function evaluateThemeContrastPairs(
  tokenDeclarations: CssTokenDeclaration[],
  styleRules: ParsedCssRule[],
  options?: ContrastEvaluationOptions
): ContrastAuditItem[] {
  return evaluateContrast(tokenDeclarations, styleRules, options).audits;
}
