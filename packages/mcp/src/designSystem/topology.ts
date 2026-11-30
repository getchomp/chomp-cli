/**
 * packages/mcp/src/designSystem/topology.ts
 *
 * UI role classification, AST/render-topology Atomic Design tier assignment,
 * dynamic class prefix matching, and cycle-safe weakest-link subtree health rollup.
 */

import type { StructuralNode } from "@getchomp/core";
import {
  DEFAULT_ATOM_CATALOG,
  type AtomDefinition,
  type DesignSystemConfig,
  type ResolvedDesignSystemConfig,
} from "./config.js";
import {
  UI_ROLE_CONVENTIONS,
  type AtomicClassificationSource,
  type AtomicTier,
  type DescendantHealthOffender,
  type SubtreeHealthSummary,
  type UiRoleConventionRow,
} from "./types.js";
import { doesComponentNameMatchAtom } from "./uiShapes.js";

export function getPrimaryNodeEvidence(
  node: StructuralNode
): { filePath?: string; lineNumber?: number } {
  if (!node.evidence) return {};
  if (Array.isArray(node.evidence)) {
    const first = node.evidence.find((e) => Boolean(e?.filePath)) ?? node.evidence[0];
    return { filePath: first?.filePath, lineNumber: first?.lineNumber };
  }
  return {
    filePath: node.evidence.filePath,
    lineNumber: node.evidence.lineNumber,
  };
}

export function cleanNodeDisplayLabel(name: string): string {
  return name.replace(/^[A-Za-z0-9._\s/-]+:\s*/, "").trim();
}

export function matchUiRoleConvention(
  node: Pick<StructuralNode, "entityType"> & {
    name?: string;
    patternId?: string;
    metadata?: Record<string, unknown>;
  },
  filePath: string,
  options: {
    allowPathMatchForStructuralRoles?: boolean;
  } = {}
): UiRoleConventionRow | undefined {
  const entityType = node.entityType || "";
  const allowStructuralPathMatch = options.allowPathMatchForStructuralRoles !== false;
  const patternId =
    typeof node.patternId === "string" && node.patternId
      ? node.patternId
      : typeof (node.metadata as Record<string, unknown> | undefined)?.patternId === "string"
        ? ((node.metadata as Record<string, unknown>).patternId as string)
        : "";
  const cleanLabel = node.name ? cleanNodeDisplayLabel(node.name) : "";
  const isCustomHookName = /^use[A-Z0-9]/.test(cleanLabel);
  const normalizedPath = filePath.replace(/\\/g, "/");

  for (const row of UI_ROLE_CONVENTIONS) {
    if (row.entityTypes?.includes(entityType)) {
      return row;
    }
    if (
      patternId &&
      row.patternIdPrefixes?.some((prefix) => patternId.startsWith(prefix))
    ) {
      return row;
    }
    if (
      isCustomHookName &&
      (row.role === "ATOM" || row.role === "MOLECULE" || row.role === "ORGANISM")
    ) {
      continue;
    }
    if (
      (allowStructuralPathMatch || (row.role !== "ROUTE" && row.role !== "TEMPLATE")) &&
      row.filePathPatterns?.some((re) => re.test(normalizedPath))
    ) {
      return row;
    }
  }
  return undefined;
}

const INTERACTIVE_ATOM_TARGET_BY_TAG: Readonly<Record<string, string>> = {
  button: "Button",
  input: "Input",
  select: "Select",
  textarea: "Textarea",
};

