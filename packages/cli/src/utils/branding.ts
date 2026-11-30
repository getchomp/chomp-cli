import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import * as readline from "node:readline";
import Database from "better-sqlite3";
import {
  CORE_EXTRACTOR_VERSION,
  auditFrameworkCoverage,
  buildWorkspaceRegistry,
  collectFiles,
  collectLedgerSignalCandidates,
  computeStructuralHealthMetrics,
  detectFrameworksFromPackageJson as coreDetectFrameworksFromPackageJson,
  type FrameworkCoverageWarning,
  type RepresentationGraph,
  type StructuralEdge,
} from "@getchomp/core";
import {
  getChompMasterRoot,
  hasPrivateResearchLedger,
  resolveRepoName,
} from "./masterContext.js";

// ---------------------------------------------------------------------------
// Zero-Dependency ANSI Terminal Styling (Chomp Brand Yellow: #face1d)
// ---------------------------------------------------------------------------

const isColorEnabled =
  !process.env.NO_COLOR &&
  (process.stdout.isTTY || process.env.FORCE_COLOR === "1");

export const ansi = {
  yellow: (s: string) =>
    isColorEnabled ? `\x1b[38;2;250;206;29m${s}\x1b[0m` : s,
  yellowBold: (s: string) =>
    isColorEnabled ? `\x1b[1m\x1b[38;2;250;206;29m${s}\x1b[0m` : s,
  bold: (s: string) => (isColorEnabled ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (isColorEnabled ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (isColorEnabled ? `\x1b[32m${s}\x1b[0m` : s),
  cyan: (s: string) => (isColorEnabled ? `\x1b[36m${s}\x1b[0m` : s),
  amber: (s: string) => (isColorEnabled ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (isColorEnabled ? `\x1b[31m${s}\x1b[0m` : s),
};

// ---------------------------------------------------------------------------
// Chomp Unicode Logo Mark & Chomping Animation Frames (Authoritative Brand Art)
// ---------------------------------------------------------------------------

/**
 * Primary Chomp logo mark (Open Mouth — 13 lines).
 * Normalized to a 2-space left margin while preserving exact relative geometry.
 */
export const CHOMP_UNICODE_LOGO_LINES: readonly string[] = [
  "             ◿◺",
  "           ◿◸  ◹◺",
  "         ◿◸   ◢◣ ◹◺",
  "       ◿◸   ◢◣ ◥◤ ◿◸",
  "     ◿◸   ◢◣ ◥◤ ◿◸",
  "   ◿◸      ◥◤ ◿◸",
  "  ⬦   ●      ⬦",
  "   ◹◺      ◢◣ ◹◺",
  "     ◹◺   ◥◤ ◢◣ ◹◺",
  "       ◹◺   ◥◤ ◢◣ ◹◺",
  "         ◹◺   ◥◤ ◿◸",
  "           ◹◺  ◿◸",
  "             ◹◸",
];

/**
 * Chomping animation frame (Closed Mouth — 13 lines, padded 3 top / 3 bottom
 * so the eye `●` stays anchored on row index 6).
 */
export const CHOMP_CHOMPING_FRAME_LINES: readonly string[] = [
  "",
  "",
  "",
  "   ▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭",
  "  ▯                ▯",
  "  ▯     ██  ██  ██ ▯",
  "  ▯  ●  ～～～～～ ⧼",
  "  ▯     ██  ██  ██ ▯",
  "  ▯                ▯",
  "  ▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭▭",
  "",
  "",
  "",
];

export type ChompLogoFrame = "open" | "chomp";

/**
 * Computes terminal column width, accounting for fullwidth Unicode characters
 * such as `～` (U+FF5E) which occupy 2 columns in monospace terminals.
 */
function visualWidth(str: string): number {
  let width = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0xff01 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * Resolves the safe horizontal column budget for stacked CLI sections so output
 * never wraps on default 80-column terminals (while adapting down to narrower panes).
 */
export function resolveMaxTerminalCols(overrideCols?: number): number {
  const rawCols =
    typeof overrideCols === "number" && overrideCols > 0
      ? overrideCols
      : typeof process.stdout.columns === "number" && process.stdout.columns > 0
        ? process.stdout.columns
        : 80;
  return Math.max(40, Math.min(78, rawCols - 2));
}

/**
 * Truncates an ANSI-colored string so its visible terminal column width never exceeds `maxCols`.
 */
export function truncateAnsiToCols(str: string, maxCols: number): string {
  if (maxCols <= 1) return "";
  const plainWidth = visualWidth(stripAnsi(str));
  if (plainWidth <= maxCols) return str;

  const limit = maxCols - 1;
  let visible = 0;
  let out = "";
  let i = 0;
  let sawAnsi = false;

  while (i < str.length) {
    if (str.charCodeAt(i) === 0x1b && str[i + 1] === "[") {
      const mIdx = str.indexOf("m", i + 2);
      if (mIdx !== -1) {
        out += str.slice(i, mIdx + 1);
        sawAnsi = true;
        i = mIdx + 1;
        continue;
      }
    }
    const code = str.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(code);
    const chWidth =
      (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
        ? 2
        : 1;
    if (visible + chWidth > limit) {
      break;
    }
    out += ch;
    visible += chWidth;
    i += ch.length;
  }

  return `${out}…${sawAnsi ? "\x1b[0m" : ""}`;
}

/**
 * Renders the Chomp Unicode logo mark (or chomping frame) in brand yellow
 * stacked cleanly above the wordmark and tagline so output stays <80 columns.
 */
export function renderChompBanner(
  subtitle?: string,
  frame: ChompLogoFrame = "open",
  maxColsOverride?: number,
): string {
  const maxCols = resolveMaxTerminalCols(maxColsOverride);
  const sourceLines =
    frame === "chomp" ? CHOMP_CHOMPING_FRAME_LINES : CHOMP_UNICODE_LOGO_LINES;

  const logoLines = sourceLines.map((rawLine) => {
    const trimmed = rawLine.trimEnd();
    return trimmed.length > 0 ? ansi.yellow(trimmed) : "";
  });

  const stackedInfoLines = [
    truncateAnsiToCols(
      `  ${ansi.yellowBold("c h o m p")}  ${ansi.dim(`v${CORE_EXTRACTOR_VERSION}`)}  ${ansi.dim("·")}  ${ansi.bold("The live map of your codebase.")}`,
      maxCols,
    ),
    truncateAnsiToCols(
      `  ${ansi.dim(subtitle || "See how routes, components, and functions actually connect.")}`,
      maxCols,
    ),
    truncateAnsiToCols(
      `  ${ansi.dim("Proven from code · Shared by you and your AI agent.")}`,
      maxCols,
    ),
  ];

  return ["", ...logoLines, "", ...stackedInfoLines, ""].join("\n");
}

export function printChompBanner(
  subtitle?: string,
  frame: ChompLogoFrame = "open",
): void {
  console.log(renderChompBanner(subtitle, frame));
}

/**
 * Plays a live terminal chomping animation that alternates between the open-mouth
 * Chomp logo and the closed-mouth chomping frame in-place, settling on the open-mouth logo.
 * Falls back to printing the static banner once when stdout is not an interactive TTY.
 */
export async function playChompBannerAnimation(
  subtitle?: string,
  options: { cycles?: number; frameMs?: number } = {},
): Promise<void> {
  if (!process.stdout.isTTY || Boolean(process.env.NO_COLOR)) {
    printChompBanner(subtitle, "open");
    return;
  }

  const cycles = options.cycles ?? 2;
  const frameMs = options.frameMs ?? 190;
  const sequence: ChompLogoFrame[] = ["open"];
  for (let i = 0; i < cycles; i++) {
    sequence.push("chomp", "open");
  }

  const totalLines = renderChompBanner(subtitle, "open").split("\n").length;
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

  // Hide cursor during animation
  process.stdout.write("\x1b[?25l");
  try {
    for (let step = 0; step < sequence.length; step++) {
      const frame = sequence[step];
      if (step > 0) {
        // Move cursor up to top of banner
        process.stdout.write(`\x1b[${totalLines}A\r`);
      }
      const renderedLines = renderChompBanner(subtitle, frame).split("\n");
      for (const line of renderedLines) {
        process.stdout.write(`\x1b[2K${line}\n`);
      }
      if (step < sequence.length - 1) {
        await sleep(frameMs);
      }
    }
  } finally {
    // Always restore cursor visibility
    process.stdout.write("\x1b[?25h");
  }
}

// ---------------------------------------------------------------------------
// Workspace & Framework Detection + `chomp.config.json` Exclusions
// ---------------------------------------------------------------------------

export interface DetectedWorkspacePackage {
  name: string;
  relPath: string;
  absPath: string;
  frameworks: string[];
  currentlyExcluded: boolean;
}

export function detectFrameworksFromPackageJson(pkgJsonPath: string): string[] {
  return coreDetectFrameworksFromPackageJson(pkgJsonPath);
}

export function loadExcludeWorkspaces(repoRoot: string): string[] {
  const configPath = resolve(repoRoot, "chomp.config.json");
  if (!existsSync(configPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return Array.isArray(parsed.excludeWorkspaces)
      ? parsed.excludeWorkspaces.filter((x: unknown) => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

export function saveExcludeWorkspaces(
  repoRoot: string,
  excludeWorkspaces: string[],
): void {
  const configPath = resolve(repoRoot, "chomp.config.json");
  let existing: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      existing = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      existing = {};
    }
  }
  const updated = {
    ...existing,
    excludeWorkspaces,
  };
  writeFileSync(configPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
}

const FRONTEND_SCAFFOLD_DEPENDENCIES = new Set([
  "react",
  "react-dom",
  "preact",
  "next",
  "vue",
  "nuxt",
  "svelte",
  "@sveltejs/kit",
  "solid-js",
  "astro",
  "@remix-run/react",
  "react-router",
  "react-router-dom",
  "@angular/core",
  "lit",
  "tailwindcss",
  "styled-components",
  "@emotion/react",
  "@emotion/styled",
  "@stitches/react",
  "@vanilla-extract/css",
  "pixi.js",
]);

export interface ScaffoldDesignSystemResult {
  written: boolean;
  wouldWrite: boolean;
  alreadyConfigured: boolean;
  frontendPackages: string[];
  configRelPath: string | null;
}

/**
 * Scaffolds a starter `designSystem` configuration block when frontend packages are detected.
 * - Normal mode (`stealth: false`): merges `designSystem` into root `chomp.config.json`.
 * - Stealth mode (`stealth: true`): writes `.chomp/plugins/design-system/config.json` so tracked files remain 100% git-clean.
 * Never overwrites an existing `designSystem` configuration in either location.
 */
export function scaffoldDesignSystemConfig(
  repoRoot: string,
  options: {
    stealth?: boolean;
    dryRun?: boolean;
    excludeWorkspaces?: string[];
  } = {},
): ScaffoldDesignSystemResult {
  const stealth = Boolean(options.stealth);
  const dryRun = Boolean(options.dryRun);
  const rootConfigPath = resolve(repoRoot, "chomp.config.json");
  const stealthConfigPath = resolve(
    repoRoot,
    ".chomp",
    "plugins",
    "design-system",
    "config.json",
  );

  let rootParsed: Record<string, unknown> = {};
  if (existsSync(rootConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(rootConfigPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rootParsed = parsed as Record<string, unknown>;
      }
    } catch {
      rootParsed = {};
    }
  }

  if (rootParsed.designSystem && typeof rootParsed.designSystem === "object") {
    return {
      written: false,
      wouldWrite: false,
      alreadyConfigured: true,
      frontendPackages: [],
      configRelPath: "chomp.config.json",
    };
  }
  if (existsSync(stealthConfigPath)) {
    return {
      written: false,
      wouldWrite: false,
      alreadyConfigured: true,
      frontendPackages: [],
      configRelPath: ".chomp/plugins/design-system/config.json",
    };
  }

  const excludedSet = new Set(
    options.excludeWorkspaces ?? loadExcludeWorkspaces(repoRoot),
  );
  const packages = detectWorkspacePackages(repoRoot).filter(
    (p) =>
      !p.currentlyExcluded &&
      !excludedSet.has(p.name) &&
      !excludedSet.has(p.relPath),
  );

  const frontendPackages: string[] = [];
  for (const pkg of packages) {
    const pkgJsonPath = resolve(pkg.absPath, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      const allDeps = [
        ...Object.keys(pkgJson.dependencies ?? {}),
        ...Object.keys(pkgJson.devDependencies ?? {}),
        ...Object.keys(pkgJson.peerDependencies ?? {}),
      ];
      if (allDeps.some((d) => FRONTEND_SCAFFOLD_DEPENDENCIES.has(d))) {
        frontendPackages.push(pkg.name || pkg.relPath);
      }
    } catch {
      // Ignore unreadable package.json
    }
  }

  if (frontendPackages.length === 0) {
    return {
      written: false,
      wouldWrite: false,
      alreadyConfigured: false,
      frontendPackages: [],
      configRelPath: null,
    };
  }

  const designSystemBlock = {
    mode: "auto",
    scope: {
      packages: frontendPackages,
    },
    tokens: {
      sources: [] as string[],
    },
    baseline: {
      path: ".chomp/design-system-baseline.json",
    },
  };

  const configRelPath = stealth
    ? ".chomp/plugins/design-system/config.json"
    : "chomp.config.json";

  if (dryRun) {
    return {
      written: false,
      wouldWrite: true,
      alreadyConfigured: false,
      frontendPackages,
      configRelPath,
    };
  }

  if (stealth) {
    mkdirSync(dirname(stealthConfigPath), { recursive: true });
    writeFileSync(
      stealthConfigPath,
      JSON.stringify(designSystemBlock, null, 2) + "\n",
      "utf8",
    );
  } else {
    const updated = {
      ...rootParsed,
      designSystem: designSystemBlock,
    };
    writeFileSync(
      rootConfigPath,
      JSON.stringify(updated, null, 2) + "\n",
      "utf8",
    );
  }

  return {
    written: true,
    wouldWrite: false,
    alreadyConfigured: false,
    frontendPackages,
    configRelPath,
  };
}

export function detectWorkspacePackages(
  repoRoot: string,
): DetectedWorkspacePackage[] {
  const registry = buildWorkspaceRegistry(repoRoot);
  const existingExclusions = new Set(loadExcludeWorkspaces(repoRoot));
  const entries = Object.entries(registry);

  if (entries.length === 0) {
    const rootPkgJson = resolve(repoRoot, "package.json");
    let rootName = resolveRepoName(repoRoot);
    if (existsSync(rootPkgJson)) {
      try {
        const parsed = JSON.parse(readFileSync(rootPkgJson, "utf8"));
        if (parsed.name) rootName = parsed.name;
      } catch {
        // ignore
      }
    }
    return [
      {
        name: rootName,
        relPath: ".",
        absPath: repoRoot,
        frameworks: detectFrameworksFromPackageJson(rootPkgJson),
        currentlyExcluded: false,
      },
    ];
  }

  return entries
    .map(([name, absPath]) => {
      const relPath = relative(repoRoot, absPath).replace(/\\/g, "/") || ".";
      const shortName = name.replace(/^@[^/]+\//, "");
      const frameworks = detectFrameworksFromPackageJson(
        resolve(absPath, "package.json"),
      );
      const currentlyExcluded =
        existingExclusions.has(name) ||
        existingExclusions.has(relPath) ||
        existingExclusions.has(shortName);
      return {
        name,
        relPath,
        absPath,
        frameworks,
        currentlyExcluded,
      };
    })
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

// ---------------------------------------------------------------------------
// Structural Bite Report (Replaces 4,000-row console.table dump by default)
// ---------------------------------------------------------------------------

export function printFrameworkWarnings(
  warnings: readonly FrameworkCoverageWarning[],
): void {
  if (warnings.length === 0) return;
  console.log(
    `  ${ansi.amber("▲")} ${ansi.bold("Framework & Convention Accuracy Warnings")}`,
  );
  for (const w of warnings) {
    console.log(`    ${ansi.amber("•")} ${ansi.dim(`[${w.kind}]`)} ${w.message}`);
  }
  console.log("");
}

function readRegisteredLedgerShapeKeys(): Set<string> {
  const keys = new Set<string>();
  try {
    const ledgerPath = resolve(
      getChompMasterRoot(),
      "fixtures/research/pattern_ledger.db",
    );
    if (!existsSync(ledgerPath)) return keys;
    const db = new Database(ledgerPath, { readonly: true });
    try {
      const rows = db
        .prepare("SELECT shape_key FROM pattern_ledger WHERE shape_key IS NOT NULL")
        .all() as Array<{ shape_key: string | null }>;
      for (const r of rows) {
        if (r.shape_key) keys.add(r.shape_key);
      }
    } finally {
      db.close();
    }
  } catch {
    // Non-fatal if pattern_ledger.db does not exist or cannot be read
  }
  return keys;
}

/**
 * Surfaces a concise CLI hint when extraction detects unregistered knowable shape clusters
 * that are not yet tracked in `fixtures/research/pattern_ledger.db`.
 */
export function printUnregisteredShapeHint(
  graph: RepresentationGraph,
  repoName: string,
  darkFiles: readonly string[] = [],
): void {
  if (!hasPrivateResearchLedger()) return;
  const registeredShapeKeys = readRegisteredLedgerShapeKeys();
  const candidates = collectLedgerSignalCandidates(graph, {
    registeredShapeKeys,
    onlyKnowable: true,
    onlyActionableOrphans: true,
    darkFiles,
  });
  if (candidates.length === 0) return;

  const totalUnresolved = candidates.reduce((sum, c) => sum + c.unresolved, 0);
  const topPreview = candidates
    .slice(0, 3)
    .map((c) => `${c.shapeKey} (${c.unresolved})`)
    .join(", ");
  console.log(
    `  ${ansi.amber("◆")} ${ansi.bold(`${candidates.length} unregistered knowable shape cluster${candidates.length === 1 ? "" : "s"} found`)} ${ansi.dim(`(${totalUnresolved} unresolved: ${topPreview}${candidates.length > 3 ? `, +${candidates.length - 3} more` : ""})`)}`,
  );
  console.log(
    `    ${ansi.dim("Run")} ${ansi.cyan(`pnpm chomp-research ledger pattern measure --repo ${repoName} --ingest`)} ${ansi.dim("to sync into pattern_ledger.db")}\n`,
  );
}

export function computeQuickConnectivity(graph: RepresentationGraph): {
  connectivityRate: number;
  unresolvedCount: number;
} {
  const { connectivityRate, callResolutionCounts } = computeStructuralHealthMetrics(graph);
  const unresolvedCount =
    callResolutionCounts.provableCallCount - callResolutionCounts.resolvedCount;
  return { connectivityRate, unresolvedCount };
}

/**
 * Prints a clear, concise Polaris-style welcome message before workspace detection begins.
 */
export function printWelcomeMessage(repoName: string, isDryRun = false): void {
  console.log(
    `  ${ansi.bold("Welcome to Chomp!")} Let's set up the architecture graph for ${ansi.cyan(repoName)}.`,
  );
  console.log(
    `  ${ansi.dim("We'll scan your packages, set up automatic Git sync, and connect your AI coding agents.")}`,
  );
  if (isDryRun) {
    console.log(
      `  ${ansi.amber("⚡ Sandbox mode")} ${ansi.dim("— previewing setup without changing any files or databases.")}`,
    );
  }
  console.log("");
}

/**
 * Runs a paced, single-line thinking ticker directly underneath the opening Chomp logo
 * so the user has time to take in the brand mark while system discovery runs.
 */
export async function runDiscoveryTicker(
  repoName: string,
  customMessages?: string[],
): Promise<void> {
  if (!process.stdout.isTTY || process.env.NO_COLOR) {
    return;
  }

  const messages = customMessages ?? [
    `Checking package.json and TypeScript config in ${repoName}...`,
    "Detecting workspace packages and frameworks...",
    "Checking Git repository and AI agent settings...",
  ];
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  const stepMs = 680;
  const tickMs = 80;
  const ticksPerStep = Math.max(1, Math.round(stepMs / tickMs));
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

  process.stdout.write("\x1b[?25l");
  try {
    let spinIdx = 0;
    for (const msg of messages) {
      for (let t = 0; t < ticksPerStep; t++) {
        const frame = spinnerFrames[spinIdx % spinnerFrames.length];
        spinIdx++;
        process.stdout.write(
          `\r\x1b[2K  ${ansi.yellowBold(frame)} ${ansi.dim(msg)}`,
        );
        await sleep(tickMs);
      }
    }
    process.stdout.write("\r\x1b[2K");
  } finally {
    process.stdout.write("\x1b[?25h");
  }
}

function truncateCell(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text.padEnd(maxLen);
  return text.slice(0, Math.max(1, maxLen - 1)) + "…";
}

function padAnsiCell(str: string, targetCols: number): string {
  const clamped = truncateAnsiToCols(str, targetCols);
  const plainWidth = visualWidth(stripAnsi(clamped));
  return plainWidth >= targetCols
    ? clamped
    : clamped + " ".repeat(targetCols - plainWidth);
}

/**
 * Renders the detected repository & package configuration inside a structured
 * read-only box table constrained to <80 terminal columns.
 */
export function printDetectedWorkspaceTable(
  repoName: string,
  packages: DetectedWorkspacePackage[],
  vaultNotes: string[] = [],
  maxColsOverride?: number,
): void {
  const maxCols = resolveMaxTerminalCols(maxColsOverride);
  // Total line width = 2 (indent) + 1 (left border) + innerWidth + 1 (right border) = innerWidth + 4
  const innerWidth = Math.max(44, Math.min(74, maxCols - 4));
  const usableCols = innerWidth - 8; // 2 leading + 2 gap + 2 gap + 2 trailing
  const colPkg = Math.max(12, Math.min(20, Math.floor(usableCols * 0.31)));
  const colPath = Math.max(8, Math.min(14, Math.floor(usableCols * 0.22)));
  const colStack = Math.max(12, usableCols - colPkg - colPath);
  const footerContentWidth = innerWidth - 4;

  const rawTitle = ` Workspace Configuration · ${repoName} (${packages.length} package${packages.length === 1 ? "" : "s"}) `;
  const titlePlain =
    rawTitle.length > innerWidth - 3
      ? `${rawTitle.slice(0, Math.max(8, innerWidth - 5))}… `
      : rawTitle;
  const topDashCount = Math.max(1, innerWidth - titlePlain.length - 1);

  console.log(
    `  ${ansi.dim("┌─")}${ansi.bold(titlePlain)}${ansi.dim("─".repeat(topDashCount) + "┐")}`,
  );
  console.log(
    `  ${ansi.dim("│")}  ${ansi.dim("PACKAGE".padEnd(colPkg))}  ${ansi.dim("PATH".padEnd(colPath))}  ${ansi.dim("DETECTED STACK".padEnd(colStack))}  ${ansi.dim("│")}`,
  );
  console.log(`  ${ansi.dim("├" + "─".repeat(innerWidth) + "┤")}`);

  for (const pkg of packages) {
    const rawStack =
      pkg.frameworks.length > 0
        ? pkg.frameworks.join(", ")
        : "TypeScript / JS";
    const stackWithStatus = pkg.currentlyExcluded
      ? `${rawStack} (excluded)`
      : rawStack;

    const c1 = ansi.bold(truncateCell(pkg.name, colPkg));
    const c2 = ansi.dim(truncateCell(pkg.relPath, colPath));
    const c3 = pkg.currentlyExcluded
      ? ansi.amber(truncateCell(stackWithStatus, colStack))
      : pkg.frameworks.length > 0
        ? ansi.cyan(truncateCell(stackWithStatus, colStack))
        : ansi.dim(truncateCell(stackWithStatus, colStack));

    console.log(
      `  ${ansi.dim("│")}  ${c1}  ${c2}  ${c3}  ${ansi.dim("│")}`,
    );
  }

  console.log(`  ${ansi.dim("├" + "─".repeat(innerWidth) + "┤")}`);
  for (const note of vaultNotes) {
    console.log(
      `  ${ansi.dim("│")}  ${padAnsiCell(note, footerContentWidth)}  ${ansi.dim("│")}`,
    );
  }
  const tipText = ansi.dim(
    "ℹ Update package exclusions anytime in chomp.config.json",
  );
  console.log(
    `  ${ansi.dim("│")}  ${padAnsiCell(tipText, footerContentWidth)}  ${ansi.dim("│")}`,
  );
  console.log(`  ${ansi.dim("└" + "─".repeat(innerWidth) + "┘")}`);
}

export const LARGE_REPO_FILE_THRESHOLD = 150;
export const LARGE_REPO_PACKAGE_THRESHOLD = 6;

/**
 * Fast pre-flight file discovery (~5–15ms) matching `analyzeTarget`'s workspace exclusion rules.
 */
export function countAnalyzableFiles(
  targetPath: string,
  excludeWorkspaces: string[] = [],
): number {
  try {
    const resolvedTarget = resolve(targetPath);
    if (!existsSync(resolvedTarget)) return 0;
    const isFile = statSync(resolvedTarget).isFile();
    const actualRepoRoot = isFile ? dirname(resolvedTarget) : resolvedTarget;

    const rawRegistry = buildWorkspaceRegistry(actualRepoRoot);
    const excludedDirs: string[] = [];
    const excludedSet = new Set(
      excludeWorkspaces.map((w) => w.trim()).filter(Boolean),
    );

    for (const [pkgName, pkgPath] of Object.entries(rawRegistry)) {
      const relPkgPath = relative(actualRepoRoot, pkgPath).replace(/\\/g, "/");
      const shortName = pkgName.replace(/^@[^/]+\//, "");
      if (
        excludedSet.has(pkgName) ||
        excludedSet.has(relPkgPath) ||
        excludedSet.has(shortName)
      ) {
        excludedDirs.push(pkgPath);
      }
    }

    for (const rawExcl of excludedSet) {
      const candidate = resolve(actualRepoRoot, rawExcl);
      if (
        candidate !== actualRepoRoot &&
        existsSync(candidate) &&
        !excludedDirs.includes(candidate)
      ) {
        excludedDirs.push(candidate);
      }
    }

    const allFiles = collectFiles(resolvedTarget);
    if (excludedDirs.length === 0) return allFiles.length;
    return allFiles.filter(
      (filePath) =>
        !excludedDirs.some(
          (dir) => filePath === dir || filePath.startsWith(dir + sep),
        ),
    ).length;
  } catch {
    return 0;
  }
}

export function shouldShowLargeRepoScaleNotice(
  fileCount: number,
  packageCount: number,
): boolean {
  return (
    fileCount >= LARGE_REPO_FILE_THRESHOLD ||
    packageCount >= LARGE_REPO_PACKAGE_THRESHOLD
  );
}

export function formatLargeRepoScaleNotice(
  fileCount: number,
  packageCount: number,
  maxColsOverride?: number,
): string {
  const maxCols = resolveMaxTerminalCols(maxColsOverride);
  const pkgNoun = packageCount === 1 ? "package" : "packages";
  const fileNoun = fileCount === 1 ? "source file" : "source files";
  return truncateAnsiToCols(
    `  ${ansi.cyan("ℹ")} Scanning ${ansi.bold(fileCount.toLocaleString())} ${fileNoun} across ${ansi.bold(String(packageCount))} ${pkgNoun} ${ansi.dim("— large monorepos may take 30–60s...")}`,
    maxCols,
  );
}

function writeStdoutImmediate(payload: string): void {
  if (process.stdout.isTTY) {
    try {
      writeSync(1, payload);
      return;
    } catch {
      // Fall through to stream write when fd 1 is unavailable
    }
  }
  process.stdout.write(payload);
}

export interface ChompExtractionAnimationOptions<
  T extends { graph: RepresentationGraph; durationMs: number } = {
    graph: RepresentationGraph;
    durationMs: number;
  },
> {
  repoName: string;
  repoPath: string;
  targetPath?: string;
  preFlightFileCount?: number;
  dbPath: string;
  commitSha?: string;
  branchName?: string;
  excludeWorkspaces?: string[];
  isSandbox?: boolean;
  writeOutput?: (payload: string) => void;
  executeExtraction: (
    onProgress?: (statusText: string) => void,
  ) => Promise<T>;
}

function resolvePackageNameForNode(
  nodeId: string,
  nodeById: Map<string, RepresentationGraph["nodes"][number]>,
): string | undefined {
  let cursor = nodeById.get(nodeId);
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (cursor.entityType === "DEPLOYMENT_UNIT") {
      return cursor.name.replace(/^Deployment Unit:\s*/i, "").trim();
    }
    cursor = cursor.parentBoundaryId
      ? nodeById.get(cursor.parentBoundaryId)
      : undefined;
  }
  return undefined;
}

const LIVE_EXTRACTION_FRAME_HEIGHT = CHOMP_UNICODE_LOGO_LINES.length + 5;

function renderLiveExtractionFrameLines(
  frame: ChompLogoFrame,
  headerLine: string,
  metaLine: string,
  statusLine: string,
  maxCols: number,
): string[] {
  const sourceLines =
    frame === "chomp" ? CHOMP_CHOMPING_FRAME_LINES : CHOMP_UNICODE_LOGO_LINES;
  const logoLines = sourceLines.map((rawLine) => {
    const trimmed = rawLine.trimEnd();
    return trimmed.length > 0 ? ansi.yellow(trimmed) : "";
  });
  return [
    "",
    ...logoLines,
    "",
    truncateAnsiToCols(headerLine, maxCols),
    truncateAnsiToCols(metaLine, maxCols),
    truncateAnsiToCols(statusLine, maxCols),
  ];
}

function formatAnalysisTimestamp(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

export interface CompletedBiteSummaryInput {
  repoName: string;
  repoPath: string;
  dbPath: string;
  gitTag: string;
  fileCount: number;
  packagesToDisplay: DetectedWorkspacePackage[];
  graph: RepresentationGraph;
  durationMs: number;
  maxColsOverride?: number;
  timestamp?: string;
}

/**
 * Renders the settled open-mouth Chomp logo mark stacked vertically above the
 * package progress breakdown and Bite Report summary (<80 columns per line).
 */
export function renderCompletedBiteSummary(
  input: CompletedBiteSummaryInput,
): string {
  const {
    repoName,
    repoPath,
    dbPath,
    gitTag,
    fileCount,
    packagesToDisplay,
    graph,
    durationMs,
    maxColsOverride,
    timestamp = formatAnalysisTimestamp(),
  } = input;

  const maxCols = resolveMaxTerminalCols(maxColsOverride);
  const dividerWidth = Math.max(24, Math.min(72, maxCols - 4));
  const dividerLine = `  ${ansi.dim("─".repeat(dividerWidth))}`;

  const userNodes = graph.nodes.filter((n) => (n.scope ?? "USER") === "USER");
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const contracts = userNodes.filter((n) => n.type === "CONTRACT");
  const routesAndTools = contracts.filter((c) =>
    [
      "HTTP_ENDPOINT",
      "NEXTJS_PAGE",
      "NEXTJS_LAYOUT",
      "MCP_TOOL",
      "CLI_COMMAND",
      "GRAPHQL_RESOLVER",
      "EVENT_LISTENER",
    ].includes(c.entityType ?? ""),
  );
  const classes = userNodes.filter((n) => n.entityType === "CLASS");
  const openConnectors = userNodes.filter((n) => n.type === "OPEN_CONNECTOR");
  const { connectivityRate, unresolvedCount } = computeQuickConnectivity(graph);

  const contractsByPkgKey = new Map<string, number>();
  for (const c of contracts) {
    const unitName = resolvePackageNameForNode(c.id, nodeById);
    if (unitName) {
      contractsByPkgKey.set(
        unitName,
        (contractsByPkgKey.get(unitName) ?? 0) + 1,
      );
      const shortUnit = unitName.replace(/^@[^/]+\//, "");
      if (shortUnit !== unitName) {
        contractsByPkgKey.set(
          shortUnit,
          (contractsByPkgKey.get(shortUnit) ?? 0) + 1,
        );
      }
    }
  }

  const getPkgContractCount = (pkg: DetectedWorkspacePackage): number => {
    const shortName = pkg.name.replace(/^@[^/]+\//, "");
    const direct =
      contractsByPkgKey.get(pkg.name) ?? contractsByPkgKey.get(shortName);
    if (typeof direct === "number") return direct;
    if (packagesToDisplay.length === 1) return contracts.length;
    return 0;
  };

  const maxVisiblePackages =
    packagesToDisplay.length <= 5 ? packagesToDisplay.length : 4;
  const visiblePackages = packagesToDisplay.slice(0, maxVisiblePackages);
  const hiddenPackages = packagesToDisplay.slice(maxVisiblePackages);

  const completedPkgLines: string[] = visiblePackages.map((pkg) => {
    const count = getPkgContractCount(pkg);
    const fwHint =
      pkg.frameworks.length > 0
        ? ansi.dim(` [${pkg.frameworks.slice(0, 2).join(", ")}]`)
        : "";
    return truncateAnsiToCols(
      `  ${ansi.green("✓")} ${ansi.bold(pkg.name)}${fwHint} ${ansi.dim("—")} ${ansi.yellowBold(count.toLocaleString())} nodes`,
      maxCols,
    );
  });

  if (hiddenPackages.length > 0) {
    const extraContracts = hiddenPackages.reduce(
      (sum, p) => sum + getPkgContractCount(p),
      0,
    );
    completedPkgLines.push(
      truncateAnsiToCols(
        `  ${ansi.green("✓")} +${hiddenPackages.length} more package${hiddenPackages.length === 1 ? "" : "s"} ${ansi.dim("—")} ${ansi.yellowBold(extraContracts.toLocaleString())} nodes`,
        maxCols,
      ),
    );
  }

  const timeTag = ansi.dim(` in ${(durationMs / 1000).toFixed(2)}s`);
  const healthBadge =
    connectivityRate >= 80
      ? ansi.green(`● ${connectivityRate.toFixed(1)}% PASS`)
      : ansi.amber(`? ${connectivityRate.toFixed(1)}% WARN`);
  const shortDb = relative(repoPath, dbPath) || dbPath;

  const logoLines = CHOMP_UNICODE_LOGO_LINES.map((rawLine) => {
    const trimmed = rawLine.trimEnd();
    return trimmed.length > 0 ? ansi.yellow(trimmed) : "";
  });

  const metaParts: string[] = [`${ansi.dim("Branch:")} ${gitTag}`];
  if (fileCount > 0) {
    metaParts.push(ansi.dim(`${fileCount.toLocaleString()} files`));
  }
  metaParts.push(
    ansi.dim(
      `${packagesToDisplay.length} package${packagesToDisplay.length === 1 ? "" : "s"}`,
    ),
  );

  const summaryLines = [
    "",
    ...logoLines,
    "",
    truncateAnsiToCols(
      `  ${ansi.green("✓")} ${ansi.bold(`Chomped ${repoName}`)}${timeTag}`,
      maxCols,
    ),
    truncateAnsiToCols(`  ${metaParts.join(ansi.dim("  ·  "))}`, maxCols),
    dividerLine,
    ...completedPkgLines,
    dividerLine,
    truncateAnsiToCols(
      `  ${ansi.yellowBold("◆")} ${ansi.bold(contracts.length.toLocaleString())} nodes mapped ${ansi.dim(`(${routesAndTools.length} entry points · ${classes.length} classes · ${openConnectors.length} external calls)`)}`,
      maxCols,
    ),
    truncateAnsiToCols(
      `  ${ansi.yellowBold("◆")} ${ansi.bold(graph.edges.length.toLocaleString())} connections wired  ${ansi.dim("·")}  Coverage: ${healthBadge}${unresolvedCount > 0 ? ansi.dim(` (? ${unresolvedCount} unresolved)`) : ""}`,
      maxCols,
    ),
    truncateAnsiToCols(
      `  ${ansi.dim("Storage:")} ${ansi.cyan(shortDb)} ${ansi.dim(`(${timestamp})`)}`,
      maxCols,
    ),
    "",
  ];

  return summaryLines.join("\n");
}

/**
 * Runs the 2-frame Chomp mouth animation continuously during code analysis
 * using a fixed-height <80-column animated block (preventing terminal line-wrap cursor drift)
 * and settles onto a clean vertically stacked Bite Report summary.
 */
export async function runChompExtractionWithAnimation<
  T extends { graph: RepresentationGraph; durationMs: number } = {
    graph: RepresentationGraph;
    durationMs: number;
  },
>(opts: ChompExtractionAnimationOptions<T>): Promise<T> {
  const {
    repoName,
    repoPath,
    targetPath,
    preFlightFileCount,
    dbPath,
    commitSha,
    branchName,
    excludeWorkspaces = [],
    isSandbox = false,
    writeOutput,
    executeExtraction,
  } = opts;

  const emitOutput = writeOutput ?? writeStdoutImmediate;

  const excludedSet = new Set(excludeWorkspaces);
  const allPackages = detectWorkspacePackages(repoPath);
  const activePackages = allPackages.filter(
    (p) =>
      !excludedSet.has(p.name) &&
      !excludedSet.has(p.relPath) &&
      !excludedSet.has(p.name.replace(/^@[^/]+\//, "")),
  );
  const packagesToDisplay =
    activePackages.length > 0 ? activePackages : allPackages;

  const fileCount =
    typeof preFlightFileCount === "number"
      ? preFlightFileCount
      : countAnalyzableFiles(targetPath ?? repoPath, excludeWorkspaces);

  const gitTag = commitSha
    ? `${ansi.cyan(branchName ?? "detached")} ${ansi.dim(`(${commitSha.slice(0, 7)})`)}`
    : ansi.dim("untracked");

  const maxCols = resolveMaxTerminalCols();
  const isTTY = Boolean(!writeOutput && process.stdout.isTTY && !process.env.NO_COLOR);
  const frameMs = 200;
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  let hasRenderedLiveFrame = false;

  // Immediately print & flush expectations banner on large repositories before AST parsing starts
  if (shouldShowLargeRepoScaleNotice(fileCount, packagesToDisplay.length)) {
    emitOutput(
      `\n${formatLargeRepoScaleNotice(fileCount, packagesToDisplay.length, maxCols)}\n`,
    );
  }

  const headerLine = `  ${ansi.yellowBold("◆")} ${ansi.bold(`Chomping ${repoName}...`)}${isSandbox ? ansi.dim(" [sandbox in-memory]") : ""}`;
  const metaParts: string[] = [`${ansi.dim("Branch:")} ${gitTag}`];
  if (fileCount > 0) {
    metaParts.push(ansi.dim(`${fileCount.toLocaleString()} files`));
  }
  metaParts.push(
    ansi.dim(
      `${packagesToDisplay.length} package${packagesToDisplay.length === 1 ? "" : "s"}`,
    ),
  );
  const metaLine = `  ${metaParts.join(ansi.dim("  ·  "))}`;

  const formatStatusRow = (plainStatus: string): string =>
    `  ${ansi.yellowBold("▸")} ${plainStatus}`;

  const drawLiveFrame = (frame: ChompLogoFrame, statusText: string) => {
    if (!isTTY) return;
    const lines = renderLiveExtractionFrameLines(
      frame,
      headerLine,
      metaLine,
      formatStatusRow(statusText),
      maxCols,
    );
    const prefix = hasRenderedLiveFrame
      ? `\x1b[${LIVE_EXTRACTION_FRAME_HEIGHT}A\r`
      : "";
    const payload = prefix + lines.map((l) => `\x1b[2K${l}\n`).join("");
    writeStdoutImmediate(payload);
    hasRenderedLiveFrame = true;
  };

  if (isTTY) {
    writeStdoutImmediate("\x1b[?25l");
  }

  try {
    let worker: Worker | null = null;
    const animStartMs = Date.now();
    const initialStatusPlain =
      fileCount > 0
        ? `Scanning ${fileCount.toLocaleString()} source files across ${packagesToDisplay.length} package${packagesToDisplay.length === 1 ? "" : "s"}...`
        : `Analyzing ${packagesToDisplay[0]?.name ?? repoName}...`;

    if (isTTY) {
      drawLiveFrame("open", initialStatusPlain);

      const openLogoColored = renderLiveExtractionFrameLines(
        "open",
        headerLine,
        metaLine,
        "",
        maxCols,
      ).slice(0, CHOMP_UNICODE_LOGO_LINES.length + 2);
      const chompLogoColored = renderLiveExtractionFrameLines(
        "chomp",
        headerLine,
        metaLine,
        "",
        maxCols,
      ).slice(0, CHOMP_UNICODE_LOGO_LINES.length + 2);
      const clampedHeader = truncateAnsiToCols(headerLine, maxCols);
      const clampedMeta = truncateAnsiToCols(metaLine, maxCols);
      const bulletPrefix = isColorEnabled
        ? "  \x1b[1m\x1b[38;2;250;206;29m▸\x1b[0m "
        : "  ▸ ";

      try {
        worker = new Worker(
          `
          const fs = require("node:fs");
          const { parentPort, workerData } = require("node:worker_threads");
          const {
            openTopLines,
            chompTopLines,
            clampedHeader,
            clampedMeta,
            bulletPrefix,
            initialStatus,
            lineCount,
            maxCols,
            intervalMs,
            dimStart,
            dimEnd,
          } = workerData;

          let statusText = initialStatus;
          let step = 0;
          const startedAt = Date.now();

          if (parentPort) {
            parentPort.on("message", (msg) => {
              if (msg && typeof msg.status === "string" && msg.status.length > 0) {
                statusText = msg.status;
              }
            });
          }

          function clampPlain(s, limit) {
            if (s.length <= limit) return s;
            return s.slice(0, Math.max(1, limit - 1)) + "…";
          }

          setInterval(() => {
            try {
              const topLines = step % 2 === 0 ? chompTopLines : openTopLines;
              step++;
              const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
              const timerSuffix = elapsedSec >= 1 ? " (" + elapsedSec + "s)" : "";
              const availCols = Math.max(12, maxCols - 4 - timerSuffix.length);
              const body = clampPlain(statusText, availCols);
              const statusRow =
                bulletPrefix +
                body +
                (timerSuffix ? dimStart + timerSuffix + dimEnd : "");
              const allLines = [
                ...topLines,
                clampedHeader,
                clampedMeta,
                statusRow,
              ];
              const payload =
                "\\x1b[" +
                lineCount +
                "A\\r" +
                allLines.map((l) => "\\x1b[2K" + l + "\\n").join("");
              fs.writeSync(1, payload);
            } catch {}
          }, intervalMs);
          `,
          {
            eval: true,
            workerData: {
              openTopLines: openLogoColored,
              chompTopLines: chompLogoColored,
              clampedHeader,
              clampedMeta,
              bulletPrefix,
              initialStatus: initialStatusPlain,
              lineCount: LIVE_EXTRACTION_FRAME_HEIGHT,
              maxCols,
              intervalMs: frameMs,
              dimStart: isColorEnabled ? "\x1b[2m" : "",
              dimEnd: isColorEnabled ? "\x1b[0m" : "",
            },
          },
        );
      } catch {
        worker = null;
      }

      // Yield briefly so terminal stdout and worker thread initialize before synchronous AST parsing starts
      await sleep(15);
    } else if (shouldShowLargeRepoScaleNotice(fileCount, packagesToDisplay.length)) {
      // Allow piped/non-TTY stdout buffer to flush before synchronous AST work begins
      await sleep(5);
    }

    const onProgress = (nextStatus: string) => {
      if (worker) {
        try {
          worker.postMessage({ status: nextStatus });
        } catch {
          // ignore
        }
      }
    };

    let extractRes: T;
    try {
      extractRes = await executeExtraction(onProgress);
    } finally {
      if (worker) {
        try {
          await worker.terminate();
        } catch {
          // ignore
        }
      }
    }

    const { graph, durationMs } = extractRes;

    if (isTTY) {
      // Ensure quick extractions still play a crisp 2-chomp animation on the fixed-height block
      const elapsedDuringExtract = Date.now() - animStartMs;
      const minTotalAnimMs = frameMs * 3;
      if (elapsedDuringExtract < minTotalAnimMs) {
        const quickSteps: ChompLogoFrame[] = ["chomp", "open", "chomp"];
        for (const frame of quickSteps) {
          drawLiveFrame(
            frame,
            `Wiring ${graph.edges.length.toLocaleString()} structural relationships...`,
          );
          await sleep(140);
        }
      }
    }

    const summaryOutput = renderCompletedBiteSummary({
      repoName,
      repoPath,
      dbPath,
      gitTag,
      fileCount,
      packagesToDisplay,
      graph,
      durationMs,
      maxColsOverride: maxCols,
    });

    if (isTTY && hasRenderedLiveFrame) {
      emitOutput(
        `\x1b[${LIVE_EXTRACTION_FRAME_HEIGHT}A\r\x1b[J${summaryOutput}\n`,
      );
    } else if (writeOutput) {
      writeOutput(`${summaryOutput}\n`);
    } else {
      console.log(summaryOutput);
    }

    const coverage = auditFrameworkCoverage(repoPath, graph, excludeWorkspaces);
    if (coverage.warnings.length > 0) {
      printFrameworkWarnings(coverage.warnings);
    }
    printUnregisteredShapeHint(graph, repoName, coverage.darkFiles);

    return extractRes;
  } finally {
    if (isTTY) {
      writeStdoutImmediate("\x1b[?25h");
    }
  }
}

// ---------------------------------------------------------------------------
// Interactive Terminal Prompts (Confirm & Multi-Select with Arrow Keys)
// ---------------------------------------------------------------------------

export async function confirmPrompt(
  question: string,
  defaultYes = true,
  description?: string,
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return defaultYes;
  }
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  if (description) {
    console.log(`  ${ansi.yellowBold("?")} ${ansi.bold(question)}`);
    for (const line of description.split("\n")) {
      console.log(`    ${ansi.dim(line)}`);
    }
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const promptLine = description
    ? `    ${ansi.yellowBold("❯")} ${ansi.dim(hint)} `
    : `  ${ansi.yellowBold("?")} ${ansi.bold(question)} ${ansi.dim(hint)} `;

  return new Promise<boolean>((resolvePromise) => {
    rl.question(
      promptLine,
      (answer) => {
        rl.close();
        const trimmed = answer.trim().toLowerCase();
        if (!trimmed) {
          resolvePromise(defaultYes);
        } else if (trimmed === "y" || trimmed === "yes") {
          resolvePromise(true);
        } else if (trimmed === "n" || trimmed === "no") {
          resolvePromise(false);
        } else {
          resolvePromise(defaultYes);
        }
      },
    );
  });
}

export interface MultiSelectOption<T = string> {
  value: T;
  label: string;
  hint?: string;
  selected: boolean;
}

/**
 * Interactive multi-select checklist in the terminal.
 * Supports Up/Down arrows (or j/k), Space to toggle, 'a' to toggle all, and Enter to confirm.
 * Gracefully falls back to comma-separated numbers if raw mode is unavailable.
 */
export async function multiSelectPrompt<T = string>(
  title: string,
  subtitle: string,
  options: MultiSelectOption<T>[],
): Promise<T[]> {
  if (
    options.length === 0 ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    typeof process.stdin.setRawMode !== "function"
  ) {
    return options.filter((o) => o.selected).map((o) => o.value);
  }

  return new Promise<T[]>((resolvePromise) => {
    const items = options.map((o) => ({ ...o }));
    let cursor = 0;
    let renderedLineCount = 0;

    const render = () => {
      if (renderedLineCount > 0) {
        process.stdout.write(`\x1b[${renderedLineCount}A\x1b[J`);
      }
      const lines: string[] = [];
      lines.push(`  ${ansi.yellowBold("?")} ${ansi.bold(title)}`);
      lines.push(`    ${ansi.dim(subtitle)}`);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const isCurrent = i === cursor;
        const pointer = isCurrent ? ansi.yellowBold("❯") : " ";
        const check = item.selected
          ? ansi.green("◉")
          : ansi.dim("◯");
        const labelText = isCurrent ? ansi.bold(item.label) : item.label;
        const hintText = item.hint ? `  ${ansi.dim(item.hint)}` : "";
        lines.push(`    ${pointer} ${check} ${labelText}${hintText}`);
      }
      process.stdout.write(lines.join("\n") + "\n");
      renderedLineCount = lines.length;
    };

    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
      process.stdin.pause();
      process.stdout.write("\x1b[?25h");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString("utf8");

      // Ctrl+C
      if (key === "\u0003") {
        cleanup();
        process.exit(130);
      }

      // Enter
      if (key === "\r" || key === "\n") {
        cleanup();
        resolvePromise(items.filter((i) => i.selected).map((i) => i.value));
        return;
      }

      // Space
      if (key === " ") {
        items[cursor].selected = !items[cursor].selected;
        render();
        return;
      }

      // Toggle all ('a')
      if (key === "a" || key === "A") {
        const allSelected = items.every((i) => i.selected);
        for (const item of items) {
          item.selected = !allSelected;
        }
        render();
        return;
      }

      // Up arrow or 'k'
      if (key === "\u001b[A" || key === "k") {
        cursor = (cursor - 1 + items.length) % items.length;
        render();
        return;
      }

      // Down arrow or 'j'
      if (key === "\u001b[B" || key === "j") {
        cursor = (cursor + 1) % items.length;
        render();
        return;
      }
    };

    process.stdout.write("\x1b[?25l");
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onData);
    render();
  });
}

// ---------------------------------------------------------------------------
// Cross-Platform Browser Opener
// ---------------------------------------------------------------------------

export function openBrowserUrl(url: string): void {
  try {
    const platform = process.platform;
    let child;
    if (platform === "darwin") {
      child = spawn("open", [url], { stdio: "ignore", detached: true });
    } else if (platform === "win32") {
      child = spawn("cmd", ["/c", "start", "", url], {
        stdio: "ignore",
        detached: true,
      });
    } else {
      child = spawn("xdg-open", [url], {
        stdio: "ignore",
        detached: true,
      });
    }
    child.on("error", () => {
      // Non-fatal in headless Linux / SSH / Docker / WSL environments without xdg-open
    });
    child.unref();
  } catch {
    // Non-fatal if browser opener is unavailable
  }
}
