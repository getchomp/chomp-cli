import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getRegisteredPluginDefaultLayers } from "@getchomp/mcp";
import {
  DEFAULT_BUILT_IN_RULES,
  matchesCustomRule,
  type BuiltInRulesConfig,
  type ChompRulesConfig,
  type CustomClassificationRule,
  type CustomRuleAction,
  type CustomRuleBadgeMode,
  type CustomRuleMatch,
  type SystemRuleStatus,
} from "@getchomp/core";

export {
  matchesCustomRule,
  type BuiltInRulesConfig,
  type ChompRulesConfig,
  type CustomClassificationRule,
  type CustomRuleAction,
  type CustomRuleBadgeMode,
  type CustomRuleMatch,
  type SystemRuleStatus,
};

export function getDefaultOverlayLayers(): Record<string, boolean> {
  return {
    L1_PORTS: true,
    ...getRegisteredPluginDefaultLayers(),
  };
}

export const DEFAULT_OVERLAY_LAYERS: Record<string, boolean> = getDefaultOverlayLayers();

export const DEFAULT_RULES_CONFIG: ChompRulesConfig = {
  version: 1,
  defaults: { ...DEFAULT_BUILT_IN_RULES },
  customRules: [],
  overlayLayers: { ...DEFAULT_OVERLAY_LAYERS },
};

export function normalizeRulesConfig(raw: any): ChompRulesConfig {
  const defaults: BuiltInRulesConfig = {
    foldMiddleware:
      typeof raw?.defaults?.foldMiddleware === "boolean"
        ? raw.defaults.foldMiddleware
        : DEFAULT_RULES_CONFIG.defaults.foldMiddleware,
    foldComponents:
      typeof raw?.defaults?.foldComponents === "boolean"
        ? raw.defaults.foldComponents
        : DEFAULT_RULES_CONFIG.defaults.foldComponents,
    foldMicroNodes:
      typeof raw?.defaults?.foldMicroNodes === "boolean"
        ? raw.defaults.foldMicroNodes
        : DEFAULT_RULES_CONFIG.defaults.foldMicroNodes,
  };

  const overlayLayers: Record<string, boolean> = getDefaultOverlayLayers();
  if (raw?.overlayLayers && typeof raw.overlayLayers === "object") {
    for (const [k, v] of Object.entries(raw.overlayLayers)) {
      if (typeof v === "boolean") {
        overlayLayers[k] = v;
      }
    }
  }

  const customRules: CustomClassificationRule[] = Array.isArray(raw?.customRules)
    ? raw.customRules
        .filter((r: any) => r && typeof r === "object" && typeof r.id === "string")
        .map((r: any): CustomClassificationRule => {
          const action: CustomRuleAction =
            r.action === "component_badge" ||
            r.action === "micro_node" ||
            r.action === "station_node"
              ? r.action
              : "middleware_badge";
          const badgeMode: CustomRuleBadgeMode =
            r.badgeMode === "badge_on_node" ? "badge_on_node" : "fold_into_callers";
          const match: CustomRuleMatch = {};
          if (typeof r.match?.nodeId === "string" && r.match.nodeId.trim()) {
            match.nodeId = r.match.nodeId.trim();
          }
          if (typeof r.match?.namePattern === "string" && r.match.namePattern.trim()) {
            match.namePattern = r.match.namePattern.trim();
          }
          if (typeof r.match?.entityType === "string" && r.match.entityType.trim()) {
            match.entityType = r.match.entityType.trim();
          }
          if (typeof r.match?.patternId === "string" && r.match.patternId.trim()) {
            match.patternId = r.match.patternId.trim();
          }
          if (typeof r.match?.packageLabel === "string" && r.match.packageLabel.trim()) {
            match.packageLabel = r.match.packageLabel.trim();
          }
          if (typeof r.match?.filePathPattern === "string" && r.match.filePathPattern.trim()) {
            match.filePathPattern = r.match.filePathPattern.trim();
          }
          if (typeof r.match?.overlayLayer === "string" && r.match.overlayLayer.trim()) {
            match.overlayLayer = r.match.overlayLayer.trim();
          }
          if (typeof r.match?.overlaySource === "string" && r.match.overlaySource.trim()) {
            match.overlaySource = r.match.overlaySource.trim();
          }
          if (typeof r.match?.overlayField === "string" && r.match.overlayField.trim()) {
            match.overlayField = r.match.overlayField.trim();
          }
          if (
            typeof r.match?.overlayValue === "string" ||
            typeof r.match?.overlayValue === "number" ||
            typeof r.match?.overlayValue === "boolean"
          ) {
            match.overlayValue = r.match.overlayValue;
          }

          return {
            id: r.id.trim(),
            name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : r.id.trim(),
            ...(typeof r.description === "string" && r.description.trim()
              ? { description: r.description.trim() }
              : {}),
            enabled: typeof r.enabled === "boolean" ? r.enabled : true,
            match,
            action,
            ...(typeof r.badgeLabel === "string" && r.badgeLabel.trim()
              ? { badgeLabel: r.badgeLabel.trim() }
              : {}),
            badgeMode,
            createdBy: r.createdBy === "agent" ? "agent" : "user",
            ...(typeof r.createdAt === "string" ? { createdAt: r.createdAt } : {}),
          };
        })
    : [];

  return {
    version: 1,
    defaults,
    customRules,
    overlayLayers,
  };
}

