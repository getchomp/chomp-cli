/**
 * packages/mcp/src/designSystem/tokens.ts
 *
 * Derives token tiers (primitive → semantic → component) from the *reference graph* of the
 * repo's own CSS custom properties instead of from naming conventions:
 *
 *   - a literal (non-aliased) token  → primitive   (or semantic when it is re-declared per theme)
 *   - an alias of primitives only    → semantic
 *   - an alias involving a semantic/component token, or a token declared in a scoped
 *     selector (`.card { --card-bg }`) → component
 *
 * Explicit `designSystem.tokens.tiers` regexes always win. `@theme` bridge tokens stay
 * "semantic" (they are the Tailwind v4 theme surface).
 */

import { compileRegexes, type DesignSystemConfig } from "./config.js";
import type {
  CssTokenDeclaration,
  ThemeSymmetryFinding,
  TokenTier,
  UnbackedSemanticTokenDiagnostic,
} from "./types.js";

export type TokenTierSource = "config" | "derived" | "scoped" | "theme-bridge";

export interface DerivedTier {
  tier: TokenTier;
  source: TokenTierSource;
}

const SCALE_NAME_RE = /^(?:--|\$|@)(?:[a-z][a-z0-9]*-)*[a-z][a-z0-9]*-\d{1,4}$/;

export function isScaleStepTokenName(name: string): boolean {
  return SCALE_NAME_RE.test(name.toLowerCase());
}

export function deriveTokenTiers(
  decls: CssTokenDeclaration[],
  tiers: DesignSystemConfig["tokens"]["tiers"]
): Map<string, DerivedTier> {
  const primRes = compileRegexes(tiers.primitive);
  const semRes = compileRegexes(tiers.semantic);
  const compRes = compileRegexes(tiers.component);

  const byName = new Map<string, CssTokenDeclaration[]>();
  for (const d of decls) {
    let list = byName.get(d.name);
    if (!list) {
      list = [];
      byName.set(d.name, list);
    }
    list.push(d);
  }

  const memo = new Map<string, DerivedTier>();
  const visiting = new Set<string>();

  const resolve = (name: string): DerivedTier => {
    const cached = memo.get(name);
    if (cached) return cached;
    const list = byName.get(name) ?? [];

    let out: DerivedTier;
    if (compRes.some((re) => re.test(name))) out = { tier: "component", source: "config" };
    else if (semRes.some((re) => re.test(name))) out = { tier: "semantic", source: "config" };
    else if (primRes.some((re) => re.test(name))) out = { tier: "primitive", source: "config" };
    else if (
      list.length > 0 &&
      list.every((d) => d.themeContext === "theme-bridge") &&
      (list.some((d) => d.referencedVars.length > 0) || !isScaleStepTokenName(name))
    ) {
      out = { tier: "semantic", source: "theme-bridge" };
    } else {
      const globals = list.filter((d) => d.scope !== "scoped");
      if (globals.length === 0) {
        out = { tier: "component", source: "scoped" };
      } else if (visiting.has(name)) {
        out = { tier: "semantic", source: "derived" };
      } else {
        visiting.add(name);
        const refs = new Set<string>();
        for (const d of globals) for (const r of d.referencedVars) refs.add(r);
        refs.delete(name);
        const definedRefs = [...refs].filter((r) => byName.has(r));

        if (refs.size === 0) {
          if (isScaleStepTokenName(name)) {
            out = { tier: "primitive", source: "derived" };
          } else {
            const themed = globals.some(
              (d) => d.themeContext === "dark" || d.themeContext === "light"
            );
            out = { tier: themed ? "semantic" : "primitive", source: "derived" };
          }
        } else {
          const refTiers = definedRefs.map((r) => resolve(r).tier);
          const involvesHigher = refTiers.some((t) => t === "semantic" || t === "component");
          out = { tier: involvesHigher ? "component" : "semantic", source: "derived" };
        }
        visiting.delete(name);
      }
    }
    memo.set(name, out);
    return out;
  };

  const result = new Map<string, DerivedTier>();
  for (const name of byName.keys()) result.set(name, resolve(name));
  return result;
}

const TRIVIAL_CSS_KEYWORDS = new Set([
  "none",
  "auto",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "currentcolor",
  "transparent",
  "normal",
  "nowrap",
  "0",
  "0px",
]);

