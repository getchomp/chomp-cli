/**
 * Pure custom-rule types, defaults, and matcher (`matchesCustomRule`).
 *
 * Zero disk, DB, Express, or MCP plugin dependencies so edge runtimes such as
 * Cloudflare Workers (`apps/cloud-layout-worker`) and `@chomp/cli` share one implementation.
 */

export interface BuiltInRulesConfig {
  /** [PAT-VIS-12] Fold leaf MIDDLEWARE (outDegree === 0) into diamond (`◆`) guard badges on the target station. */
  foldMiddleware: boolean;
  /** [PAT-VIS-13] Fold leaf UI Components (RENDERS with outDegree === 0) into 4-diamond (`❖`) component badges on the parent component. */
  foldComponents: boolean;
  /** [PAT-VIS-18] Group terminal internal utilities & local OS side-effects (outDegree === 0) into circuit-board micro-node clusters. */
  foldMicroNodes: boolean;
}

export type CustomRuleAction =
  | "middleware_badge"
  | "component_badge"
  | "micro_node"
  | "station_node";

export type CustomRuleBadgeMode = "fold_into_callers" | "badge_on_node";

export interface CustomRuleMatch {
  nodeId?: string;
  namePattern?: string;
  entityType?: string;
  patternId?: string;
  packageLabel?: string;
  filePathPattern?: string;
  overlayLayer?: string;
  overlaySource?: string;
  overlayField?: string;
  overlayValue?: string | number | boolean;
}

export interface CustomClassificationRule {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  match: CustomRuleMatch;
  action: CustomRuleAction;
  badgeLabel?: string;
  badgeMode?: CustomRuleBadgeMode;
  createdBy?: "user" | "agent";
  createdAt?: string;
}

export interface SystemRuleStatus {
  id: string;
  name: string;
  description: string;
  command: string;
  enabled: boolean;
}

export interface ChompRulesConfig {
  version: 1;
  defaults: BuiltInRulesConfig;
  customRules: CustomClassificationRule[];
  /** Per-layer visibility toggles for native Ports (`L1_PORTS`) and registered plugin overlay layers. */
  overlayLayers?: Record<string, boolean>;
  systemRules?: SystemRuleStatus[];
}

export const DEFAULT_BUILT_IN_RULES: BuiltInRulesConfig = {
  foldMiddleware: true,
  foldComponents: true,
  foldMicroNodes: true,
};

export const BASE_DEFAULT_OVERLAY_LAYERS: Record<string, boolean> = {
  L1_PORTS: true,
};

export const BASE_DEFAULT_RULES_CONFIG: ChompRulesConfig = {
  version: 1,
  defaults: { ...DEFAULT_BUILT_IN_RULES },
  customRules: [],
  overlayLayers: { ...BASE_DEFAULT_OVERLAY_LAYERS },
};

