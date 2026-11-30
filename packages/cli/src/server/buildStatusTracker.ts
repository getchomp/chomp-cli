import { ansi } from "../utils/branding.js";

export type LayoutBuildStageId =
  | "extracting_ast"
  | "tracing_stories"
  | "zip_merge"
  | "mapping_grid"
  | "computing_health_diff";

export interface LayoutBuildStageDef {
  id: LayoutBuildStageId;
  step: number;
  total: number;
  label: string;
}

export const LAYOUT_BUILD_STAGES: readonly LayoutBuildStageDef[] = [
  { id: "extracting_ast", step: 1, total: 5, label: "Reading repository structure..." },
  { id: "tracing_stories", step: 2, total: 5, label: "Connecting routes & functions..." },
  { id: "zip_merge", step: 3, total: 5, label: "Consolidating shared flows..." },
  { id: "mapping_grid", step: 4, total: 5, label: "Arranging codebase map..." },
  { id: "computing_health_diff", step: 5, total: 5, label: "Finalizing health checks..." },
];

export interface LayoutBuildStatusSnapshot {
  connected: true;
  state: "idle" | "building" | "ready" | "error";
  building: boolean;
  repoName: string;
  branchName?: string;
  diffMode: boolean;
  stageId: LayoutBuildStageId | null;
  stageLabel: string;
  step: number;
  totalSteps: number;
  contractCount?: number;
  packageCount?: number;
  startedAt?: number;
  updatedAt: number;
  durationMs?: number;
  error?: string;
}

export interface BuildStatusTracker {
  getSnapshot: () => LayoutBuildStatusSnapshot;
  begin: (meta: {
    repoName: string;
    branchName?: string;
    diffMode: boolean;
    contractCount?: number;
    packageCount?: number;
  }) => void;
  advance: (stage: LayoutBuildStageDef) => void;
  complete: (durationMs: number) => void;
  fail: (errorMessage: string) => void;
  subscribe: (listener: (snap: LayoutBuildStatusSnapshot) => void) => () => void;
}

export function createBuildStatusTracker(initialRepoName = "repository"): BuildStatusTracker {
  let snapshot: LayoutBuildStatusSnapshot = {
    connected: true,
    state: "idle",
    building: false,
    repoName: initialRepoName,
    diffMode: false,
    stageId: null,
    stageLabel: "Idle",
    step: 0,
    totalSteps: LAYOUT_BUILD_STAGES.length,
    updatedAt: Date.now(),
  };
  const listeners = new Set<(snap: LayoutBuildStatusSnapshot) => void>();

  const notify = () => {
    for (const fn of listeners) {
      try {
        fn(snapshot);
      } catch {
        // Ignore listener errors
      }
    }
  };

  return {
    getSnapshot: () => ({ ...snapshot }),
    begin: ({ repoName, branchName, diffMode, contractCount, packageCount }) => {
      const first = LAYOUT_BUILD_STAGES[0];
      const now = Date.now();
      snapshot = {
        connected: true,
        state: "building",
        building: true,
        repoName,
        ...(branchName ? { branchName } : {}),
        diffMode,
        stageId: first.id,
        stageLabel: first.label,
        step: first.step,
        totalSteps: first.total,
        ...(typeof contractCount === "number" ? { contractCount } : {}),
        ...(typeof packageCount === "number" ? { packageCount } : {}),
        startedAt: now,
        updatedAt: now,
      };
      notify();
    },
    advance: (stage) => {
      snapshot = {
        ...snapshot,
        state: "building",
        building: true,
        stageId: stage.id,
        stageLabel: stage.label,
        step: stage.step,
        totalSteps: stage.total,
        updatedAt: Date.now(),
      };
      notify();
    },
    complete: (durationMs) => {
      snapshot = {
        ...snapshot,
        state: "ready",
        building: false,
        stageId: "computing_health_diff",
        stageLabel: "Ready",
        step: LAYOUT_BUILD_STAGES.length,
        totalSteps: LAYOUT_BUILD_STAGES.length,
        durationMs,
        updatedAt: Date.now(),
      };
      delete snapshot.error;
      notify();
    },
    fail: (errorMessage) => {
      snapshot = {
        ...snapshot,
        state: "error",
        building: false,
        error: errorMessage,
        updatedAt: Date.now(),
      };
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Subscribes a live single-line TTY spinner to layout build stage transitions.
 */
export function attachTtyBuildProgressSpinner(statusTracker: BuildStatusTracker): () => void {
  const chompSpinnerFrames = ["◐", "◓", "◑", "◒"];
  let ttyProgressActive = false;

  return statusTracker.subscribe((snap) => {
    if (!process.stdout.isTTY) return;
    if (snap.building) {
      ttyProgressActive = true;
      const frame = chompSpinnerFrames[(snap.step - 1) % chompSpinnerFrames.length];
      const modeLabel = snap.diffMode ? " · diff" : "";
      process.stdout.write(
        `\r\x1b[2K  ${ansi.yellowBold(frame)} ${ansi.bold("Chomping layout")} ${ansi.dim(`(${snap.repoName}${modeLabel})`)}  ${ansi.cyan(`[${snap.step}/${snap.totalSteps}]`)} ${snap.stageLabel}...`,
      );
    } else if (ttyProgressActive) {
      ttyProgressActive = false;
      process.stdout.write("\r\x1b[2K");
    }
  });
}
