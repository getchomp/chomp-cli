/**
 * packages/mcp/src/designSystem/merges.ts
 *
 * Persisted merge tracker for the `design-system` plugin catalog:
 * records redundant components, color tokens, and typography tokens
 * marked to merge into a canonical target, stored under
 * `.chomp/plugins/design-system/merge-decisions.json`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type DesignSystemMergeKind = "component" | "color" | "typography";

export interface DesignSystemMergeDecision {
  /** Deterministic identifier `${kind}:${sourceId}->${targetId}`. */
  id: string;
  kind: DesignSystemMergeKind;
  /** ID of the redundant component (`entityId`) or token (`--token-name`) that needs to be merged. */
  sourceId: string;
  sourceLabel: string;
  sourceFilePath?: string;
  sourceLineNumber?: number;
  /** Canonical component `entityId` or token `--name` to merge INTO. */
  targetId: string;
  targetLabel: string;
  targetFilePath?: string;
  similarity?: number;
  sharedSignals?: string[];
  note?: string;
  createdAt: string;
}

export interface DesignSystemMergeStore {
  schemaVersion: 1;
  updatedAt: string;
  decisions: DesignSystemMergeDecision[];
}

export const DEFAULT_MERGE_DECISIONS_REL = ".chomp/plugins/design-system/merge-decisions.json";

export function resolveMergeDecisionsPath(repoPath: string): string {
  return resolve(repoPath, DEFAULT_MERGE_DECISIONS_REL);
}

export function buildMergeDecisionId(
  kind: DesignSystemMergeKind,
  sourceId: string,
  targetId: string
): string {
  return `${kind}:${sourceId}->${targetId}`;
}

export function readMergeDecisions(repoPath: string): DesignSystemMergeDecision[] {
  const filePath = resolveMergeDecisionsPath(repoPath);
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DesignSystemMergeStore> | DesignSystemMergeDecision[];
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.decisions)
        ? parsed.decisions
        : [];
    return list.filter(
      (d): d is DesignSystemMergeDecision =>
        Boolean(
          d &&
            typeof d === "object" &&
            typeof d.id === "string" &&
            (d.kind === "component" || d.kind === "color" || d.kind === "typography") &&
            typeof d.sourceId === "string" &&
            typeof d.targetId === "string"
        )
    );
  } catch {
    return [];
  }
}

function writeMergeDecisions(repoPath: string, decisions: DesignSystemMergeDecision[]): void {
  const filePath = resolveMergeDecisionsPath(repoPath);
  mkdirSync(dirname(filePath), { recursive: true });
  const store: DesignSystemMergeStore = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    decisions,
  };
  writeFileSync(filePath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

export interface UpsertMergeDecisionInput {
  kind: DesignSystemMergeKind;
  sourceId: string;
  sourceLabel: string;
  sourceFilePath?: string;
  sourceLineNumber?: number;
  targetId: string;
  targetLabel: string;
  targetFilePath?: string;
  similarity?: number;
  sharedSignals?: string[];
  note?: string;
}

export function upsertMergeDecision(
  repoPath: string,
  input: UpsertMergeDecisionInput
): { decision: DesignSystemMergeDecision; decisions: DesignSystemMergeDecision[] } {
  const existing = readMergeDecisions(repoPath);
  const id = buildMergeDecisionId(input.kind, input.sourceId, input.targetId);
  const decision: DesignSystemMergeDecision = {
    id,
    kind: input.kind,
    sourceId: input.sourceId,
    sourceLabel: input.sourceLabel,
    ...(input.sourceFilePath ? { sourceFilePath: input.sourceFilePath } : {}),
    ...(input.sourceLineNumber !== undefined ? { sourceLineNumber: input.sourceLineNumber } : {}),
    targetId: input.targetId,
    targetLabel: input.targetLabel,
    ...(input.targetFilePath ? { targetFilePath: input.targetFilePath } : {}),
    ...(typeof input.similarity === "number" ? { similarity: input.similarity } : {}),
    ...(input.sharedSignals && input.sharedSignals.length > 0
      ? { sharedSignals: input.sharedSignals }
      : {}),
    ...(input.note ? { note: input.note } : {}),
    createdAt: new Date().toISOString(),
  };

  // One active merge target per `(kind, sourceId)` so changing merge target replaces cleanly.
  const next = existing.filter(
    (d) => !(d.kind === input.kind && d.sourceId === input.sourceId) && d.id !== id
  );
  next.push(decision);
  next.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.sourceLabel.localeCompare(b.sourceLabel) ||
      a.targetLabel.localeCompare(b.targetLabel)
  );
  writeMergeDecisions(repoPath, next);
  return { decision, decisions: next };
}

export function removeMergeDecision(
  repoPath: string,
  idOrSourceId: string,
  kind?: DesignSystemMergeKind
): { removed: boolean; decisions: DesignSystemMergeDecision[] } {
  const existing = readMergeDecisions(repoPath);
  const next = existing.filter((d) => {
    if (d.id === idOrSourceId) return false;
    if (d.sourceId === idOrSourceId && (!kind || d.kind === kind)) return false;
    return true;
  });
  const removed = next.length !== existing.length;
  if (removed) {
    writeMergeDecisions(repoPath, next);
  }
  return { removed, decisions: next };
}