function normalizePkgToken(pkg?: string): string {
  if (!pkg) return "";
  return pkg.trim().replace(/^@[^/]+\//, "").toLowerCase();
}

function resolveDotField(obj: Record<string, any> | undefined, fieldPath: string): any {
  if (!obj || typeof obj !== "object") return undefined;
  if (fieldPath in obj) return obj[fieldPath];
  const parts = fieldPath.split(".").filter(Boolean);
  let cur: any = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function matchesOverlayFieldValue(
  actual: any,
  expected: string | number | boolean | undefined,
): boolean {
  if (expected === undefined || expected === "") {
    if (Array.isArray(actual)) return actual.length > 0;
    return Boolean(actual);
  }
  if (typeof expected === "boolean") {
    return Boolean(actual) === expected;
  }
  if (typeof expected === "number") {
    return typeof actual === "number" && actual === expected;
  }
  const expStr = String(expected).trim();
  if (typeof actual === "number") {
    const cmpMatch = expStr.match(/^(>=|<=|>|<|==|=)\s*(-?\d+(?:\.\d+)?)$/);
    if (cmpMatch) {
      const op = cmpMatch[1];
      const threshold = Number(cmpMatch[2]);
      if (op === ">") return actual > threshold;
      if (op === ">=") return actual >= threshold;
      if (op === "<") return actual < threshold;
      if (op === "<=") return actual <= threshold;
      return actual === threshold;
    }
    return String(actual) === expStr;
  }
  if (typeof actual === "boolean") {
    return String(actual).toLowerCase() === expStr.toLowerCase();
  }
  if (Array.isArray(actual)) {
    const lowerExp = expStr.toLowerCase();
    return actual.some((item) =>
      String(item ?? "")
        .toLowerCase()
        .includes(lowerExp),
    );
  }
  if (actual != null) {
    return String(actual).toLowerCase().includes(expStr.toLowerCase());
  }
  return false;
}

function matchesPatternOrSubstring(haystacks: string[], pattern: string): boolean {
  if (haystacks.length === 0) return false;
  const pat = pattern.trim();
  if (!pat) return true;
  if (pat.startsWith("/") && pat.lastIndexOf("/") > 0) {
    const lastSlash = pat.lastIndexOf("/");
    const body = pat.slice(1, lastSlash);
    const flags = pat.slice(lastSlash + 1) || "i";
    try {
      const re = new RegExp(body, flags);
      return haystacks.some((h) => re.test(h));
    } catch {
      const lower = pat.toLowerCase();
      return haystacks.some((h) => h.toLowerCase().includes(lower));
    }
  }
  const lower = pat.toLowerCase();
  return haystacks.some((h) => h.toLowerCase().includes(lower));
}

export function matchesCustomRule(
  node: {
    id: string;
    name?: string;
    label?: string;
    entityType: string;
    patternId?: string;
    evidence?: any;
    overlays?: Array<{
      layer: string;
      source?: string;
      payload?: Record<string, any>;
    }>;
  },
  pkgLabel: string,
  rule: CustomClassificationRule,
): boolean {
  if (!rule.enabled) return false;
  const {
    nodeId,
    namePattern,
    entityType,
    patternId,
    packageLabel,
    filePathPattern,
    overlayLayer,
    overlaySource,
    overlayField,
    overlayValue,
  } = rule.match;
  const hasAnyCriterion = Boolean(
    nodeId ||
      namePattern ||
      entityType ||
      patternId ||
      packageLabel ||
      filePathPattern ||
      overlayLayer ||
      overlaySource ||
      overlayField,
  );
  if (!hasAnyCriterion) return false;

  const baseId = node.id.split("::")[0].split("@")[0];
  if (nodeId) {
    const targetId = nodeId.split("::")[0].split("@")[0].toLowerCase();
    if (
      baseId.toLowerCase() !== targetId &&
      !node.id.toLowerCase().includes(targetId)
    ) {
      return false;
    }
  }

  if (entityType) {
    if (node.entityType.toLowerCase() !== entityType.toLowerCase()) {
      return false;
    }
  }

  if (patternId) {
    const nodePat = (node.patternId ?? "").toLowerCase();
    if (!nodePat.includes(patternId.toLowerCase())) {
      return false;
    }
  }

  if (packageLabel) {
    const expectedPkg = normalizePkgToken(packageLabel);
    const actualPkg = normalizePkgToken(pkgLabel);
    if (expectedPkg && actualPkg !== expectedPkg) {
      return false;
    }
  }

  if (filePathPattern) {
    const rawEv = node.evidence
      ? Array.isArray(node.evidence)
        ? node.evidence
        : [node.evidence]
      : [];
    const filePaths = rawEv
      .map((e: any) => (typeof e?.filePath === "string" ? e.filePath : ""))
      .filter(Boolean);
    if (!matchesPatternOrSubstring(filePaths, filePathPattern)) {
      return false;
    }
  }

  if (namePattern) {
    const haystacks = [node.name ?? "", node.label ?? ""].filter(Boolean);
    if (!matchesPatternOrSubstring(haystacks, namePattern)) {
      return false;
    }
  }

  if (overlayLayer || overlaySource || overlayField) {
    const overlays = node.overlays ?? [];
    if (overlays.length === 0) return false;
    const matchedOverlay = overlays.some((ov) => {
      if (
        overlayLayer &&
        ov.layer.toLowerCase() !== overlayLayer.trim().toLowerCase()
      ) {
        return false;
      }
      if (
        overlaySource &&
        !(ov.source ?? "")
          .toLowerCase()
          .includes(overlaySource.trim().toLowerCase())
      ) {
        return false;
      }
      if (overlayField) {
        const val = resolveDotField(ov.payload, overlayField.trim());
        if (!matchesOverlayFieldValue(val, overlayValue)) {
          return false;
        }
      }
      return true;
    });
    if (!matchedOverlay) return false;
  }

  return true;
}
