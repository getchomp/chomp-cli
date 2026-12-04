/**
 * packages/mcp/src/waivers.ts
 *
 * Auditable Exception Waivers (`@chomp-allow <rule>: <reason>` & `chomp.config.json#allow`).
 *
 * Allows developers and coding agents to record explicit, auditable exceptions for
 * intentional architectural or design-system edge cases (e.g. interactive SVG canvas controls,
 * semantic HTML elements, or intentional facade adapters) without gaming gates by stripping
 * ARIA roles, degrading semantic markup, or renaming symbols.
 *
 * Every waiver MUST include a non-empty human-readable `<reason>` (minimum 3 characters).
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface ConfigAllowRuleEntry {
  rule: string;
  reason: string;
  path?: string;
  symbol?: string;
}

export interface WaivedFinding {
  rule: string;
  matchedRule: string;
  reason: string;
  source: "comment" | "chomp.config.json";
  filePath?: string;
  lineNumber?: number;
  symbol?: string;
}

export interface WaiverMatchHit {
  matchedRule: string;
  reason: string;
  source: "comment" | "chomp.config.json";
}

interface ParsedInlineWaiver {
  lineNumber: number;
  isFileScope: boolean;
  rules: string[];
  reason: string;
}

const RULE_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ["raw-primitive", "rawprimitive", "bypassed-atom", "bypassedatom", "atom"],
  ["undefined-token", "undefinedtoken", "undefined-css-class", "undefinedcssclass"],
  [
    "hardcoded-literal",
    "hardcodedliteral",
    "inline-style",
    "inlinestyle",
    "literal",
    "color-literal",
    "canvas-literal",
  ],
  ["arbitrary-tailwind", "arbitrarytailwind", "magic-spacing", "magicspacing"],
  ["primitive-skip", "primitiveskip", "primitive-scale-skip"],
  ["invariant-violation", "invariantviolation", "prop-literal"],
  ["composability", "root-margin", "fixed-width", "forbidden-import"],
  ["call-site-override", "callsiteoverride"],
  ["contrast", "contrast-failure", "contrastfailure"],
  ["pass-through", "passthrough", "pass-through-wrapper", "middleman"],
  ["duplicate-symbol", "duplicatesymbol"],
  ["duplicate-flow", "duplicateflow", "duplicate-sequence"],
  ["boundary", "boundary-violation", "upward-layer-call", "boundary-upward-layer-call"],
  ["cycle", "package-cycle", "contract-cycle", "circular-dependency"],
];

function canonicalizeRuleToken(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  const base = cleaned.split(":")[0]?.trim() ?? cleaned;
  for (const group of RULE_SYNONYM_GROUPS) {
    if (group.includes(base)) {
      return group[0]!;
    }
  }
  return base;
}

function ruleMatchesQuery(declaredRule: string, queryRules: readonly string[]): boolean {
  const declTrimmed = declaredRule.trim().toLowerCase();
  if (!declTrimmed) return false;
  if (declTrimmed === "*" || declTrimmed === "all") return true;

  const [declBase, declTarget] = declTrimmed.split(":").map((s) => s.trim());
  const canonDecl = canonicalizeRuleToken(declBase || declTrimmed);

  for (const q of queryRules) {
    const qLower = q.trim().toLowerCase();
    if (!qLower) continue;
    if (declTrimmed === qLower) return true;
    const [qBase, qTarget] = qLower.split(":").map((s) => s.trim());
    const canonQuery = canonicalizeRuleToken(qBase || qLower);
    if (canonDecl === canonQuery) {
      if (!declTarget) return true;
      if (qTarget && declTarget === qTarget) return true;
    }
  }
  return false;
}

function globPathMatches(pattern: string, filePath: string): boolean {
  const normPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  const normFile = filePath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!normPattern || !normFile) return false;
  if (normPattern === normFile) return true;
  if (!normPattern.includes("*") && !normPattern.includes("?")) {
    return (
      normFile === normPattern ||
      normFile.startsWith(normPattern.endsWith("/") ? normPattern : `${normPattern}/`) ||
      normFile.endsWith(`/${normPattern}`)
    );
  }
  const escaped = normPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.+/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i").test(normFile);
}

const INLINE_WAIVER_RE =
  /@chomp-allow(-file)?\s+([A-Za-z0-9_.,*:\-\s]+?)\s*:\s*(.+?)(?:\*\/|\}\s*\*\/)?$/;

export function parseInlineWaiversFromText(text: string): ParsedInlineWaiver[] {
  const lines = text.split(/\r?\n/);
  const waivers: ParsedInlineWaiver[] = [];
  let seenNonCommentCode = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const isPureCommentLine =
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("{/*");

    if (rawLine.includes("@chomp-allow")) {
      const m = rawLine.match(INLINE_WAIVER_RE);
      if (m) {
        const explicitFile = Boolean(m[1]);
        const rawRules = m[2]!
          .split(",")
          .map((r) => r.trim())
          .filter(Boolean);
        const reason = m[3]!.replace(/\s*\*\/\s*\}?\s*$/, "").trim();
        // Require a genuine human-readable explanation (>= 3 chars) so silent empty waivers cannot game gates
        if (rawRules.length > 0 && reason.length >= 3) {
          waivers.push({
            lineNumber: i + 1,
            isFileScope: explicitFile || (!seenNonCommentCode && isPureCommentLine && i < 8),
            rules: rawRules,
            reason,
          });
        }
      }
    }

    if (!isPureCommentLine) {
      seenNonCommentCode = true;
    }
  }

  return waivers;
}

export function loadConfigAllowEntries(
  repoPath?: string,
  readFileOverride?: (relPath: string) => string | null,
): ConfigAllowRuleEntry[] {
  if (!repoPath) return [];
  let rawText: string | null = null;
  if (readFileOverride) {
    rawText = readFileOverride("chomp.config.json");
  } else {
    const abs = resolve(repoPath, "chomp.config.json");
    if (existsSync(abs)) {
      try {
        rawText = readFileSync(abs, "utf8");
      } catch {
        rawText = null;
      }
    }
  }
  if (!rawText) return [];
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const allowRaw = parsed.allow;
    if (!Array.isArray(allowRaw)) return [];
    const entries: ConfigAllowRuleEntry[] = [];
    for (const item of allowRaw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const rule = typeof rec.rule === "string" ? rec.rule.trim() : "";
      const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
      if (!rule || reason.length < 3) continue;
      entries.push({
        rule,
        reason,
        ...(typeof rec.path === "string" && rec.path.trim() ? { path: rec.path.trim() } : {}),
        ...(typeof rec.symbol === "string" && rec.symbol.trim()
          ? { symbol: rec.symbol.trim() }
          : {}),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export interface RepoWaiverMatcher {
  match(query: {
    rules: readonly string[];
    filePath?: string;
    lineNumber?: number;
    symbol?: string;
  }): WaiverMatchHit | null;
  getRecordedWaivers(): WaivedFinding[];
}

export function createRepoWaiverMatcher(
  repoPath?: string,
  readFileOverride?: (relPath: string) => string | null,
): RepoWaiverMatcher {
  const root = repoPath ? resolve(repoPath) : undefined;
  const configEntries = loadConfigAllowEntries(root, readFileOverride);
  const inlineCache = new Map<string, ParsedInlineWaiver[]>();
  const recorded = new Map<string, WaivedFinding>();

  const getFileWaivers = (relPath?: string): ParsedInlineWaiver[] => {
    if (!root || !relPath) return [];
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (inlineCache.has(norm)) return inlineCache.get(norm)!;
    let content: string | null = null;
    if (readFileOverride) {
      content = readFileOverride(norm);
    } else {
      const abs = resolve(root, norm);
      if (existsSync(abs)) {
        try {
          content = readFileSync(abs, "utf8");
        } catch {
          content = null;
        }
      }
    }
    const parsed = content ? parseInlineWaiversFromText(content) : [];
    inlineCache.set(norm, parsed);
    return parsed;
  };

  const recordHit = (
    primaryRule: string,
    hit: WaiverMatchHit,
    filePath?: string,
    lineNumber?: number,
    symbol?: string,
  ): WaiverMatchHit => {
    const dedupeKey = `${primaryRule}|${hit.source}|${filePath ?? ""}|${lineNumber ?? 0}|${symbol ?? ""}`;
    if (!recorded.has(dedupeKey)) {
      recorded.set(dedupeKey, {
        rule: primaryRule,
        matchedRule: hit.matchedRule,
        reason: hit.reason,
        source: hit.source,
        ...(filePath ? { filePath } : {}),
        ...(typeof lineNumber === "number" ? { lineNumber } : {}),
        ...(symbol ? { symbol } : {}),
      });
    }
    return hit;
  };

  return {
    match(query) {
      const primaryRule = query.rules[0] ?? "rule";
      // 1. Check inline `@chomp-allow` comments on same line, preceding 4 lines (covering JSDoc / JSX comment), or file-top header
      if (query.filePath) {
        const fileWaivers = getFileWaivers(query.filePath);
        for (const w of fileWaivers) {
          const lineMatches =
            w.isFileScope ||
            (typeof query.lineNumber === "number" &&
              w.lineNumber <= query.lineNumber &&
              query.lineNumber - w.lineNumber <= 4);
          if (!lineMatches) continue;
          const matchingDecl = w.rules.find((r) => ruleMatchesQuery(r, query.rules));
          if (matchingDecl) {
            return recordHit(
              primaryRule,
              {
                matchedRule: matchingDecl,
                reason: w.reason,
                source: "comment",
              },
              query.filePath,
              query.lineNumber,
              query.symbol,
            );
          }
        }
      }

      // 2. Check `chomp.config.json#allow`
      for (const entry of configEntries) {
        if (!ruleMatchesQuery(entry.rule, query.rules)) continue;
        if (entry.path) {
          if (!query.filePath || !globPathMatches(entry.path, query.filePath)) continue;
        }
        if (entry.symbol) {
          if (!query.symbol || entry.symbol !== query.symbol) continue;
        }
        // Refuse global unscoped `*` without path or symbol
        if ((entry.rule === "*" || entry.rule === "all") && !entry.path && !entry.symbol) {
          continue;
        }
        return recordHit(
          primaryRule,
          {
            matchedRule: entry.rule,
            reason: entry.reason,
            source: "chomp.config.json",
          },
          query.filePath,
          query.lineNumber,
          query.symbol,
        );
      }

      return null;
    },
    getRecordedWaivers() {
      return [...recorded.values()];
    },
  };
}
