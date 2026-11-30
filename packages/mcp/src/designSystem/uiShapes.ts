/**
 * packages/mcp/src/designSystem/uiShapes.ts
 *
 * Authorized atom ownership checks, sibling atom overlap detection, and
 * stateful UI shape detection (`Tabs`, `SegmentedControl`, `BadgePill`)
 * with anti-double-counting absorption of inner raw `<button>` hits.
 */

import type { ScannedComponentBucket } from "./astScanner.js";
import type { AtomDefinition } from "./config.js";
import type { ParsedCssRule } from "./cssParser.js";
import {
  extractStyleVectorFromClassesAndInline,
  extractStyleVectorFromCssRule,
  type TokenLookupMaps,
} from "./styleVectors.js";
import type {
  AtomicTier,
  SiblingAtomOverlapFinding,
  StylePropertyVector,
  UnextractedUiShapeFinding,
} from "./types.js";

function normalizeName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

const ATOM_TARGET_ALIASES: Record<string, string[]> = {
  button: ["button", "btn", "iconbutton", "cta"],
  badge: ["badge", "pill", "chip", "tag", "statuspill"],
  input: ["input", "textfield", "textinput", "searchinput"],
  select: ["select", "dropdown", "combobox"],
  textarea: ["textarea", "multilineinput"],
  checkbox: ["checkbox", "check"],
  switch: ["switch", "toggle"],
  tabs: ["tabs", "tablist", "tabstrip"],
  segmentedcontrol: ["segmentedcontrol", "segmented", "togglegroup", "switcher"],
  modal: ["modal", "dialog", "sheet", "popup"],
  link: ["link", "anchor", "navlink"],
};

export function doesComponentNameMatchAtom(componentName: string, atomTarget: string): boolean {
  const normComp = normalizeName(componentName);
  const normAtom = normalizeName(atomTarget);
  if (!normComp || !normAtom) return false;
  if (normComp === normAtom || normComp.endsWith(normAtom)) return true;
  const aliases = ATOM_TARGET_ALIASES[normAtom] ?? [normAtom];
  return aliases.some(
    (alias) => normComp === alias || normComp.endsWith(alias) || normComp.startsWith(`${alias}primitive`)
  );
}

/**
 * Determines whether a component is an **authorized owner** of a raw DOM primitive (`atomTarget`).
 * Placing a multi-element wrapper (like a labeled trigger slot, stepper, or drawer row) inside
 * an `atoms/` file no longer blanket-exempts it from atom reuse audits.
 */