export function classifyAtomicTier(params: {
  node: StructuralNode;
  filePath: string;
  jsxDomElementCount: number;
  jsxCustomComponentCount: number;
  stateHookCount: number;
  rendersInDegree: number;
  rendersOutDegree: number;
  domTags?: ReadonlySet<string>;
  isPrimaryInFile?: boolean;
}): {
  atomicTier: AtomicTier;
  classificationSource: AtomicClassificationSource;
  convention?: UiRoleConventionRow;
} {
  const {
    jsxDomElementCount,
    jsxCustomComponentCount,
    stateHookCount,
    rendersOutDegree,
    domTags,
  } = params;
  const cleanLabel = cleanNodeDisplayLabel(params.node.name);

  // Detect chrome-wrapped interactive controls (e.g. labeled trigger slot or stepper wrapping raw `<button>`/`<input>`)
  let hasChromeAroundInteractiveControl = false;
  if (domTags && domTags.size > 0) {
    for (const [tag, targetAtom] of Object.entries(INTERACTIVE_ATOM_TARGET_BY_TAG)) {
      if (
        domTags.has(tag) &&
        !doesComponentNameMatchAtom(cleanLabel, targetAtom) &&
        !doesComponentNameMatchAtom(cleanLabel, "Switch") &&
        !doesComponentNameMatchAtom(cleanLabel, "Checkbox") &&
        jsxDomElementCount >= 2
      ) {
        hasChromeAroundInteractiveControl = true;
        break;
      }
    }
  }

  const matchedConv = matchUiRoleConvention(params.node, params.filePath, {
    allowPathMatchForStructuralRoles: params.isPrimaryInFile !== false,
  });
  if (matchedConv) {
    // Reclassify multi-element / chrome-wrapped components in `atoms/` directories to MOLECULE / ORGANISM
    // unless explicitly marked by framework AST entityType (`UI_ATOM`, `UI_PRIMITIVE`).
    const isExplicitAstAtomType = matchedConv.entityTypes?.includes(params.node.entityType || "");
    if (matchedConv.role === "ATOM" && !isExplicitAstAtomType) {
      if (
        rendersOutDegree >= 3 ||
        jsxCustomComponentCount >= 3 ||
        jsxDomElementCount >= 22 ||
        stateHookCount >= 3
      ) {
        return {
          atomicTier: "ORGANISM",
          classificationSource: "renders-topology",
          convention: matchedConv,
        };
      }
      if (
        rendersOutDegree > 0 ||
        jsxCustomComponentCount > 0 ||
        jsxDomElementCount >= 6 ||
        hasChromeAroundInteractiveControl
      ) {
        return {
          atomicTier: "MOLECULE",
          classificationSource: "ast-footprint",
          convention: matchedConv,
        };
      }
    }
    return {
      atomicTier: matchedConv.role,
      classificationSource: "convention-table",
      convention: matchedConv,
    };
  }

  if (jsxDomElementCount === 0 && jsxCustomComponentCount === 0) {
    return {
      atomicTier: "UTILITY",
      classificationSource: "ast-footprint",
    };
  }

  if (
    rendersOutDegree >= 3 ||
    jsxCustomComponentCount >= 3 ||
    jsxDomElementCount >= 22 ||
    stateHookCount >= 3
  ) {
    return {
      atomicTier: "ORGANISM",
      classificationSource: rendersOutDegree >= 3 ? "renders-topology" : "ast-footprint",
    };
  }

  if (
    rendersOutDegree === 0 &&
    jsxCustomComponentCount === 0 &&
    jsxDomElementCount > 0 &&
    jsxDomElementCount <= 6 &&
    stateHookCount <= 1 &&
    !hasChromeAroundInteractiveControl
  ) {
    return {
      atomicTier: "ATOM",
      classificationSource: "renders-topology",
    };
  }

  return {
    atomicTier: "MOLECULE",
    classificationSource: rendersOutDegree > 0 ? "renders-topology" : "ast-footprint",
  };
}

