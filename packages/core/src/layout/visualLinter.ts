/**
 * Pure 2D spatial & geometric verifier for `LayoutData` payloads (`auditLayoutGeometry`,
 * `validateLayoutPayload`, `estimateNodeVisualHeight`).
 *
 * Zero DB, FS, or Express imports so it executes identically in `@chomp/core`,
 * `apps/cloud-layout-worker`, `@chomp/cli`, and `chomp-research`.
 */

import {
  estimateNodeVisualHeight,
  INGRESS_ENTITY_TYPES,
} from "./entityVocabulary.js";

export { estimateNodeVisualHeight };

export interface StationOverlapIssue {
  nodeAId: string;
  nodeALabel: string;
  nodeBId: string;
  nodeBLabel: string;
  packageName: string;
  boxA: { x: number; y: number; width: number; height: number };
  boxB: { x: number; y: number; width: number; height: number };
}

export interface PackageBoundsLeakIssue {
  nodeId: string;
  label: string;
  packageName: string;
  nodeBox: { x: number; y: number; width: number; height: number };
  packageBounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface MacroPackageOverlapIssue {
  packageA: string;
  packageB: string;
  reason: "AABB_OVERLAP" | "MACRO_CELL_COLLISION";
  detail: string;
}

export interface WireObstacleCollisionIssue {
  edgeId: string;
  kind: "INTRA_PACKAGE_CARD" | "CROSS_PACKAGE_BOX" | "MACRO_PACKAGE_CARD";
  blockerId: string;
  blockerLabel: string;
  packageName?: string;
}

export interface LayoutGeometryAuditReport {
  passed: boolean;
  placedStationCount: number;
  packageCount: number;
  placedEdgeCount: number;
  duplicateNodeIds: string[];
  duplicateInvariantKeys: string[];
  nonFiniteItems: string[];
  stationOverlaps: StationOverlapIssue[];
  packageBoundsLeaks: PackageBoundsLeakIssue[];
  macroPackageOverlaps: MacroPackageOverlapIssue[];
  wireCollisions: WireObstacleCollisionIssue[];
}

/**
 * Deterministic 2D spatial & geometric verifier for `LayoutData` payloads.
 * Catches visual rendering defects (overlapping station cards, overflowing multi-line/badge
 * card heights, package-box boundary leaks, stacked Macro System package cells, `NaN`/`Infinity`
 * coordinates, and orthogonal wires cutting through unrelated cards/packages) without needing
 * a human eye on the canvas.
 */
export function auditLayoutGeometry(payload: any): LayoutGeometryAuditReport {
  const report: LayoutGeometryAuditReport = {
    passed: true,
    placedStationCount: 0,
    packageCount: 0,
    placedEdgeCount: Array.isArray(payload?.edges) ? payload.edges.length : 0,
    duplicateNodeIds: [],
    duplicateInvariantKeys: [],
    nonFiniteItems: [],
    stationOverlaps: [],
    packageBoundsLeaks: [],
    macroPackageOverlaps: [],
    wireCollisions: [],
  };

  if (!payload || !Array.isArray(payload.nodes)) {
    report.passed = false;
    report.nonFiniteItems.push("Invalid layout payload: missing nodes array");
    return report;
  }

  const seenNodeIds = new Set<string>();
  const placedStations: Array<{
    node: any;
    pkg: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }> = [];

  for (const n of payload.nodes) {
    if (!n || typeof n.id !== "string") {
      report.nonFiniteItems.push("Node missing string id");
      continue;
    }
    if (seenNodeIds.has(n.id)) {
      report.duplicateNodeIds.push(n.id);
    } else {
      seenNodeIds.add(n.id);
    }

    const hasCoords = n.x !== undefined || n.y !== undefined;
    if (hasCoords) {
      const w = n.width ?? 240;
      const h = n.height ?? 36;
      if (
        !Number.isFinite(n.x) ||
        !Number.isFinite(n.y) ||
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        w <= 0 ||
        h <= 0
      ) {
        report.nonFiniteItems.push(
          `Node ${n.id} (${n.label ?? "unnamed"}) has invalid geometry (${n.x}, ${n.y}, ${w}x${h})`,
        );
        continue;
      }

      if (!n.isPackage && n.role !== "ISLAND") {
        const estimatedVisualH = estimateNodeVisualHeight(n);
        const effectiveH = Math.max(h, Number.isFinite(estimatedVisualH) ? estimatedVisualH : h);
        placedStations.push({
          node: n,
          pkg: String(n.packageLabel || getPackagePrefix(n.id) || ""),
          x: n.x,
          y: n.y,
          w,
          h: effectiveH,
        });
      }
    }
  }

  report.placedStationCount = placedStations.length;

  // Check invariantNodes uniqueness & finite dimensions
  if (Array.isArray(payload.invariantNodes)) {
    const seenInvKeys = new Set<string>();
    for (const inv of payload.invariantNodes) {
      if (!inv || typeof inv.id !== "string") continue;
      const key = `${inv.packageLabel ?? ""}::${inv.id}`;
      if (seenInvKeys.has(key)) {
        report.duplicateInvariantKeys.push(key);
      } else {
        seenInvKeys.add(key);
      }
    }
  }

  // Check packageBounds finite values, containment, AABB non-overlap, and Macro Grid (macroCol, macroRow) uniqueness
  const boundsEntries = Object.entries(payload.packageBounds ?? {}) as Array<[string, any]>;
  report.packageCount = boundsEntries.length;
  const validPkgBounds = new Map<
    string,
    { minX: number; minY: number; maxX: number; maxY: number; macroCol?: number; macroRow?: number }
  >();
  const seenMacroCells = new Map<string, string>();

  for (const [pkg, b] of boundsEntries) {
    if (
      !b ||
      !Number.isFinite(b.minX) ||
      !Number.isFinite(b.minY) ||
      !Number.isFinite(b.maxX) ||
      !Number.isFinite(b.maxY) ||
      b.maxX <= b.minX ||
      b.maxY <= b.minY
    ) {
      report.nonFiniteItems.push(
        `packageBounds["${pkg}"] has invalid bounds (${b?.minX}, ${b?.minY})..(${b?.maxX}, ${b?.maxY})`,
      );
      continue;
    }
    validPkgBounds.set(pkg, b);
    if (typeof b.macroCol === "number" && typeof b.macroRow === "number") {
      if (!Number.isFinite(b.macroCol) || !Number.isFinite(b.macroRow)) {
        report.nonFiniteItems.push(
          `packageBounds["${pkg}"] has non-finite macro cell (${b.macroCol}, ${b.macroRow})`,
        );
      } else {
        const cellKey = `${b.macroCol},${b.macroRow}`;
        const prevPkg = seenMacroCells.get(cellKey);
        if (prevPkg && prevPkg !== pkg) {
          report.macroPackageOverlaps.push({
            packageA: prevPkg,
            packageB: pkg,
            reason: "MACRO_CELL_COLLISION",
            detail: `Both packages occupy Macro Grid cell (${b.macroCol}, ${b.macroRow})`,
          });
        } else {
          seenMacroCells.set(cellKey, pkg);
        }
      }
    }
  }

  const validBoundsList = Array.from(validPkgBounds.entries());
  for (let i = 0; i < validBoundsList.length; i++) {
    const [pkgA, a] = validBoundsList[i]!;
    for (let j = i + 1; j < validBoundsList.length; j++) {
      const [pkgB, b] = validBoundsList[j]!;
      if (
        a.minX + 1 < b.maxX &&
        a.maxX - 1 > b.minX &&
        a.minY + 1 < b.maxY &&
        a.maxY - 1 > b.minY
      ) {
        report.macroPackageOverlaps.push({
          packageA: pkgA,
          packageB: pkgB,
          reason: "AABB_OVERLAP",
          detail: `Package boxes "${pkgA}" [${a.minX},${a.minY}..${a.maxX},${a.maxY}] and "${pkgB}" [${b.minX},${b.minY}..${b.maxX},${b.maxY}] overlap`,
        });
      }
    }
  }

  // Station card containment inside packageBounds + 2D AABB station-to-station overlap detection
  for (let i = 0; i < placedStations.length; i++) {
    const a = placedStations[i]!;
    if (a.pkg && validPkgBounds.has(a.pkg)) {
      const pb = validPkgBounds.get(a.pkg)!;
      if (
        a.x < pb.minX - 4 ||
        a.x + a.w > pb.maxX + 4 ||
        a.y < pb.minY - 4 ||
        a.y + a.h > pb.maxY + 4
      ) {
        report.packageBoundsLeaks.push({
          nodeId: a.node.id,
          label: String(a.node.label ?? a.node.id),
          packageName: a.pkg,
          nodeBox: { x: a.x, y: a.y, width: a.w, height: a.h },
          packageBounds: { minX: pb.minX, minY: pb.minY, maxX: pb.maxX, maxY: pb.maxY },
        });
      }
    }

    for (let j = i + 1; j < placedStations.length; j++) {
      const b = placedStations[j]!;
      if (
        a.x + 1 < b.x + b.w &&
        a.x + a.w - 1 > b.x &&
        a.y + 1 < b.y + b.h &&
        a.y + a.h - 1 > b.y
      ) {
        report.stationOverlaps.push({
          nodeAId: a.node.id,
          nodeALabel: String(a.node.label ?? a.node.id),
          nodeBId: b.node.id,
          nodeBLabel: String(b.node.label ?? b.node.id),
          packageName: a.pkg || b.pkg || "root",
          boxA: { x: a.x, y: a.y, width: a.w, height: a.h },
          boxB: { x: b.x, y: b.y, width: b.w, height: b.h },
        });
      }
    }
  }

  // Edge coordinate finiteness + wire-through-card / wire-through-foreign-package diagnostics
  const stationsByPkg = new Map<string, typeof placedStations>();
  for (const s of placedStations) {
    if (!stationsByPkg.has(s.pkg)) stationsByPkg.set(s.pkg, []);
    stationsByPkg.get(s.pkg)!.push(s);
  }

  for (const e of payload.edges ?? []) {
    const sec = e?.sections?.[0];
    if (!sec) continue;
    const pts = [sec.startPoint, ...(sec.bendPoints ?? []), sec.endPoint].filter(Boolean);
    let invalidPt = false;
    for (const pt of pts) {
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
        report.nonFiniteItems.push(`Edge ${e.id} has non-finite routing coordinate (${pt.x}, ${pt.y})`);
        invalidPt = true;
        break;
      }
    }
    if (invalidPt || pts.length < 2) continue;

    const srcPkg = getPackagePrefix(String(e.sourceId ?? ""));
    const tgtPkg = getPackagePrefix(String(e.targetId ?? ""));
    if (srcPkg && tgtPkg && srcPkg === tgtPkg) {
      const siblings = stationsByPkg.get(srcPkg) ?? [];
      let recorded = false;
      for (let k = 0; k < pts.length - 1 && !recorded; k++) {
        const p1 = pts[k]!;
        const p2 = pts[k + 1]!;
        const minX = Math.min(p1.x, p2.x);
        const maxX = Math.max(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const maxY = Math.max(p1.y, p2.y);
        for (const card of siblings) {
          if (card.node.id === e.sourceId || card.node.id === e.targetId) continue;
          if (
            maxX > card.x + 2 &&
            minX < card.x + card.w - 2 &&
            maxY > card.y + 2 &&
            minY < card.y + card.h - 2
          ) {
            report.wireCollisions.push({
              edgeId: String(e.id),
              kind: "INTRA_PACKAGE_CARD",
              blockerId: card.node.id,
              blockerLabel: String(card.node.label ?? card.node.id),
              packageName: srcPkg,
            });
            recorded = true;
            break;
          }
        }
      }
    } else if (srcPkg && tgtPkg && srcPkg !== tgtPkg) {
      let recorded = false;
      for (let k = 0; k < pts.length - 1 && !recorded; k++) {
        const p1 = pts[k]!;
        const p2 = pts[k + 1]!;
        const minX = Math.min(p1.x, p2.x);
        const maxX = Math.max(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const maxY = Math.max(p1.y, p2.y);
        for (const [pkg, box] of validBoundsList) {
          if (pkg === srcPkg || pkg === tgtPkg) continue;
          const renderedMinY = box.minY - 32;
          if (
            maxX > box.minX + 2 &&
            minX < box.maxX - 2 &&
            maxY > renderedMinY + 2 &&
            minY < box.maxY - 2
          ) {
            report.wireCollisions.push({
              edgeId: String(e.id),
              kind: "CROSS_PACKAGE_BOX",
              blockerId: pkg,
              blockerLabel: pkg,
            });
            recorded = true;
            break;
          }
        }
      }
    }
  }

  // Macro-Package Edge coordinate finiteness & obstacle-free gutter verification ([PAT-VIS-34])
  const MACRO_CARD_W = 280;
  const MACRO_CARD_H = 112;
  const MACRO_COL_STEP = 440;
  const MACRO_ROW_STEP = 180;
  const macroCardBoxes: Array<{
    pkg: string;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }> = [];
  for (const [pkg, box] of validBoundsList) {
    if (typeof box.macroCol === "number" && typeof box.macroRow === "number") {
      const minX = box.macroCol * MACRO_COL_STEP;
      const minY = box.macroRow * MACRO_ROW_STEP;
      macroCardBoxes.push({
        pkg,
        minX,
        maxX: minX + MACRO_CARD_W,
        minY,
        maxY: minY + MACRO_CARD_H,
      });
    }
  }

  for (const me of payload.macroEdges ?? []) {
    if (!Array.isArray(me?.points) || me.points.length < 2) continue;
    let invalidMacroPt = false;
    for (const pt of me.points) {
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
        report.nonFiniteItems.push(
          `Macro edge ${me.id} has non-finite routing coordinate (${pt?.x}, ${pt?.y})`,
        );
        invalidMacroPt = true;
        break;
      }
    }
    if (invalidMacroPt) continue;

    let recordedMacroCollision = false;
    for (let k = 0; k < me.points.length - 1 && !recordedMacroCollision; k++) {
      const p1 = me.points[k]!;
      const p2 = me.points[k + 1]!;
      const minX = Math.min(p1.x, p2.x);
      const maxX = Math.max(p1.x, p2.x);
      const minY = Math.min(p1.y, p2.y);
      const maxY = Math.max(p1.y, p2.y);

      for (const card of macroCardBoxes) {
        const isSrcExitSeg = card.pkg === me.sourcePkg && k === 0;
        const isTgtEntrySeg =
          card.pkg === me.targetPkg && k === me.points.length - 2;
        if (isSrcExitSeg || isTgtEntrySeg) continue;

        const inset =
          card.pkg === me.sourcePkg || card.pkg === me.targetPkg ? 2 : 0;
        if (
          maxX > card.minX + inset &&
          minX < card.maxX - inset &&
          maxY > card.minY + inset &&
          minY < card.maxY - inset
        ) {
          report.wireCollisions.push({
            edgeId: String(me.id),
            kind: "MACRO_PACKAGE_CARD",
            blockerId: card.pkg,
            blockerLabel: card.pkg,
          });
          recordedMacroCollision = true;
          break;
        }
      }
    }
  }

  report.passed =
    report.duplicateNodeIds.length === 0 &&
    report.duplicateInvariantKeys.length === 0 &&
    report.nonFiniteItems.length === 0 &&
    report.stationOverlaps.length === 0 &&
    report.packageBoundsLeaks.length === 0 &&
    report.macroPackageOverlaps.length === 0 &&
    report.wireCollisions.every((w) => w.kind !== "MACRO_PACKAGE_CARD");

  return report;
}

/**
 * Entity types removed by Ontology v4.0 (mirrors `REMOVED_ENTITY_TYPES` in
 * `@chomp/core`). None may survive to the layout payload.
 */
const REMOVED_ENTITY_TYPES = new Set(["FILE", "DIRECTORY"]);

/**
 * Extract the canonical v4 entity ID from a layout node ID (`pkg::originalId::rowN` or `originalId::STORY-N`).
 */
export function extractOriginalEntityIdFromLayoutNodeId(layoutNodeId: string): string {
  const parts = layoutNodeId.split("::");
  if (parts.length >= 3) return parts[1];
  if (parts.length === 2) return parts[1].startsWith("STORY-") ? parts[0] : parts[1];
  return layoutNodeId;
}

export function extractPackagePrefixFromLayoutNodeId(layoutNodeId: string): string {
  const parts = layoutNodeId.split("::");
  return parts.length >= 3 ? parts[0] : "";
}

function getOriginalId(layoutNodeId: string): string {
  return extractOriginalEntityIdFromLayoutNodeId(layoutNodeId);
}

function getPackagePrefix(layoutNodeId: string): string {
  return extractPackagePrefixFromLayoutNodeId(layoutNodeId);
}

/**
 * Validates a LayoutData payload against the Visual Rules Ledger.
 *
 * Rules enforced:
 *   - Ontology v4.0: No removed entityType (`FILE` / `DIRECTORY`) may survive to the layout payload.
 *   - Edge Integrity: Every edge `sourceId` and `targetId` must exist in `payload.nodes`.
 *   - `[PAT-VIS-07]` Dead-End Ingress: Any `INGRESS` contract node with 0 outgoing edges is flagged.
 *   - `[PAT-VIS-08]` No Self-Loop: Flow graphs must be acyclic at the node level; self-loop edges are flagged.
 */
export function validateLayoutPayload(payload: any): string[] {
  const errors: string[] = [];
  if (!payload || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
    return ["Rule Violation: Invalid layout payload structure"];
  }

  const validIds = new Set<string>(payload.nodes.map((n: any) => n.id));
  const outDegree = new Map<string, number>();
  for (const n of payload.nodes) {
    outDegree.set(n.id, 0);
  }

  for (const e of payload.edges) {
    if (!validIds.has(e.sourceId)) {
      errors.push(`Rule Violation: Edge ${e.id} has invalid sourceId ${e.sourceId}`);
    }
    if (!validIds.has(e.targetId)) {
      errors.push(`Rule Violation: Edge ${e.id} has invalid targetId ${e.targetId}`);
    }

    // [PAT-VIS-08] No Self-Loop rule
    const srcOrig = getOriginalId(e.sourceId);
    const tgtOrig = getOriginalId(e.targetId);
    const srcPkg = getPackagePrefix(e.sourceId);
    const tgtPkg = getPackagePrefix(e.targetId);
    if (e.sourceId === e.targetId || (srcOrig === tgtOrig && srcPkg === tgtPkg)) {
      errors.push(`Rule Violation [PAT-VIS-08]: Self-loop edge detected on ${e.sourceId} (${e.id})`);
    }

    outDegree.set(e.sourceId, (outDegree.get(e.sourceId) || 0) + 1);
  }

  for (const n of payload.nodes) {
    if (REMOVED_ENTITY_TYPES.has(n.entityType)) {
      errors.push(`Rule Violation: ${n.entityType} node found in layout (${n.label})`);
    }
    const isTopoNode = n.role !== undefined && n.role !== null;
    const declaresParent = n.parentId !== undefined && n.parentId !== null;
    if (!isTopoNode && !n.isPackage && declaresParent && !validIds.has(n.parentId)) {
      errors.push(`Rule Violation: Node ${n.label} has invalid parentId ${n.parentId}`);
    }

    // [PAT-VIS-07] Dead-End Ingress rule
    if (
      !n.isPackage &&
      n.role === "INGRESS" &&
      INGRESS_ENTITY_TYPES.has(n.entityType) &&
      (outDegree.get(n.id) || 0) === 0 &&
      (n.foldedFunctions?.length ?? 0) === 0
    ) {
      errors.push(
        `Rule Violation [PAT-VIS-07]: Dead-End Ingress "${n.label}" (${n.packageLabel || "root"}) has 0 outgoing edges`,
      );
    }
  }

  // 2D Spatial & Geometric Invariants (finite coords, unique IDs, card non-overlap, package bounds containment, Macro Grid cell uniqueness)
  const geometry = auditLayoutGeometry(payload);
  for (const dupId of geometry.duplicateNodeIds) {
    errors.push(`Rule Violation: Duplicate layout node ID "${dupId}"`);
  }
  for (const dupInv of geometry.duplicateInvariantKeys) {
    errors.push(`Rule Violation: Duplicate invariant node "${dupInv}"`);
  }
  for (const item of geometry.nonFiniteItems) {
    errors.push(`Rule Violation: ${item}`);
  }
  for (const ov of geometry.stationOverlaps) {
    errors.push(
      `Rule Violation [PAT-VIS-17]: Overlapping station cards in "${ov.packageName}": "${ov.nodeALabel}" (${ov.boxA.x},${ov.boxA.y} ${ov.boxA.width}x${ov.boxA.height}) collides with "${ov.nodeBLabel}" (${ov.boxB.x},${ov.boxB.y} ${ov.boxB.width}x${ov.boxB.height})`,
    );
  }
  for (const leak of geometry.packageBoundsLeaks) {
    errors.push(
      `Rule Violation: Station "${leak.label}" (${leak.nodeBox.x},${leak.nodeBox.y} ${leak.nodeBox.width}x${leak.nodeBox.height}) leaks outside packageBounds["${leak.packageName}"]`,
    );
  }
  for (const macroOv of geometry.macroPackageOverlaps) {
    errors.push(`Rule Violation: ${macroOv.detail}`);
  }
  for (const wc of geometry.wireCollisions) {
    if (wc.kind === "MACRO_PACKAGE_CARD") {
      errors.push(
        `Rule Violation [PAT-VIS-34]: Macro edge "${wc.edgeId}" crosses intermediate package card "${wc.blockerLabel}"`,
      );
    }
  }

  return errors;
}