export function isAuthorizedAtomOwner(params: {
  componentName: string;
  atomicTier: AtomicTier;
  atomTarget: string;
  jsxDomElementCount: number;
  jsxCustomComponentCount: number;
  canonicalAtomsByTarget: ReadonlyMap<string, string>;
}): boolean {
  if (params.atomicTier !== "ATOM") return false;
  if (params.jsxCustomComponentCount > 0) return false;

  const targetLower = params.atomTarget.toLowerCase();
  // Pure compact leaf matching its own semantic atom role is authorized
  if (doesComponentNameMatchAtom(params.componentName, params.atomTarget)) {
    const canonical = params.canonicalAtomsByTarget.get(targetLower);
    // If another canonical atom owns this role (e.g. `Badge` vs `DiffBadge`), only the canonical one is authorized
    if (canonical && canonical.toLowerCase() !== params.componentName.toLowerCase()) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Picks the canonical shared component name for each `atomTarget` across the repo
 * (prefers exact name match, then `ATOM` tier with highest in-degree / lowest DOM bloat).
 */
export function resolveCanonicalAtomsByTarget(
  profiles: ReadonlyArray<{
    name: string;
    label: string;
    entityId: string;
    atomicTier: AtomicTier;
    usageCount: number;
    filePath: string;
    domTags: ReadonlySet<string>;
    jsxDomElementCount: number;
  }>,
  atomCatalog: readonly AtomDefinition[]
): Map<string, { name: string; label: string; entityId: string; filePath: string }> {
  const canonical = new Map<
    string,
    { name: string; label: string; entityId: string; filePath: string; score: number }
  >();

  const targetNames = [
    ...new Set([...atomCatalog.map((d) => d.name), "Badge", "Tabs", "SegmentedControl"]),
  ];

  for (const p of profiles) {
    if (p.atomicTier !== "ATOM" && p.atomicTier !== "MOLECULE") continue;
    for (const targetName of targetNames) {
      if (!doesComponentNameMatchAtom(p.label, targetName)) continue;
      const exactMatch = normalizeName(p.label) === normalizeName(targetName) ? 100 : 0;
      const atomTierBonus = p.atomicTier === "ATOM" ? 50 : 0;
      const usageBonus = Math.min(30, p.usageCount * 2);
      const compactBonus = p.jsxDomElementCount <= 4 ? 10 : 0;
      const score = exactMatch + atomTierBonus + usageBonus + compactBonus;
      const targetKey = targetName.toLowerCase();
      const prev = canonical.get(targetKey);
      if (!prev || score > prev.score) {
        canonical.set(targetKey, {
          name: p.label,
          label: p.label,
          entityId: p.entityId,
          filePath: p.filePath,
          score,
        });
      }
    }
  }

  const out = new Map<string, { name: string; label: string; entityId: string; filePath: string }>();
  for (const [k, v] of canonical.entries()) {
    out.set(k, { name: v.name, label: v.label, entityId: v.entityId, filePath: v.filePath });
  }
  return out;
}

export interface UiShapesAuditInput {
  entityId: string;
  name: string;
  label: string;
  filePath: string;
  lineNumber?: number;
  atomicTier: AtomicTier;
  usageCount: number;
  bucket: ScannedComponentBucket;
}

function parseVectorPx(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^(-?\d*\.?\d+)px$/i.exec(raw.trim());
  return m ? Number(m[1]) : undefined;
}

function isPillStyleVector(
  vec: StylePropertyVector | undefined,
  classes: readonly string[]
): boolean {
  if (classes.includes("rounded-full")) return true;
  if (!vec) return false;
  const radiusPx = parseVectorPx(vec.borderRadius);
  if (radiusPx !== undefined && radiusPx >= 999) return true;
  const heightPx = parseVectorPx(vec.height) ?? parseVectorPx(vec.minHeight);
  const fontSizePx = parseVectorPx(vec.fontSize);
  const hasChrome = Boolean(vec.background || vec.borderWidth || vec.borderColor);
  if (!hasChrome) return false;
  if (heightPx !== undefined && heightPx <= 22 && (fontSizePx === undefined || fontSizePx <= 11.5)) {
    return true;
  }
  if (fontSizePx !== undefined && fontSizePx <= 10.5 && radiusPx !== undefined && radiusPx >= 3) {
    return true;
  }
  return false;
}

export interface UiShapesAuditResult {
  /** Component entityId -> set of rawDomPrimitives array indices suppressed because they live inside an extracted shape candidate. */
  suppressedRawDomIndicesByEntity: Map<string, Set<number>>;
  unextractedShapesByEntity: Map<string, UnextractedUiShapeFinding[]>;
  siblingAtomOverlapsByEntity: Map<string, SiblingAtomOverlapFinding[]>;
  allUnextractedShapes: UnextractedUiShapeFinding[];
  allSiblingAtomOverlaps: SiblingAtomOverlapFinding[];
}

export function analyzeUiShapesAndSiblingOverlaps(params: {
  components: readonly UiShapesAuditInput[];
  canonicalAtomsByTarget: ReadonlyMap<
    string,
    { name: string; label: string; entityId: string; filePath: string }
  >;
  cssRulesByClass: ReadonlyMap<string, ParsedCssRule[]>;
  tokenMaps: TokenLookupMaps;
}): UiShapesAuditResult {
  const suppressedRawDomIndicesByEntity = new Map<string, Set<number>>();
  const unextractedShapesByEntity = new Map<string, UnextractedUiShapeFinding[]>();
  const siblingAtomOverlapsByEntity = new Map<string, SiblingAtomOverlapFinding[]>();
  const allUnextractedShapes: UnextractedUiShapeFinding[] = [];
  const allSiblingAtomOverlaps: SiblingAtomOverlapFinding[] = [];

  // 1. Pre-count shapeKind occurrences across components
  const shapeComponentSets: Record<"Tabs" | "SegmentedControl" | "BadgePill", Set<string>> = {
    Tabs: new Set(),
    SegmentedControl: new Set(),
    BadgePill: new Set(),
  };

  for (const comp of params.components) {
    for (const cand of comp.bucket.uiShapeCandidates) {
      if (cand.shapeKind === "BadgePill" && doesComponentNameMatchAtom(comp.name, "Badge")) {
        continue;
      }
      if (cand.shapeKind === "Tabs" && doesComponentNameMatchAtom(comp.name, "Tabs")) {
        continue;
      }
      if (
        cand.shapeKind === "SegmentedControl" &&
        doesComponentNameMatchAtom(comp.name, "SegmentedControl")
      ) {
        continue;
      }
      shapeComponentSets[cand.shapeKind].add(comp.entityId);
    }
  }

  const resolveCandidateStyleVector = (
    classes: readonly string[],
    inlineStyle: Record<string, string>
  ): StylePropertyVector | undefined => {
    const merged: StylePropertyVector = {};
    for (const c of classes) {
      for (const r of params.cssRulesByClass.get(c) ?? []) {
        Object.assign(merged, extractStyleVectorFromCssRule(r, params.tokenMaps));
      }
    }
    Object.assign(merged, extractStyleVectorFromClassesAndInline(classes, inlineStyle, params.tokenMaps));
    return Object.keys(merged).length > 0 ? merged : undefined;
  };

  for (const comp of params.components) {
    const b = comp.bucket;

    // 2. Sibling Atom Overlap detection:
    // (a) ATOM/MOLECULE named like an alias (e.g. `DiffBadge`) without rendering the canonical atom (`Badge`)
    for (const [targetLower, canonical] of params.canonicalAtomsByTarget.entries()) {
      if (canonical.entityId === comp.entityId) continue;
      if (b.renderedComponents.has(canonical.name) || b.renderedComponents.has(canonical.label)) {
        continue;
      }
      const isBadgeLikeAtom =
        targetLower === "badge" &&
        comp.atomicTier === "ATOM" &&
        doesComponentNameMatchAtom(comp.name, "Badge");
      const isButtonLikeAtom =
        targetLower === "button" &&
        comp.atomicTier === "ATOM" &&
        b.rawDomPrimitives.some((p) => p.atomicTarget.toLowerCase() === "button") &&
        !doesComponentNameMatchAtom(comp.name, "Button");

      if (isBadgeLikeAtom || isButtonLikeAtom) {
        const finding: SiblingAtomOverlapFinding = {
          componentName: comp.label,
          entityId: comp.entityId,
          atomTarget: targetLower === "badge" ? "Badge" : "Button",
          tagOrRole: isBadgeLikeAtom ? "badge-pill" : "<button>",
          existingSharedComponent: canonical.label,
          filePath: comp.filePath,
          lineNumber: comp.lineNumber ?? b.lineNumber,
          snippet: b.rootElement?.snippet ?? "",
          reason: isBadgeLikeAtom
            ? `'${comp.label}' implements an independent pill/badge ATOM while canonical '${canonical.label}' exists; parameterize and compose '${canonical.label}' instead.`
            : `'${comp.label}' renders a raw <button> ATOM without composing canonical '${canonical.label}'.`,
        };
        let list = siblingAtomOverlapsByEntity.get(comp.entityId);
        if (!list) {
          list = [];
          siblingAtomOverlapsByEntity.set(comp.entityId, list);
        }
        list.push(finding);
        allSiblingAtomOverlaps.push(finding);
      }
    }

    // 3. Process unextracted UI shapes & absorb inner raw buttons to prevent double counting
    const suppressedSet = new Set<number>();
    const offsetToIndices = new Map<number, number[]>();
    for (let i = 0; i < b.rawDomOffsets.length; i++) {
      const off = b.rawDomOffsets[i]!;
      let arr = offsetToIndices.get(off);
      if (!arr) {
        arr = [];
        offsetToIndices.set(off, arr);
      }
      arr.push(i);
    }

    const compShapes: UnextractedUiShapeFinding[] = [];
    for (const cand of b.uiShapeCandidates) {
      if (cand.shapeKind === "Tabs" && doesComponentNameMatchAtom(comp.name, "Tabs")) continue;
      if (
        cand.shapeKind === "SegmentedControl" &&
        doesComponentNameMatchAtom(comp.name, "SegmentedControl")
      ) {
        continue;
      }
      if (cand.shapeKind === "BadgePill" && doesComponentNameMatchAtom(comp.name, "Badge")) {
        continue;
      }

      const targetAtomKey =
        cand.shapeKind === "Tabs"
          ? "tabs"
          : cand.shapeKind === "SegmentedControl"
            ? "segmentedcontrol"
            : "badge";
      const existingCanonical = params.canonicalAtomsByTarget.get(targetAtomKey);
      const sharedAtomExists =
        Boolean(existingCanonical && existingCanonical.entityId !== comp.entityId);

      const styleVector = resolveCandidateStyleVector(
        cand.itemClasses.length > 0 ? cand.itemClasses : cand.containerClasses,
        cand.inlineStyle
      );

      if (
        cand.shapeKind === "BadgePill" &&
        !isPillStyleVector(styleVector, cand.containerClasses)
      ) {
        continue;
      }

      // Single inline pill span without `<Badge>` and only 1 site isn't a hard bypass warning
      if (
        cand.shapeKind === "BadgePill" &&
        !sharedAtomExists &&
        shapeComponentSets.BadgePill.size < 2 &&
        !cand.containerClasses.includes("rounded-full")
      ) {
        continue;
      }

      // Suppress inner raw button hits for Tabs / SegmentedControl into this single shape finding
      for (const btnOff of cand.absorbedButtonStarts) {
        for (const idx of offsetToIndices.get(btnOff) ?? []) {
          suppressedSet.add(idx);
        }
      }

      const occCount = shapeComponentSets[cand.shapeKind].size;
      const tone: "info" | "warn" = sharedAtomExists || occCount >= 2 ? "warn" : "info";

      const finding: UnextractedUiShapeFinding = {
        shapeKind: cand.shapeKind,
        componentName: comp.label,
        entityId: comp.entityId,
        filePath: cand.filePath,
        lineNumber: cand.lineNumber,
        snippet: cand.snippet,
        sharedAtomExists,
        ...(existingCanonical ? { existingSharedComponent: existingCanonical.label } : {}),
        tone,
        ...(cand.variantCount !== undefined ? { variantCount: cand.variantCount } : {}),
        ...(styleVector ? { styleVector } : {}),
        detail: sharedAtomExists
          ? `Unextracted ${cand.shapeKind} control inline in '${comp.label}' bypasses existing '${existingCanonical!.label}' atom.`
          : occCount >= 2
            ? `Repeated ${cand.shapeKind} pattern across ${occCount} components — extract a shared <${cand.shapeKind}> atom.`
            : `Single-site ${cand.shapeKind} pattern inside '${comp.label}' — extract when reused across >= 2 surfaces.`,
      };
      compShapes.push(finding);
      allUnextractedShapes.push(finding);
    }

    if (suppressedSet.size > 0) {
      suppressedRawDomIndicesByEntity.set(comp.entityId, suppressedSet);
    }
    if (compShapes.length > 0) {
      unextractedShapesByEntity.set(comp.entityId, compShapes);
    }
  }

  return {
    suppressedRawDomIndicesByEntity,
    unextractedShapesByEntity,
    siblingAtomOverlapsByEntity,
    allUnextractedShapes,
    allSiblingAtomOverlaps,
  };
}