function normalizeTokenValueForComparison(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface TokenLineageSummary {
  lineageRoleByName: Map<string, "scale-primitive" | "semantic-role" | "component-slot" | "framework-bridge">;
  backingByName: Map<string, "backed" | "unbacked-literal" | "primitive-scale">;
  unbackedSemanticTokens: UnbackedSemanticTokenDiagnostic[];
  themeSymmetryIssues: ThemeSymmetryFinding[];
}

export function analyzeTokenLineageAndSymmetry(
  decls: CssTokenDeclaration[],
  tiersByName: Map<string, DerivedTier>
): TokenLineageSummary {
  const byName = new Map<string, CssTokenDeclaration[]>();
  for (const d of decls) {
    let list = byName.get(d.name);
    if (!list) {
      list = [];
      byName.set(d.name, list);
    }
    list.push(d);
  }

  const globalDecls = decls.filter((d) => d.scope !== "scoped" && d.themeContext !== "theme-bridge");
  const hasDarkTheme = globalDecls.some((d) => d.themeContext === "dark");
  const hasLightTheme = globalDecls.some((d) => d.themeContext === "light");

  const lineageRoleByName = new Map<
    string,
    "scale-primitive" | "semantic-role" | "component-slot" | "framework-bridge"
  >();
  const backingByName = new Map<string, "backed" | "unbacked-literal" | "primitive-scale">();
  const unbackedSemanticTokens: UnbackedSemanticTokenDiagnostic[] = [];
  const themeSymmetryIssues: ThemeSymmetryFinding[] = [];

  for (const [name, list] of byName.entries()) {
    const derived = tiersByName.get(name);
    const tier: TokenTier = derived?.tier ?? list[0]?.tier ?? "semantic";
    const source = derived?.source ?? "derived";
    const scaleStep = isScaleStepTokenName(name);
    const allRefs = new Set<string>();
    for (const d of list) {
      for (const ref of d.referencedVars) {
        if (ref !== name) allRefs.add(ref);
      }
    }

    if (source === "theme-bridge") {
      lineageRoleByName.set(name, "framework-bridge");
    } else if (tier === "primitive" || scaleStep) {
      lineageRoleByName.set(name, "scale-primitive");
    } else if (tier === "component") {
      lineageRoleByName.set(name, "component-slot");
    } else {
      lineageRoleByName.set(name, "semantic-role");
    }

    const nonBridgeList = list.filter((d) => d.themeContext !== "theme-bridge");
    if (tier === "primitive" || scaleStep) {
      backingByName.set(name, "primitive-scale");
    } else if (source === "theme-bridge") {
      backingByName.set(name, allRefs.size > 0 ? "backed" : "unbacked-literal");
    } else {
      const activeList = nonBridgeList.length > 0 ? nonBridgeList : list;
      const meaningful = activeList.filter(
        (d) => !TRIVIAL_CSS_KEYWORDS.has(normalizeTokenValueForComparison(d.value))
      );
      const anyUnreferenced = meaningful.some((d) => d.referencedVars.length === 0);
      const hasAnyRefs = allRefs.size > 0;
      const isUnbacked = !hasAnyRefs || (anyUnreferenced && meaningful.some((d) => d.themeContext === "dark" || d.themeContext === "light"));
      backingByName.set(name, isUnbacked && meaningful.length > 0 ? "unbacked-literal" : "backed");

      if (tier === "semantic" && isUnbacked && meaningful.length > 0 && activeList.some((d) => d.scope !== "scoped")) {
        const values: Partial<Record<"root" | "dark" | "light" | "theme-bridge", string>> = {};
        for (const d of meaningful) {
          if (d.referencedVars.length === 0) {
            values[d.themeContext] = d.value.trim();
          }
        }
        const first = meaningful.find((d) => d.referencedVars.length === 0) ?? meaningful[0]!;
        if (Object.keys(values).length > 0) {
          unbackedSemanticTokens.push({
            name,
            tier,
            filePath: first.filePath,
            lineNumber: first.lineNumber,
            values,
          });
        }
      }
    }

    // Theme symmetry checks (only when both dark & light themes exist globally)
    if (hasDarkTheme && hasLightTheme) {
      const darkDecls = nonBridgeList.filter((d) => d.scope !== "scoped" && d.themeContext === "dark");
      const lightDecls = nonBridgeList.filter((d) => d.scope !== "scoped" && d.themeContext === "light");
      if (darkDecls.length > 0 && lightDecls.length === 0) {
        const d0 = darkDecls[0]!;
        themeSymmetryIssues.push({
          kind: "missing-in-theme",
          tokenName: name,
          details: `Token '${name}' is declared in dark theme without a corresponding light theme declaration.`,
          filePath: d0.filePath,
          lineNumber: d0.lineNumber,
          themes: ["dark"],
        });
      } else if (lightDecls.length > 0 && darkDecls.length === 0) {
        const d0 = lightDecls[0]!;
        themeSymmetryIssues.push({
          kind: "missing-in-theme",
          tokenName: name,
          details: `Token '${name}' is declared in light theme without a corresponding dark theme declaration.`,
          filePath: d0.filePath,
          lineNumber: d0.lineNumber,
          themes: ["light"],
        });
      } else if (darkDecls.length > 0 && lightDecls.length > 0) {
        const darkMeaningful = darkDecls.filter(
          (d) => !TRIVIAL_CSS_KEYWORDS.has(normalizeTokenValueForComparison(d.value))
        );
        const lightMeaningful = lightDecls.filter(
          (d) => !TRIVIAL_CSS_KEYWORDS.has(normalizeTokenValueForComparison(d.value))
        );
        if (darkMeaningful.length > 0 && lightMeaningful.length > 0) {
          const darkHasRef = darkMeaningful.some((d) => d.referencedVars.length > 0);
          const lightHasRef = lightMeaningful.some((d) => d.referencedVars.length > 0);
          if (darkHasRef !== lightHasRef) {
            const first = darkHasRef ? lightMeaningful[0]! : darkMeaningful[0]!;
            themeSymmetryIssues.push({
              kind: "reference-vs-literal",
              tokenName: name,
              details: `Token '${name}' uses var() reference in ${darkHasRef ? "dark" : "light"} theme (${(darkHasRef ? darkMeaningful[0]! : lightMeaningful[0]!).value}) but a raw literal in ${darkHasRef ? "light" : "dark"} theme (${first.value}).`,
              filePath: first.filePath,
              lineNumber: first.lineNumber,
              themes: ["dark", "light"],
            });
          }
        }
      }
    }
  }

  // Parallel token detection across semantic tokens:
  // (1) Exact identical normalized (dark, light) or root values across distinct non-bridge semantic tokens
  const semanticValueKey = new Map<string, Array<{ name: string; decl: CssTokenDeclaration }>>();
  for (const [name, list] of byName.entries()) {
    const tier = tiersByName.get(name)?.tier;
    const source = tiersByName.get(name)?.source;
    if (tier !== "semantic" || source === "theme-bridge" || isScaleStepTokenName(name)) continue;
    const globalList = list.filter((d) => d.scope !== "scoped" && d.themeContext !== "theme-bridge");
    if (globalList.length === 0) continue;
    const darkVal = globalList.find((d) => d.themeContext === "dark")?.value;
    const lightVal = globalList.find((d) => d.themeContext === "light")?.value;
    const rootVal = globalList.find((d) => d.themeContext === "root")?.value;
    const key =
      darkVal && lightVal
        ? `dl:${normalizeTokenValueForComparison(darkVal)}||${normalizeTokenValueForComparison(lightVal)}`
        : rootVal
          ? `r:${normalizeTokenValueForComparison(rootVal)}`
          : null;
    if (!key) continue;
    if (TRIVIAL_CSS_KEYWORDS.has(key.slice(key.indexOf(":") + 1))) continue;
    let bucket = semanticValueKey.get(key);
    if (!bucket) {
      bucket = [];
      semanticValueKey.set(key, bucket);
    }
    bucket.push({ name, decl: globalList[0]! });
  }
  const reportedParallel = new Set<string>();
  for (const bucket of semanticValueKey.values()) {
    if (bucket.length < 2) continue;
    // Only flag cross-file duplicates or distinct prefix families where at least one is not intentionally aliasing the other
    const canonical = bucket[0]!;
    for (let i = 1; i < bucket.length; i++) {
      const candidate = bucket[i]!;
      const canDecls = byName.get(candidate.name) ?? [];
      const refCanonical = canDecls.some((d) => d.referencedVars.includes(canonical.name));
      const refBack = (byName.get(canonical.name) ?? []).some((d) =>
        d.referencedVars.includes(candidate.name)
      );
      if (refCanonical || refBack) continue;
      reportedParallel.add(candidate.name);
      themeSymmetryIssues.push({
        kind: "duplicate-parallel-token",
        tokenName: candidate.name,
        otherTokenName: canonical.name,
        details: `Semantic token '${candidate.name}' duplicates the exact theme values of '${canonical.name}'.`,
        filePath: candidate.decl.filePath,
        lineNumber: candidate.decl.lineNumber,
      });
    }
  }

  // (2) Secondary parallel theme island: a secondary stylesheet declaring a prefixed dark/light semantic set
  // whose suffixes mirror semantic tokens in the primary themed token stylesheet.
  const themedFileCounts = new Map<string, number>();
  const themedDeclsByFile = new Map<string, CssTokenDeclaration[]>();
  for (const d of globalDecls) {
    if (d.themeContext !== "dark" && d.themeContext !== "light") continue;
    if (tiersByName.get(d.name)?.tier !== "semantic") continue;
    themedFileCounts.set(d.filePath, (themedFileCounts.get(d.filePath) ?? 0) + 1);
    let arr = themedDeclsByFile.get(d.filePath);
    if (!arr) {
      arr = [];
      themedDeclsByFile.set(d.filePath, arr);
    }
    arr.push(d);
  }
  if (themedFileCounts.size >= 2) {
    const sortedFiles = [...themedFileCounts.entries()].sort((a, b) => b[1] - a[1]);
    const primaryFile = sortedFiles[0]![0];
    const primaryTokenNames = new Set(
      (themedDeclsByFile.get(primaryFile) ?? []).map((d) => d.name.slice(2))
    );
    const matchesPrimarySuffix = (suffix: string): string | undefined => {
      if (primaryTokenNames.has(suffix)) return `--${suffix}`;
      for (const pName of primaryTokenNames) {
        if (pName.endsWith(`-${suffix}`) || pName.startsWith(`${suffix}-`)) {
          return `--${pName}`;
        }
      }
      return undefined;
    };

    for (let i = 1; i < sortedFiles.length; i++) {
      const [file, _] = sortedFiles[i]!;
      const fileDecls = themedDeclsByFile.get(file) ?? [];
      const prefixGroups = new Map<
        string,
        Map<string, { decl: CssTokenDeclaration; peer: string }>
      >();
      for (const d of fileDecls) {
        if (reportedParallel.has(d.name)) continue;
        if (d.referencedVars.length > 0) continue;
        const raw = d.name.startsWith("--") ? d.name.slice(2) : d.name;
        const dash = raw.indexOf("-");
        if (dash <= 0 || dash === raw.length - 1) continue;
        const prefix = raw.slice(0, dash);
        const suffix = raw.slice(dash + 1);
        const peer = matchesPrimarySuffix(suffix);
        if (!peer) continue;
        let grp = prefixGroups.get(prefix);
        if (!grp) {
          grp = new Map();
          prefixGroups.set(prefix, grp);
        }
        if (!grp.has(d.name)) grp.set(d.name, { decl: d, peer });
      }
      for (const [prefix, entries] of prefixGroups.entries()) {
        if (entries.size < 3) continue;
        for (const [tokName, info] of entries.entries()) {
          reportedParallel.add(tokName);
          themeSymmetryIssues.push({
            kind: "duplicate-parallel-token",
            tokenName: tokName,
            otherTokenName: info.peer,
            details: `Parallel theme block '--${prefix}-*' declares unbacked token '${tokName}' mirroring primary theme token '${info.peer}'.`,
            filePath: info.decl.filePath,
            lineNumber: info.decl.lineNumber,
            themes: ["dark", "light"],
          });
        }
      }
    }
  }

  return {
    lineageRoleByName,
    backingByName,
    unbackedSemanticTokens,
    themeSymmetryIssues,
  };
}

/**
 * Computes the transitive closure of tokens reachable from actual consumer roots
 * (CSS style rules, active Tailwind utilities, TS/JSX/canvas references) without
 * seeding from `:root` / `[data-theme]` / `@theme` token declarations themselves.
 */
export function computeLiveReferencedTokens(
  consumerRootNames: Iterable<string>,
  allTokenDecls: CssTokenDeclaration[]
): {
  liveTokens: Set<string>;
  directlyReferencedTokens: Set<string>;
} {
  const depsByName = new Map<string, Set<string>>();
  for (const decl of allTokenDecls) {
    let set = depsByName.get(decl.name);
    if (!set) {
      set = new Set();
      depsByName.set(decl.name, set);
    }
    for (const ref of decl.referencedVars) {
      if (ref !== decl.name) set.add(ref);
    }
  }

  const directlyReferencedTokens = new Set<string>(consumerRootNames);
  const liveTokens = new Set<string>();
  const queue: string[] = [];
  for (const root of directlyReferencedTokens) {
    if (!liveTokens.has(root)) {
      liveTokens.add(root);
      queue.push(root);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    const deps = depsByName.get(curr);
    if (!deps) continue;
    for (const dep of deps) {
      if (!liveTokens.has(dep)) {
        liveTokens.add(dep);
        queue.push(dep);
      }
    }
  }

  return { liveTokens, directlyReferencedTokens };
}
