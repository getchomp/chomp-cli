import { Command } from "commander";
import { CORE_EXTRACTOR_VERSION, analyzeTarget } from "@getchomp/core";
import { execSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import {
  ansi,
  confirmPrompt,
  detectWorkspacePackages,
  loadExcludeWorkspaces,
  multiSelectPrompt,
  playChompBannerAnimation,
  printChompBanner,
  printDetectedWorkspaceTable,
  printWelcomeMessage,
  runChompExtractionWithAnimation,
  runDiscoveryTicker,
  saveExcludeWorkspaces,
  scaffoldDesignSystemConfig,
} from "../utils/branding.js";
import { getGitInfo, resolveRepoName } from "../utils/git.js";
import {
  ensureGitExcludeHasChomp,
  getChompMasterRoot,
  installGlobalChompShims,
  isChompMasterMonorepo,
  resolveGlobalChompBinary,
  setActiveChompTarget,
} from "../utils/masterContext.js";
import { runAnalyze } from "./analyze.js";
import { startUiServer } from "./ui.js";

export const HARNESS_TEXT =
  `
# --- BEGIN CHOMP HARNESS ---
You are working in a Chomp-enabled workspace. Use the live codebase map first instead of guessing structure with grep or blind file scans:
1. Resolve target node IDs BEFORE reading source files by batching terms into a single chomp_get_nodes call using search_terms: [...] (or file_paths: [...] / packageName) instead of firing many single-term lookups. For frontend CSS, Tailwind, or React UI edits, call chomp_audit_design_system in parallel during initial discovery. Use chomp_manage_stories when asked for an architectural walkthrough or to create/update Guided flows (.chomp/stories.json, git-ignored by default), and chomp_plan_architecture when scaffolding planned packages or @chomp-planned stubs on a plan/<slug> branch, starting feat/<slug> implementation, and graduating stubs once implemented.
2. Call chomp_get_blast_radius BEFORE modifying a function, class, or route to check upstream callers, downstream dependencies, and input/output types, and use chomp_get_edges to trace call paths.
3. Align new code with canonical workspace boundaries and shared packages (use chomp_get_conventions when unsure, and chomp_local_shims to add Bridges for dynamic or dependency-injected calls).
4. After finishing edits, call chomp_get_diff ONCE as your unified post-edit gate (it evaluates deterministic invariants across architecturalGate and designSystemGate, and surfaces contextual heuristics under non-blocking advisories). If gateStatus is "PASS", STOP IMMEDIATELY—do NOT call chomp_check_boundaries, chomp_find_redundancies, or chomp_diff_design_system separately. Only call those drill-down tools (with only_new: true) when chomp_get_diff reports "WARN" and you need details to fix a newly introduced regression; never chase pre-existing or non-blocking advisories.
5. NEVER game gates by degrading code quality: never strip ARIA roles or accessibility attributes (e.g. role="button", role="status"), never replace semantic HTML (e.g. <dl>) with generic <div>s, and never rename duplicate helpers instead of deduplicating shared logic solely to silence a check. When an intentional exception is required, document an auditable waiver via // @chomp-allow <rule>: <reason> (or {/* @chomp-allow <rule>: <reason> */} in JSX, or chomp.config.json#allow).
# --- END CHOMP HARNESS ---
`.trim() + "\n";

export const CHOMP_HOOK_BLOCK =
  `
# --- BEGIN CHOMP HOOK ---
# Automatically keep .chomp/graph.db in sync after git operations (non-blocking)
if [ -x "$HOME/.local/bin/chomp" ]; then
  "$HOME/.local/bin/chomp" analyze . --quiet >/dev/null 2>&1 || true
elif command -v chomp >/dev/null 2>&1; then
  chomp analyze . --quiet >/dev/null 2>&1 || true
elif command -v pnpm >/dev/null 2>&1 && grep -q '"chomp":' package.json 2>/dev/null; then
  pnpm chomp analyze . --quiet >/dev/null 2>&1 || true
else
  npx --no-install @getchomp/cli analyze . --quiet >/dev/null 2>&1 || true
fi
# --- END CHOMP HOOK ---
`.trim() + "\n";

const GIT_HOOK_NAMES = ["post-commit", "post-merge", "post-checkout"] as const;

function ensureGitignoreHasChomp(repoRoot: string): boolean {
  const gitignorePath = resolve(repoRoot, ".gitignore");
  if (existsSync(gitignorePath)) {
    const content = readFileSync(gitignorePath, "utf8");
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    if (
      lines.includes(".chomp") ||
      lines.includes(".chomp/") ||
      lines.includes("/.chomp") ||
      lines.includes("/.chomp/")
    ) {
      return false;
    }
    const sep = content.endsWith("\n") || content.length === 0 ? "" : "\n";
    writeFileSync(
      gitignorePath,
      `${content}${sep}\n# --- BEGIN CHOMP IGNORE ---\n.chomp/\n# --- END CHOMP IGNORE ---\n`,
      "utf8",
    );
    return true;
  } else {
    writeFileSync(
      gitignorePath,
      `# --- BEGIN CHOMP IGNORE ---\n.chomp/\n# --- END CHOMP IGNORE ---\n`,
      "utf8",
    );
    return true;
  }
}

export function installGitHooks(repoRoot: string): {
  mode: "husky" | "git-hooks" | "none";
  files: string[];
} {
  const huskyDir = resolve(repoRoot, ".husky");
  const gitHooksDir = resolve(repoRoot, ".git", "hooks");

  const useHusky = existsSync(huskyDir);
  const targetDir = useHusky
    ? huskyDir
    : existsSync(resolve(repoRoot, ".git"))
      ? gitHooksDir
      : null;

  if (!targetDir) {
    return { mode: "none", files: [] };
  }

  if (!existsSync(targetDir)) {
    try {
      mkdirSync(targetDir, { recursive: true });
    } catch {
      return { mode: "none", files: [] };
    }
  }

  // If a legacy .husky/pre-commit had a bare `pnpm chomp analyze .`, remove that line
  // so commits are never slowed down or spammed by pre-commit extraction.
  const legacyPreCommit = resolve(targetDir, "pre-commit");
  if (existsSync(legacyPreCommit)) {
    try {
      const rawPre = readFileSync(legacyPreCommit, "utf8");
      const cleanedLines = rawPre
        .split(/\r?\n/)
        .filter((line) => !/^\s*(pnpm|npx)\s+chomp\s+analyze\b/.test(line));
      const cleaned = cleanedLines.join("\n").trim();
      if (cleaned !== rawPre.trim()) {
        if (!cleaned || cleaned === "#!/bin/sh" || cleaned === "#!/usr/bin/env sh") {
          unlinkSync(legacyPreCommit);
        } else {
          writeFileSync(legacyPreCommit, cleaned + "\n", "utf8");
        }
      }
    } catch {
      // ignore if hook dir is write-protected
    }
  }

  const updatedFiles: string[] = [];
  const hookBlockRegex =
    /# --- BEGIN CHOMP HOOK ---\r?\n[\s\S]*?# --- END CHOMP HOOK ---\r?\n?/;
  for (const hookName of GIT_HOOK_NAMES) {
    const hookPath = resolve(targetDir, hookName);
    let content = existsSync(hookPath) ? readFileSync(hookPath, "utf8") : "";
    try {
      if (!content.includes("# --- BEGIN CHOMP HOOK ---")) {
        const prefix =
          content.trim().length > 0
            ? content.trimEnd() + "\n\n"
            : useHusky
              ? ""
              : "#!/bin/sh\n\n";
        writeFileSync(hookPath, prefix + CHOMP_HOOK_BLOCK, "utf8");
        try {
          chmodSync(hookPath, 0o755);
        } catch {
          // ignore chmod errors on Windows
        }
        updatedFiles.push(useHusky ? `.husky/${hookName}` : `.git/hooks/${hookName}`);
      } else if (!content.includes("$HOME/.local/bin/chomp")) {
        const upgraded = content.replace(hookBlockRegex, CHOMP_HOOK_BLOCK);
        writeFileSync(hookPath, upgraded, "utf8");
        try {
          chmodSync(hookPath, 0o755);
        } catch {
          // ignore chmod errors on Windows
        }
        updatedFiles.push(useHusky ? `.husky/${hookName}` : `.git/hooks/${hookName}`);
      }
    } catch {
      // ignore EPERM if running inside a write-protected sandbox
    }
  }

  return {
    mode: useHusky ? "husky" : "git-hooks",
    files: updatedFiles,
  };
}

export const KIRO_AUTO_APPROVE_TOOLS = [
  "chomp_get_nodes",
  "chomp_get_edges",
  "chomp_get_diff",
  "chomp_manage_stories",
  "chomp_plan_architecture",
  "chomp_audit_health",
  "chomp_find_redundancies",
  "chomp_check_boundaries",
  "chomp_get_blast_radius",
  "chomp_get_conventions",
  "chomp_audit_design_system",
  "chomp_diff_design_system",
] as const;

export const KIRO_SPEC_STEERING_TEXT =
  `
# --- BEGIN CHOMP SPEC HARNESS ---
When authoring or executing Kiro specs under \`.kiro/specs/<slug>/\`, keep the Chomp codebase map synchronized with the spec lifecycle:
1. **Discovery Before Design (\`requirements.md\` / \`design.md\`):** Before proposing new interfaces or packages, call \`chomp_get_nodes\` (\`search_terms\` / \`packageName\`), \`chomp_get_edges\`, and \`chomp_get_conventions\` (plus \`chomp_get_blast_radius\` on existing functions or routes you plan to modify) so \`design.md\` aligns with real package boundaries and port types.
2. **Scaffold Visual Blueprint on \`plan/<slug>\` (\`design.md\`):** Once \`design.md\` defines the planned packages, exported functions/classes/routes, parameter/return types, and cross-package calls—and BEFORE writing implementation code—call \`chomp_plan_architecture\` with \`action: "scaffold"\` and \`slug: "<slug>"\`. This creates/switches to \`plan/<slug>\`, links \`.kiro/specs/<slug>/requirements.md\` via \`@spec\` and \`package.json#chomp.spec\`, writes \`tsc\`-valid \`@chomp-planned\` stubs with typed Ports and call wires, and seeds a Guided flow so the user can review the architecture visually on the map.
3. **Structure \`tasks.md\` Around Plan -> Implementation:** Include \`chomp_plan_architecture({ action: "start", slug: "<slug>" })\` (branching \`feat/<slug>\` from \`plan/<slug>\`) at the start of implementation in \`tasks.md\`, and include \`chomp_plan_architecture({ action: "graduate" })\` + \`chomp_get_diff\` verification as tasks are completed.
4. **Execute & Graduate on \`feat/<slug>\` (\`tasks.md\`):** When executing tasks from \`tasks.md\`, ensure you are on \`feat/<slug>\` via \`chomp_plan_architecture({ action: "start", slug: "<slug>" })\` so Chomp's Branch Picker can compare Plan (\`plan/<slug>\`) vs. Reality (\`feat/<slug>\`). Replace stub bodies with real implementations, call \`chomp_plan_architecture({ action: "graduate" })\` (\`@spec\` links remain intact), and call \`chomp_get_diff\` once at the end to confirm \`gateStatus: "PASS"\`.
# --- END CHOMP SPEC HARNESS ---
`.trim() + "\n";

export const KIRO_STEALTH_EXCLUDE_ENTRIES = [
  ".kiro/settings/mcp.json",
  ".kiro/steering/chomp-architecture.md",
  ".kiro/steering/chomp-specs.md",
  ".kiro/hooks/chomp-sync.kiro.hook",
  ".kiro/powers/chomp/",
] as const;

export interface AgentIntegrationSpec {
  id: "cursor" | "claude" | "antigravity" | "windsurf" | "kiro";
  label: string;
  hint: string;
  detected: boolean;
  ruleFile: string;
  mcpConfigPath?: string;
}

export function detectAgentIntegrations(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentIntegrationSpec[] {
  const cursorDir = resolve(repoRoot, ".cursor");
  const cursorRules = resolve(repoRoot, ".cursorrules");
  const claudeMd = resolve(repoRoot, "CLAUDE.md");
  const claudeMcp = resolve(repoRoot, ".mcp.json");
  const agentsMd = resolve(repoRoot, "AGENTS.md");
  const windsurfRules = resolve(repoRoot, ".windsurfrules");
  const kiroDir = resolve(repoRoot, ".kiro");
  const agyWorkspaceDir = resolve(repoRoot, ".agents");
  const agyWorkspaceMcp = resolve(agyWorkspaceDir, "mcp_config.json");

  const cursorDetected = existsSync(cursorDir) || existsSync(cursorRules);
  const claudeDetected = existsSync(claudeMd) || existsSync(claudeMcp);
  const agyDetected =
    existsSync(agentsMd) ||
    existsSync(agyWorkspaceDir) ||
    existsSync(resolve(homedir(), ".gemini", "antigravity")) ||
    existsSync(resolve(homedir(), ".gemini", "antigravity-cli")) ||
    existsSync(resolve(homedir(), ".gemini", "config"));
  const windsurfDetected = existsSync(windsurfRules);
  const kiroDetected =
    existsSync(kiroDir) ||
    Boolean(env.KIRO_PID) ||
    Boolean(env.TERM_PROGRAM?.toLowerCase().includes("kiro"));

  const anyDetected =
    cursorDetected ||
    claudeDetected ||
    agyDetected ||
    windsurfDetected ||
    kiroDetected;

  return [
    {
      id: "cursor",
      label: "Cursor",
      hint: ".cursor/mcp.json + .cursorrules",
      detected: cursorDetected || !anyDetected,
      ruleFile: ".cursorrules",
      mcpConfigPath: resolve(repoRoot, ".cursor", "mcp.json"),
    },
    {
      id: "kiro",
      label: "Kiro",
      hint: ".kiro/settings/mcp.json + steering + hook + power",
      detected: kiroDetected,
      ruleFile: ".kiro/steering/chomp-architecture.md",
      mcpConfigPath: resolve(repoRoot, ".kiro", "settings", "mcp.json"),
    },
    {
      id: "claude",
      label: "Claude Code",
      hint: ".mcp.json + CLAUDE.md",
      detected: claudeDetected,
      ruleFile: "CLAUDE.md",
      mcpConfigPath: claudeMcp,
    },
    {
      id: "antigravity",
      label: "Antigravity (`agy` CLI & IDE)",
      hint: ".agents/mcp_config.json + AGENTS.md",
      detected: agyDetected || !anyDetected,
      ruleFile: "AGENTS.md",
      mcpConfigPath: agyWorkspaceMcp,
    },
    {
      id: "windsurf",
      label: "Windsurf",
      hint: ".windsurfrules",
      detected: windsurfDetected,
      ruleFile: ".windsurfrules",
    },
  ];
}

function buildChompMcpServerEntry(
  repoRoot: string,
  options?: { kiro?: boolean },
): Record<string, unknown> {
  const masterRoot = getChompMasterRoot();
  const inMasterMonorepo = isChompMasterMonorepo(masterRoot);
  const globalChompBin = resolveGlobalChompBinary();
  const masterTsx = [
    resolve(masterRoot, "packages/db/node_modules/.bin/tsx"),
    resolve(masterRoot, "packages/cli/node_modules/.bin/tsx"),
    resolve(masterRoot, "node_modules/.bin/tsx"),
  ].find((p) => existsSync(p));
  const masterCliEntry = resolve(masterRoot, "packages/cli/src/index.ts");

  let baseEntry: { command: string; args: string[] };
  if (globalChompBin) {
    baseEntry = {
      command: globalChompBin,
      args: ["mcp", repoRoot],
    };
  } else if (inMasterMonorepo && masterTsx && existsSync(masterCliEntry)) {
    baseEntry = {
      command: masterTsx,
      args: [masterCliEntry, "mcp", repoRoot],
    };
  } else {
    baseEntry = {
      command: "npx",
      args: ["-y", "@getchomp/cli", "mcp", repoRoot],
    };
  }

  if (options?.kiro) {
    return {
      ...baseEntry,
      disabled: false,
      autoApprove: [...KIRO_AUTO_APPROVE_TOOLS],
    };
  }
  return baseEntry;
}

export function upsertMcpServerConfig(
  mcpJsonPath: string,
  repoRoot: string,
  options?: { kiro?: boolean },
): boolean {
  try {
    let rootObj: Record<string, any> = {};
    if (existsSync(mcpJsonPath)) {
      try {
        rootObj = JSON.parse(readFileSync(mcpJsonPath, "utf8"));
      } catch {
        return false;
      }
    }
    if (!rootObj.mcpServers || typeof rootObj.mcpServers !== "object") {
      rootObj.mcpServers = {};
    }
    // Preserve existing custom chomp-server command/args if already present,
    // while upgrading unpinned legacy `["mcp"]` args to pin `repoRoot` and keeping Kiro's autoApprove synchronized.
    if (rootObj.mcpServers["chomp-server"]) {
      if (
        typeof rootObj.mcpServers["chomp-server"] === "object" &&
        rootObj.mcpServers["chomp-server"] !== null
      ) {
        const existingServer = rootObj.mcpServers["chomp-server"] as Record<
          string,
          unknown
        >;
        let updatedExisting = false;
        if (
          Array.isArray(existingServer.args) &&
          existingServer.args.length > 0 &&
          existingServer.args[existingServer.args.length - 1] === "mcp"
        ) {
          existingServer.args = [...existingServer.args, repoRoot];
          updatedExisting = true;
        }
        if (options?.kiro) {
          const rawApprove = Array.isArray(existingServer.autoApprove)
            ? existingServer.autoApprove
            : null;
          const prevApprove = rawApprove
            ? rawApprove.filter(
                (t): t is string =>
                  typeof t === "string" && t !== "chomp_create_view",
              )
            : [];
          const mergedApprove = [
            ...new Set([...prevApprove, ...KIRO_AUTO_APPROVE_TOOLS]),
          ];
          const approveChanged =
            !rawApprove ||
            mergedApprove.length !== rawApprove.length ||
            mergedApprove.some((t, i) => rawApprove[i] !== t);
          if (approveChanged) {
            existingServer.autoApprove = mergedApprove;
            updatedExisting = true;
          }
        }
        if (updatedExisting) {
          writeFileSync(
            mcpJsonPath,
            JSON.stringify(rootObj, null, 2) + "\n",
            "utf8",
          );
          return true;
        }
      }
      return false;
    }

    rootObj.mcpServers["chomp-server"] = buildChompMcpServerEntry(
      repoRoot,
      options,
    );

    const parentDir = dirname(mcpJsonPath);
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }
    writeFileSync(mcpJsonPath, JSON.stringify(rootObj, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

export function installKiroIntegration(
  repoRoot: string,
  options?: { stealth?: boolean },
): {
  mcpUpdated: boolean;
  steeringUpdated: boolean;
  specSteeringUpdated: boolean;
  hookUpdated: boolean;
  powerUpdated: boolean;
} {
  const isStealth = Boolean(options?.stealth);
  const mcpPath = resolve(repoRoot, ".kiro", "settings", "mcp.json");
  const hadExistingMcpFile = existsSync(mcpPath);
  const mcpUpdated = upsertMcpServerConfig(mcpPath, repoRoot, { kiro: true });

  // 1. .kiro/steering/chomp-architecture.md with `inclusion: always` frontmatter
  const steeringPath = resolve(
    repoRoot,
    ".kiro",
    "steering",
    "chomp-architecture.md",
  );
  mkdirSync(dirname(steeringPath), { recursive: true });
  let steeringUpdated = false;
  const existingSteering = existsSync(steeringPath)
    ? readFileSync(steeringPath, "utf8")
    : "";
  const harnessBlockRe =
    /# --- BEGIN CHOMP HARNESS ---[\s\S]*?# --- END CHOMP HARNESS ---\n?/;
  if (!existingSteering.includes("# --- BEGIN CHOMP HARNESS ---")) {
    if (existingSteering.trim().length > 0) {
      writeFileSync(
        steeringPath,
        `${existingSteering.trimEnd()}\n\n${HARNESS_TEXT}`,
        "utf8",
      );
    } else {
      const steeringDoc =
        [
          "---",
          "inclusion: always",
          "---",
          "",
          "# Chomp Architecture & Structural Navigation",
          "",
          HARNESS_TEXT.trimEnd(),
        ].join("\n") + "\n";
      writeFileSync(steeringPath, steeringDoc, "utf8");
    }
    steeringUpdated = true;
  } else {
    const upgradedSteering = existingSteering.replace(
      harnessBlockRe,
      HARNESS_TEXT,
    );
    if (upgradedSteering !== existingSteering) {
      writeFileSync(steeringPath, upgradedSteering, "utf8");
      steeringUpdated = true;
    }
  }

  // 1b. .kiro/steering/chomp-specs.md with `inclusion: fileMatch` on `.kiro/specs/**`
  const specSteeringPath = resolve(
    repoRoot,
    ".kiro",
    "steering",
    "chomp-specs.md",
  );
  let specSteeringUpdated = false;
  const existingSpecSteering = existsSync(specSteeringPath)
    ? readFileSync(specSteeringPath, "utf8")
    : "";
  const specHarnessBlockRe =
    /# --- BEGIN CHOMP SPEC HARNESS ---[\s\S]*?# --- END CHOMP SPEC HARNESS ---\n?/;
  if (!existingSpecSteering.includes("# --- BEGIN CHOMP SPEC HARNESS ---")) {
    if (existingSpecSteering.trim().length > 0) {
      writeFileSync(
        specSteeringPath,
        `${existingSpecSteering.trimEnd()}\n\n${KIRO_SPEC_STEERING_TEXT}`,
        "utf8",
      );
    } else {
      const specSteeringDoc =
        [
          "---",
          "inclusion: fileMatch",
          'fileMatchPattern: ".kiro/specs/**"',
          "---",
          "",
          "# Chomp Spec-to-Map Blueprint Workflow",
          "",
          KIRO_SPEC_STEERING_TEXT.trimEnd(),
        ].join("\n") + "\n";
      writeFileSync(specSteeringPath, specSteeringDoc, "utf8");
    }
    specSteeringUpdated = true;
  } else {
    const upgradedSpecSteering = existingSpecSteering.replace(
      specHarnessBlockRe,
      KIRO_SPEC_STEERING_TEXT,
    );
    if (upgradedSpecSteering !== existingSpecSteering) {
      writeFileSync(specSteeringPath, upgradedSpecSteering, "utf8");
      specSteeringUpdated = true;
    }
  }

  // 2. .kiro/hooks/chomp-sync.kiro.hook
  const hookPath = resolve(
    repoRoot,
    ".kiro",
    "hooks",
    "chomp-sync.kiro.hook",
  );
  mkdirSync(dirname(hookPath), { recursive: true });
  const hookManifest = {
    enabled: true,
    name: "Chomp Structural Graph Sync",
    description:
      "Keep .chomp/graph.db synchronized when TypeScript or JavaScript source files are edited.",
    version: "1",
    when: {
      type: "fileEdited",
      patterns: ["**/*.{ts,tsx,js,jsx}"],
    },
    then: {
      type: "runCommand",
      command: "chomp analyze . --quiet",
    },
  };
  writeFileSync(hookPath, JSON.stringify(hookManifest, null, 2) + "\n", "utf8");
  const hookUpdated = true;

  // 3. .kiro/powers/chomp/POWER.md + .kiro/powers/chomp/mcp.json
  const powerDir = resolve(repoRoot, ".kiro", "powers", "chomp");
  mkdirSync(powerDir, { recursive: true });
  const powerMdPath = resolve(powerDir, "POWER.md");
  const powerMcpPath = resolve(powerDir, "mcp.json");
  const powerMd =
    [
      "---",
      'name: "chomp"',
      'displayName: "Chomp Codebase Map"',
      'description: "The live map of your codebase — blast-radius impact, Guided flows, blueprint planning, design system checks, and architectural health tools for AI coding agents."',
      'keywords: ["architecture", "codebase-map", "blast-radius", "design-system", "mcp"]',
      "---",
      "",
      "# Chomp Codebase Map Power",
      "",
      "Provides deterministic codebase map tools (`chomp-server`) for map-first navigation, pre-edit blast radius checks, Guided flows, blueprint planning, design system audits, and post-edit verification.",
      "",
      "## Core Workflow",
      "",
      "1. **Map-First Navigation:** Batch lookups into a single `chomp_get_nodes` call (`search_terms: [...]` / `file_paths: [...]` / `packageName`) and trace flows with `chomp_get_edges` before reading files.",
      "2. **Pre-Edit Impact:** Call `chomp_get_blast_radius` before modifying functions, classes, or routes.",
      "3. **Guided Flows & Spec-Driven Blueprint Planning:** Call `chomp_manage_stories` when creating or updating Guided flows (`.chomp/stories.json`, git-ignored by default), and `chomp_plan_architecture` (`scaffold` on `plan/<slug>`, `start` on `feat/<slug>`, `status`, `graduate`) when planning greenfield packages or `@chomp-planned` TypeScript stubs linked to specs (e.g. `.kiro/specs/<slug>/requirements.md`).",
      "4. **Health, Boundaries & Design System:** Call `chomp_audit_design_system` upfront for frontend work, and `chomp_get_conventions` / `chomp_local_shims` when aligning dynamic patterns.",
      "5. **Unified Post-Edit Gate:** Call `chomp_get_diff` ONCE after edits. If `gateStatus` is `'PASS'`, stop immediately—only call `chomp_check_boundaries`, `chomp_find_redundancies`, or `chomp_diff_design_system` (`only_new: true`) when `chomp_get_diff` reports `'WARN'` (ignore non-blocking `advisories`).",
      "6. **Never Game Gates (Auditable Waivers):** Never remove ARIA `role` attributes, replace semantic HTML (`<dl>`, `<button>`) with generic `<div>`s, or rename duplicate helpers just to silence a gate. For intentional edge cases, add an auditable `// @chomp-allow <rule>: <reason>` comment (or `chomp.config.json#allow` entry).",
    ].join("\n") + "\n";
  writeFileSync(powerMdPath, powerMd, "utf8");
  writeFileSync(
    powerMcpPath,
    JSON.stringify(
      {
        mcpServers: {
          "chomp-server": buildChompMcpServerEntry(repoRoot, { kiro: true }),
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  const powerUpdated = true;

  if (isStealth) {
    const excludeItems = KIRO_STEALTH_EXCLUDE_ENTRIES.filter(
      (entry) => !(entry === ".kiro/settings/mcp.json" && hadExistingMcpFile),
    );
    ensureGitExcludeHasChomp(repoRoot, [...excludeItems]);
  }

  return {
    mcpUpdated,
    steeringUpdated,
    specSteeringUpdated,
    hookUpdated,
    powerUpdated,
  };
}

function injectRuleHarness(repoRoot: string, ruleFile: string): boolean {
  const filePath = resolve(repoRoot, ruleFile);
  const content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  if (
    content.includes("# --- BEGIN CHOMP HARNESS ---") ||
    content.includes("Software Representation Engine (`chomp`) — Agent Guidelines")
  ) {
    return false;
  }
  const separator = content.trim().length > 0 ? "\n\n" : "";
  writeFileSync(
    filePath,
    content.trim() + separator + HARNESS_TEXT,
    "utf8",
  );
  return true;
}

export interface InitWizardOptions {
  yes?: boolean;
  ui?: boolean;
  port?: string;
  logo?: boolean;
  dryRun?: boolean;
  sandbox?: boolean;
  stealth?: boolean;
}

export async function runInitWizard(
  inputPath: string | undefined,
  options: InitWizardOptions = {},
): Promise<void> {
  const baseDir = process.env.INIT_CWD ?? process.cwd();
  const targetPath = resolve(baseDir, inputPath ?? ".");
  const repoName = resolveRepoName(targetPath);
  const isDryRun = Boolean(options.dryRun || options.sandbox);
  const isStealth = Boolean(options.stealth);

  // 0. Brand Banner (static Frame 1 on init; animation runs during code analysis)
  if (options.logo) {
    if (process.stdout.isTTY) {
      await playChompBannerAnimation(
        `Initializing Chomp in ${repoName} (${targetPath})`,
        { cycles: 3, frameMs: 200 },
      );
    } else {
      printChompBanner(
        `Frame 1 — Open Mouth Logo (${repoName})`,
        "open",
      );
      printChompBanner(
        `Frame 2 — Chomping Animation Frame (${repoName})`,
        "chomp",
      );
    }
    return;
  }

  printChompBanner(
    isDryRun
      ? `[SANDBOX DRY-RUN] Previewing Chomp setup in ${repoName} (zero file writes)`
      : `Initializing Chomp in ${repoName} (${targetPath})`,
    "open",
  );

  printWelcomeMessage(repoName, isDryRun);

  if (!existsSync(targetPath)) {
    console.error(`  ${ansi.red("✖")} Path does not exist: ${targetPath}`);
    process.exit(1);
  }

  if (!isDryRun) {
    installGlobalChompShims();
  }

  // Paced discovery ticker right beneath the welcome message so the user can view
  // the brand mark while Chomp inspects package.json and monorepo layout
  await runDiscoveryTicker(repoName);

  const isInteractive =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) && !options.yes;
  const printStepDivider = () => {
    console.log(`\n  ${ansi.dim("┄".repeat(66))}\n`);
  };

  // 1. Create .chomp/ and .chomp/plugins/ and update .gitignore (or .git/info/exclude in stealth mode) + Detect Workspace Packages
  const chompDir = resolve(targetPath, ".chomp");
  const chompPluginsDir = resolve(chompDir, "plugins");
  const vaultNotes: string[] = [];
  if (isDryRun) {
    vaultNotes.push(
      `${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would create ${ansi.cyan(".chomp/")} (${ansi.cyan(".chomp/plugins/")}) and update ${ansi.cyan(isStealth ? ".git/info/exclude" : ".gitignore")}`,
    );
  } else {
    if (!existsSync(chompDir)) {
      mkdirSync(chompPluginsDir, { recursive: true });
      vaultNotes.push(
        `${ansi.green("✓")} Created ${ansi.cyan(".chomp/")} and ${ansi.cyan(".chomp/plugins/")} local storage`,
      );
    } else {
      mkdirSync(chompPluginsDir, { recursive: true });
      vaultNotes.push(
        `${ansi.green("✓")} Verified ${ansi.cyan(".chomp/")} and ${ansi.cyan(".chomp/plugins/")} local storage`,
      );
    }

    ensureGitExcludeHasChomp(targetPath);

    if (isStealth) {
      vaultNotes.push(
        `${ansi.green("✓")} Hidden ${ansi.cyan(".chomp/")} in ${ansi.cyan(".git/info/exclude")} (stealth mode — zero .gitignore edits)`,
      );
    } else if (ensureGitignoreHasChomp(targetPath)) {
      vaultNotes.push(
        `${ansi.green("✓")} Added ${ansi.cyan(".chomp/")} to ${ansi.cyan(".gitignore")}`,
      );
    }
  }

        const detectedPackages = detectWorkspacePackages(targetPath);
        let dryRunExclusions: string[] | undefined;

        // Render detected workspace configuration in a read-only box table
        printDetectedWorkspaceTable(repoName, detectedPackages, vaultNotes);

        // 2. Optional Package Exclusions Prompt
        if (detectedPackages.length > 1 && isInteractive) {
          printStepDivider();
          const wantCustomizePackages = await confirmPrompt(
            "Exclude any packages?",
            false,
            "Chomp analyzes all detected packages by default.",
          );
          if (wantCustomizePackages) {
            console.log("");
            const includedNames = await multiSelectPrompt<string>(
              "Select packages to analyze",
              "Up/Down to move · Space to toggle · 'a' to toggle all · Enter to confirm",
              detectedPackages.map((p) => ({
                value: p.name,
                label: `${p.name} (${p.relPath})`,
                hint: p.frameworks.length > 0 ? `[${p.frameworks.join(", ")}]` : undefined,
                selected: !p.currentlyExcluded,
              })),
            );
            const includedSet = new Set(includedNames);
            const excluded = detectedPackages
              .filter((p) => !includedSet.has(p.name))
              .map((p) => p.name);
            if (isDryRun) {
              dryRunExclusions = excluded;
              console.log(
                excluded.length > 0
                  ? `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would exclude ${excluded.length} package(s) in ${ansi.cyan("chomp.config.json")}: ${excluded.join(", ")}`
                  : `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} All ${detectedPackages.length} packages selected`,
              );
            } else {
              saveExcludeWorkspaces(targetPath, excluded);
              if (excluded.length > 0) {
                console.log(
                  `  ${ansi.green("✓")} Excluded ${excluded.length} package(s) in ${ansi.cyan("chomp.config.json")}: ${excluded.join(", ")}`,
                );
              } else {
                console.log(
                  `  ${ansi.green("✓")} Analyzing all ${detectedPackages.length} packages`,
                );
              }
            }
          }
        }

        // 2b. Scaffold starter `designSystem` plugin config when frontend packages are detected
        const dsScaffold = scaffoldDesignSystemConfig(targetPath, {
          stealth: isStealth,
          dryRun: isDryRun,
          excludeWorkspaces: dryRunExclusions,
        });
        if (dsScaffold.wouldWrite && dsScaffold.configRelPath) {
          console.log(
            `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would scaffold ${ansi.cyan("designSystem")} config in ${ansi.cyan(dsScaffold.configRelPath)} (${dsScaffold.frontendPackages.join(", ")})`,
          );
        } else if (dsScaffold.written && dsScaffold.configRelPath) {
          console.log(
            `  ${ansi.green("✓")} Scaffolded ${ansi.cyan("designSystem")} config in ${ansi.cyan(dsScaffold.configRelPath)} (${dsScaffold.frontendPackages.join(", ")})`,
          );
        }

        // 3. Git Hooks (post-commit, post-merge, post-checkout)
        printStepDivider();
        const shouldInstallHooks = isInteractive
          ? await confirmPrompt(
              "Keep Chomp in sync with Git?",
              true,
              "Updates your graph in the background after commits, merges, and branch switches without slowing down Git.",
            )
          : true;

        if (shouldInstallHooks) {
          if (isDryRun) {
            console.log(
              `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would add background Git hooks (post-commit, post-merge, post-checkout)`,
            );
          } else {
            const hookRes = installGitHooks(targetPath);
            if (hookRes.files.length > 0) {
              console.log(
                `  ${ansi.green("✓")} Added background Git hooks (${hookRes.files.join(", ")})`,
              );
            } else if (hookRes.mode !== "none") {
              console.log(
                `  ${ansi.green("✓")} Git hooks (${hookRes.mode}) already up to date`,
              );
            }
          }
        }

        // 3b. Global CLI Installation (when invoked via `npx @getchomp/cli init` without global `chomp`)
        if (!isChompMasterMonorepo() && !resolveGlobalChompBinary()) {
          printStepDivider();
          const shouldInstallGlobal = isInteractive
            ? await confirmPrompt(
                "Install 'chomp' CLI globally?",
                true,
                "Installs @getchomp/cli globally (npm install -g @getchomp/cli) so 'chomp ui', git hooks, and MCP start instantly in any repo while keeping project state inside .chomp/.",
              )
            : false;

          if (shouldInstallGlobal) {
            if (isDryRun) {
              console.log(
                `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would run ${ansi.cyan("npm install -g @getchomp/cli")} so ${ansi.bold("chomp")} is available globally`,
              );
            } else {
              try {
                console.log(
                  `  ${ansi.cyan("⬇")} Installing ${ansi.bold("@getchomp/cli")} globally...`,
                );
                execSync("npm install -g @getchomp/cli", { stdio: "inherit" });
                console.log(
                  `  ${ansi.green("✓")} Installed ${ansi.bold("chomp")} globally (${ansi.cyan(resolveGlobalChompBinary() ?? "chomp")})`,
                );
              } catch {
                console.log(
                  `  ${ansi.yellow("⚠")} Global install skipped — falling back to ${ansi.cyan("npx -y @getchomp/cli")} for MCP and git hooks.`,
                );
              }
            }
          }
        }

        // 4. AI Agent & MCP Server Configuration
        printStepDivider();
        const integrations = detectAgentIntegrations(targetPath);
        let selectedAgentIds: string[];

        if (isInteractive) {
          selectedAgentIds = await multiSelectPrompt<string>(
            "Connect AI coding agents",
            "Adds Chomp MCP tools and navigation rules to selected agents · Space to toggle · Enter to confirm",
            integrations.map((agent) => ({
              value: agent.id,
              label: agent.label,
              hint: agent.hint,
              selected: agent.detected,
            })),
          );
        } else {
          selectedAgentIds = integrations
            .filter((a) => a.detected)
            .map((a) => a.id);
        }

        for (const agent of integrations) {
          if (!selectedAgentIds.includes(agent.id)) continue;
          if (isDryRun) {
            console.log(
              `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would connect ${ansi.bold(agent.label)} (${ansi.cyan(agent.ruleFile)}${agent.mcpConfigPath ? ` + ${ansi.cyan(agent.mcpConfigPath)}` : ""})`,
            );
            continue;
          }
          if (agent.id === "kiro") {
            const kiroRes = installKiroIntegration(targetPath, {
              stealth: isStealth,
            });
            console.log(
              `  ${ansi.green("✓")} Configured ${ansi.bold("Kiro")} (${ansi.cyan(".kiro/settings/mcp.json")}, ${ansi.cyan(".kiro/steering/chomp-architecture.md")}, ${ansi.cyan(".kiro/steering/chomp-specs.md")}, ${ansi.cyan(".kiro/hooks/chomp-sync.kiro.hook")}, ${ansi.cyan(".kiro/powers/chomp/")})${isStealth ? ansi.dim(" [hidden in .git/info/exclude]") : ""}`,
            );
            if (!kiroRes.mcpUpdated) {
              console.log(
                `  ${ansi.green("✓")} Preserved existing ${ansi.bold("chomp-server")} entry in ${ansi.cyan(".kiro/settings/mcp.json")}`,
              );
            }
            continue;
          }
          if (isStealth) {
            console.log(
              `  ${ansi.green("✓")} Stealth mode: skipped modifying tracked rule file ${ansi.cyan(agent.ruleFile)}`,
            );
          } else if (injectRuleHarness(targetPath, agent.ruleFile)) {
            console.log(
              `  ${ansi.green("✓")} Added Chomp rules to ${ansi.cyan(agent.ruleFile)}`,
            );
          } else {
            console.log(
              `  ${ansi.green("✓")} Verified Chomp rules in ${ansi.cyan(agent.ruleFile)}`,
            );
          }
          if (agent.mcpConfigPath && (!isStealth || agent.id === "antigravity")) {
            if (isStealth && agent.id === "antigravity") {
              ensureGitExcludeHasChomp(targetPath, [".agents/mcp_config.json"]);
            }
            if (upsertMcpServerConfig(agent.mcpConfigPath, targetPath)) {
              console.log(
                `  ${ansi.green("✓")} Connected ${ansi.bold("chomp-server")} MCP in ${ansi.cyan(agent.mcpConfigPath)}`,
              );
            }
          }
        }

        // 5. Run Initial Extraction with Live Chomping Animation & Event Feed
        printStepDivider();
        if (isDryRun) {
          const { commitSha, branchName } = getGitInfo(targetPath);
          const excludeWorkspaces =
            dryRunExclusions ?? loadExcludeWorkspaces(targetPath);
          await runChompExtractionWithAnimation({
            repoName,
            repoPath: targetPath,
            dbPath: `${resolve(targetPath, ".chomp", "graph.db")} (sandbox dry-run)`,
            commitSha,
            branchName,
            excludeWorkspaces,
            isSandbox: true,
            executeExtraction: async () => {
              const t0 = Date.now();
              const graph = analyzeTarget(
                targetPath,
                CORE_EXTRACTOR_VERSION,
                commitSha,
                excludeWorkspaces,
              );
              const durationMs = Date.now() - t0;
              return { graph, durationMs };
            },
          });
        } else {
          await runAnalyze(targetPath);
          const ctx = setActiveChompTarget(targetPath);
          console.log(
            `  ${ansi.green("✓")} Active repo connected: ${ansi.bold(ctx.activeRepoId)} (${ansi.cyan(ctx.activeRepoPath)}) — MCP & Chomp Map set to this repo`,
          );
        }

        console.log(
          isDryRun
            ? `  ${ansi.green("🎉")} ${ansi.bold("Sandbox preview complete.")} ${ansi.dim("Run 'chomp init' without --sandbox to apply.")}`
            : `  ${ansi.green("🎉")} ${ansi.bold("Chomp is ready!")} ${ansi.dim("Run 'chomp uninstall' anytime to remove Chomp files and hooks.")}`,
        );

        // 6. Offer to Launch Chomp Map
        if (options.ui !== false && isInteractive) {
          printStepDivider();
          const launchNow = await confirmPrompt(
            "Open Chomp Map now?",
            true,
            `Starts the local server at http://localhost:${options.port ?? "5555"} and opens your codebase map in the browser.`,
          );
          if (launchNow) {
            if (isDryRun) {
              console.log(
                `  ${ansi.cyan("○")} ${ansi.dim("[Sandbox]")} Would open Chomp Map at ${ansi.cyan(`http://localhost:${options.port ?? "5555"}`)}`,
              );
            } else {
              await startUiServer(targetPath, {
                port: options.port ?? "5555",
                open: true,
                watch: true,
              });
            }
          }
        }
}

export function registerInitCommand(program: Command) {
  program
    .command("init [path]")
    .description(
      "Guided 60-second installer: configure packages, git hooks, AI agent MCP harness, and launch Chomp Map.",
    )
    .option("-y, --yes", "Accept recommended defaults without interactive prompts", false)
    .option("--no-ui", "Do not prompt or launch Chomp Map after setup")
    .option("-p, --port <number>", "Port for the local Chomp Map server", "5555")
    .option("--logo", "Preview the Chomp Unicode terminal banner and exit", false)
    .option(
      "--stealth",
      "Keep target repo git-clean: hide .chomp/ in .git/info/exclude and skip modifying .gitignore or tracked rule files",
      false,
    )
    .option(
      "--dry-run, --sandbox",
      "Run the interactive init wizard in sandbox mode without modifying any files or databases",
      false,
    )
    .action(async (inputPath: string | undefined, options: InitWizardOptions) => {
      await runInitWizard(inputPath, options);
    });
}