export function resolveRulesFilePath(chompDirOrDbPath: string): string {
  const dir = chompDirOrDbPath.endsWith(".db")
    ? dirname(chompDirOrDbPath)
    : chompDirOrDbPath;
  return resolve(dir, "rules.json");
}

function resolveRepoGitDirs(repoRoot: string): string[] {
  const dirs: string[] = [];
  const dotGit = resolve(repoRoot, ".git");
  if (!existsSync(dotGit)) return dirs;
  try {
    const st = statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const ptr = readFileSync(dotGit, "utf-8").trim();
      if (ptr.startsWith("gitdir:")) {
        gitDir = resolve(repoRoot, ptr.slice("gitdir:".length).trim());
      }
    }
    dirs.push(gitDir);
    const commonDirFile = resolve(gitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const rel = readFileSync(commonDirFile, "utf-8").trim();
      if (rel) {
        const commonDir = resolve(gitDir, rel);
        if (!dirs.includes(commonDir)) dirs.push(commonDir);
      }
    }
  } catch {
    // Ignore git pointer resolution errors
  }
  return dirs;
}

export function detectSystemRules(chompDirOrDbPath: string): SystemRuleStatus[] {
  const chompDir = chompDirOrDbPath.endsWith(".db")
    ? dirname(chompDirOrDbPath)
    : chompDirOrDbPath;
  const repoRoot = dirname(chompDir);

  const hookNames = ["post-commit", "post-merge", "post-checkout", "pre-commit"];
  const candidateHookDirs = [
    resolve(repoRoot, ".husky"),
    ...resolveRepoGitDirs(repoRoot).map((d) => resolve(d, "hooks")),
  ];

  let gitSyncLinked = false;
  try {
    for (const hookDir of candidateHookDirs) {
      for (const hookName of hookNames) {
        const candidatePath = resolve(hookDir, hookName);
        if (existsSync(candidatePath)) {
          const content = readFileSync(candidatePath, "utf-8");
          if (content.includes("chomp analyze")) {
            gitSyncLinked = true;
            break;
          }
        }
      }
      if (gitSyncLinked) break;
    }
  } catch {
    gitSyncLinked = false;
  }

  const dbExists = existsSync(resolve(chompDir, "graph.db"));

  const configPath = resolve(repoRoot, "chomp.config.json");
  let configExists = false;
  let configSummary = "Optional workspace exclusions, custom conventions, and plugin configuration.";
  try {
    if (existsSync(configPath)) {
      configExists = true;
      const parsed = JSON.parse(readFileSync(configPath, "utf-8"));
      if (parsed && typeof parsed === "object") {
        const activeKeys = ["excludeWorkspaces", "conventions", "shims", "designSystem"].filter(
          (k) => parsed[k] !== undefined,
        );
        if (activeKeys.length > 0) {
          configSummary = `Configured sections: ${activeKeys.join(", ")}.`;
        }
      }
    }
  } catch {
    // Keep default summary on malformed JSON
  }

  return [
    {
      id: "graph-db-baseline",
      name: "Local graph baseline",
      description:
        "Stores the deterministic AST graph in .chomp/graph.db for instant layout and working-tree diffs.",
      command: "chomp analyze .",
      enabled: dbExists,
    },
    {
      id: "git-sync-hooks",
      name: "Git sync hooks",
      description:
        "Runs chomp analyze automatically after commits, merges, and branch switches.",
      command: "chomp analyze . --quiet",
      enabled: gitSyncLinked,
    },
    {
      id: "project-config",
      name: "Project configuration",
      description: configSummary,
      command: "chomp.config.json",
      enabled: configExists,
    },
  ];
}

export function loadRulesConfig(chompDirOrDbPath: string): ChompRulesConfig {
  const filePath = resolveRulesFilePath(chompDirOrDbPath);
  const systemRules = detectSystemRules(chompDirOrDbPath);
  if (!existsSync(filePath)) {
    return {
      version: 1,
      defaults: { ...DEFAULT_RULES_CONFIG.defaults },
      customRules: [],
      overlayLayers: getDefaultOverlayLayers(),
      systemRules,
    };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf-8"));
    return {
      ...normalizeRulesConfig(raw),
      systemRules,
    };
  } catch {
    return {
      version: 1,
      defaults: { ...DEFAULT_RULES_CONFIG.defaults },
      customRules: [],
      overlayLayers: getDefaultOverlayLayers(),
      systemRules,
    };
  }
}

export function saveRulesConfig(
  chompDirOrDbPath: string,
  config: ChompRulesConfig,
): ChompRulesConfig {
  const filePath = resolveRulesFilePath(chompDirOrDbPath);
  const normalized = normalizeRulesConfig(config);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(normalized, null, 2), "utf-8");
  return {
    ...normalized,
    systemRules: detectSystemRules(chompDirOrDbPath),
  };
}

export function getRulesFingerprint(chompDirOrDbPath: string): string {
  const filePath = resolveRulesFilePath(chompDirOrDbPath);
  if (!existsSync(filePath)) return "rules:default";
  try {
    const st = statSync(filePath);
    return `rules:${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return "rules:default";
  }
}