export function inferSuggestedComponentName(
  rootTag: string,
  canonicalSignature: string,
  elementCount: number
): { name: string; tier: "ATOM" | "MOLECULE" | "ORGANISM"; confidence: "medium" | "low" } {
  const pascal = (raw: string): string =>
    raw
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map((w) => w[0]!.toUpperCase() + w.slice(1))
      .join("");
  const tier: "MOLECULE" | "ORGANISM" = elementCount >= 10 ? "ORGANISM" : "MOLECULE";

  const customNames: string[] = [];
  for (const m of canonicalSignature.matchAll(
    /(?:^|[(,>])([A-Z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)?)/g
  )) {
    const n = m[1]!.replace(/\./g, "");
    if (!customNames.includes(n)) customNames.push(n);
  }
  if (customNames.length >= 2) {
    return { name: customNames.slice(0, 3).join(""), tier, confidence: "medium" };
  }

  const classMatch = rootTag.match(/\.([a-zA-Z0-9_-]+)/);
  if (classMatch?.[1]) {
    const clean = pascal(classMatch[1].split("__")[0]!.split("--")[0]!);
    if (clean) return { name: clean, tier, confidence: "medium" };
  }
  if (/^[A-Z]/.test(rootTag)) {
    return { name: `${pascal(rootTag.split("[")[0]!)}Block`, tier, confidence: "medium" };
  }
  const roleMatch = rootTag.match(/\[role=([a-z]+)\]/);
  if (roleMatch) {
    return { name: `${pascal(roleMatch[1]!)}Block`, tier, confidence: "low" };
  }
  return { name: `Extracted${pascal(rootTag.split("[")[0]!)}Block`, tier, confidence: "low" };
}

export function matchesDynamicPrefix(cls: string, dynamicPrefixes: Set<string>): boolean {
  for (const prefixPattern of dynamicPrefixes) {
    const cleanPrefix = prefixPattern.replace(/\*$/, "");
    if (cleanPrefix && cls.startsWith(cleanPrefix)) {
      return true;
    }
  }
  return false;
}

export interface AnalyzeDesignSystemOptions {
  /** Pre-resolved config. Default: loaded from `<repoPath>/chomp.config.json` (`designSystem` key). */
  resolvedConfig?: ResolvedDesignSystemConfig;
  /** Partial overrides merged over the file config and defaults (tests, programmatic use). */
  configOverrides?: Partial<DesignSystemConfig>;
}

/** Resolves the effective atom catalog from config (`defaults` + declared definitions, `extend`, or `replace`). */
export function resolveAtomCatalog(config: DesignSystemConfig): AtomDefinition[] {
  const declared = config.atoms.definitions;
  if (config.atoms.catalog === "replace") return [...declared];
  const declaredNames = new Set(declared.map((d) => d.name.toLowerCase()));
  return [
    ...declared,
    ...DEFAULT_ATOM_CATALOG.filter((d) => !declaredNames.has(d.name.toLowerCase())),
  ];
}

export const UNSUPPORTED_UI_EXTENSIONS = [".sass", ".styl"];

export interface DirectHealthNode {
  entityId: string;
  label: string;
  filePath: string;
  directScore: number;
  directStatus: "healthy" | "warn" | "critical";
  directIssueCount: number;
}

/**
 * Cycle-safe weakest-link subtree health rollup over reachable `RENDERS` descendants.
 * Does not double-count descendant issues into `directIssueCount` (used for package totals).
 */
export function computeSubtreeHealth(
  nodes: ReadonlyMap<string, DirectHealthNode>,
  rendersOutById: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, SubtreeHealthSummary> {
  const out = new Map<string, SubtreeHealthSummary>();

  for (const [rootId, root] of nodes.entries()) {
    const visited = new Set<string>([rootId]);
    const queue: string[] = [];
    for (const childId of rendersOutById.get(rootId) ?? []) {
      if (!visited.has(childId) && nodes.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }

    let head = 0;
    let subtreeScore = root.directScore;
    let subtreeIssueCount = 0;
    const descendantOffenders: DescendantHealthOffender[] = [];

    while (head < queue.length) {
      const currId = queue[head++]!;
      const desc = nodes.get(currId);
      if (!desc) continue;

      if (desc.directScore < subtreeScore) subtreeScore = desc.directScore;
      subtreeIssueCount += desc.directIssueCount;
      if (desc.directIssueCount > 0 || desc.directScore < 100) {
        descendantOffenders.push({
          entityId: desc.entityId,
          label: desc.label,
          directScore: desc.directScore,
          directIssueCount: desc.directIssueCount,
          filePath: desc.filePath,
        });
      }

      for (const nextId of rendersOutById.get(currId) ?? []) {
        if (!visited.has(nextId) && nodes.has(nextId)) {
          visited.add(nextId);
          queue.push(nextId);
        }
      }
    }

    descendantOffenders.sort(
      (a, b) =>
        a.directScore - b.directScore ||
        b.directIssueCount - a.directIssueCount ||
        a.label.localeCompare(b.label)
    );

    const subtreeStatus: "healthy" | "warn" | "critical" =
      subtreeScore >= 85 ? "healthy" : subtreeScore >= 60 ? "warn" : "critical";

    out.set(rootId, {
      directScore: root.directScore,
      directStatus: root.directStatus,
      directIssueCount: root.directIssueCount,
      subtreeScore,
      subtreeStatus,
      subtreeIssueCount,
      descendantOffenders,
    });
  }

  return out;
}
