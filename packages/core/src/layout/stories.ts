/**
 * packages/core/src/layout/stories.ts
 *
 * Pure schema types and branch-matching / manifest-merging utilities for
 * Guided Flows (Multi-Story Playlists) (`.chomp/stories.json` git-ignored default, optional committed `chomp.stories.json`).
 *
 * Zero DB, FS, or Express imports so it executes identically in `@getchomp/core`,
 * `@getchomp/cli`, `@getchomp/mcp`, and `@chomp/web`.
 */

export interface GuidedFlowNodeSelector {
  /** Optional owning package / DEPLOYMENT_UNIT short or scoped name (e.g. "api", "@acme/api"). */
  packageName?: string;
  /** Clean symbol or route name (e.g. "handleSyncRequest", "POST /api/sync"). */
  symbolName?: string;
  /** Repo-relative file path substring (e.g. "packages/server/src/handler.ts"). */
  filePath?: string;
}

export interface GuidedFlowStepSpec {
  /** Stable step slug within the flow (e.g. "validate-payload"). */
  id?: string;
  /** Primary Layer-0 node ID when known; resolved first if present on active branch. */
  nodeId?: string;
  /**
   * Branch-resilient fallback selector! When a commit/branch shifts a node's hash,
   * resolver matches (packageName + symbolName + filePath) against the active branch's graph.
   */
  selector?: GuidedFlowNodeSelector;
  /** Short headline override for this step in the presentation card (defaults to clean node label). */
  title?: string;
  /** 1–3 sentence architectural rationale / design decision note rendered in the step card. */
  narrative?: string;
  /** Optional semantic tag pill on the step (e.g. "Entry point", "Key tradeoff", "Safety gate"). */
  badge?: string;
  /** Optional structured key-value data / metrics / payload example for this step. */
  data?: Record<string, string | number | boolean>;
  /** Optional short code/payload callout block (plain data, max ~6 lines). */
  codeSample?: string;
}

export interface GuidedFlowSpec {
  /** URL-safe slug (e.g. "realtime-sync-pipeline"). */
  id: string;
  /** Human-readable story title. */
  title: string;
  /** Executive summary shown in the Playlist Overview before starting step-through. */
  summary: string;
  /** Optional category/persona tags (e.g. ["Core Architecture", "2 min"]). */
  tags?: string[];
  /**
   * Branch compatibility filter:
   * - Omitted or `["*"]`: compatible with all branches (provided >= 1 step resolves).
   * - Explicit branch names or glob prefixes (e.g. `["main", "feat/sync-*"]`): only shown as active
   *   when the currently inspected branch (`targetRef` or repo HEAD branch) matches.
   */
  branches?: string[];
  /**
   * Default starting altitude during Overview preview ("system" | "package").
   * Flows spanning >1 package may use "system" (default) or "package";
   * single-package flows always open in "package" view.
   */
  defaultViewLevel?: "system" | "package";
  /** Default focus mode when starting this flow ("all" | "isolate"). */
  defaultFocusMode?: "all" | "isolate";
  /** Optional overlay layer to auto-enable during this flow (e.g. "L1_DESIGN_SYSTEM"). */
  layer?: string;
  /** Optional ISO timestamp when this flow was last authored or updated. */
  updatedAt?: string;
  /** Ordered presentation steps from start to finish. */
  steps: GuidedFlowStepSpec[];
}

export interface GuidedFlowsManifest {
  schemaVersion: 1;
  /** Optional repository GitHub base URL for zero-backend `file:line` source deep-links (e.g. "https://github.com/org/repo"). */
  repositoryUrl?: string;
  /** Optional default flow ID to highlight in the launcher callout. */
  featuredFlowId?: string;
  flows: GuidedFlowSpec[];
}

export interface GuidedFlowsApiResponse extends GuidedFlowsManifest {
  /** Active git branch evaluated by the server when serving `/api/stories`. */
  activeBranch?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function trimOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Matches an active git branch name against a flow's optional `branches` glob list.
 * Supports omitted / empty arrays, `"*"`, exact names, and `*` wildcards (e.g. `"feat/sync-*"`).
 */
export function matchesGuidedFlowBranch(
  branches: string[] | undefined,
  activeBranch: string | undefined,
): boolean {
  if (!Array.isArray(branches) || branches.length === 0) {
    return true;
  }
  const cleanedPatterns = branches
    .map((b) => String(b ?? "").trim())
    .filter(Boolean);
  if (cleanedPatterns.length === 0 || cleanedPatterns.includes("*")) {
    return true;
  }
  const current = trimOptionalString(activeBranch);
  if (!current) {
    return true;
  }
  return cleanedPatterns.some((pattern) => {
    if (pattern === "*") return true;
    if (!pattern.includes("*")) {
      return pattern === current;
    }
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(current);
  });
}

function sanitizeSelector(raw: unknown): GuidedFlowNodeSelector | undefined {
  if (!isPlainObject(raw)) return undefined;
  const packageName = trimOptionalString(raw.packageName);
  const symbolName = trimOptionalString(raw.symbolName);
  const filePath = trimOptionalString(raw.filePath);
  if (!packageName && !symbolName && !filePath) return undefined;
  return {
    ...(packageName ? { packageName } : {}),
    ...(symbolName ? { symbolName } : {}),
    ...(filePath ? { filePath } : {}),
  };
}

function sanitizeStepData(
  raw: unknown,
): Record<string, string | number | boolean> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    if (
      typeof val === "string" ||
      (typeof val === "number" && Number.isFinite(val)) ||
      typeof val === "boolean"
    ) {
      out[cleanKey] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeGuidedFlowStep(raw: unknown): GuidedFlowStepSpec | null {
  if (!isPlainObject(raw)) return null;
  const id = trimOptionalString(raw.id);
  const nodeId = trimOptionalString(raw.nodeId);
  const selector = sanitizeSelector(raw.selector);
  const title = trimOptionalString(raw.title);
  const narrative = trimOptionalString(raw.narrative);
  const badge = trimOptionalString(raw.badge);
  const data = sanitizeStepData(raw.data);
  const codeSample =
    typeof raw.codeSample === "string" && raw.codeSample.trim().length > 0
      ? raw.codeSample
      : undefined;

  if (!nodeId && !selector) {
    return null;
  }

  return {
    ...(id ? { id } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(selector ? { selector } : {}),
    ...(title ? { title } : {}),
    ...(narrative ? { narrative } : {}),
    ...(badge ? { badge } : {}),
    ...(data ? { data } : {}),
    ...(codeSample ? { codeSample } : {}),
  };
}

export function sanitizeGuidedFlowSpec(raw: unknown): GuidedFlowSpec | null {
  if (!isPlainObject(raw)) return null;
  const id = trimOptionalString(raw.id);
  const title = trimOptionalString(raw.title);
  if (!id || !title) return null;

  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps = rawSteps
    .map((s) => sanitizeGuidedFlowStep(s))
    .filter((s): s is GuidedFlowStepSpec => s !== null);

  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .map((t) => trimOptionalString(t))
        .filter((t): t is string => Boolean(t))
    : undefined;

  const branches = Array.isArray(raw.branches)
    ? raw.branches
        .map((b) => trimOptionalString(b))
        .filter((b): b is string => Boolean(b))
    : undefined;

  const defaultViewLevel =
    raw.defaultViewLevel === "system" || raw.defaultViewLevel === "package"
      ? raw.defaultViewLevel
      : undefined;

  const defaultFocusMode =
    raw.defaultFocusMode === "all" || raw.defaultFocusMode === "isolate"
      ? raw.defaultFocusMode
      : undefined;

  const layer = trimOptionalString(raw.layer);
  const updatedAt = trimOptionalString(raw.updatedAt);

  return {
    id,
    title,
    summary,
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(branches && branches.length > 0 ? { branches } : {}),
    ...(defaultViewLevel ? { defaultViewLevel } : {}),
    ...(defaultFocusMode ? { defaultFocusMode } : {}),
    ...(layer ? { layer } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    steps,
  };
}

export function sanitizeGuidedFlowsManifest(
  raw: unknown,
): GuidedFlowsManifest | null {
  if (!isPlainObject(raw)) return null;
  const rawFlows = Array.isArray(raw.flows) ? raw.flows : [];
  const seenIds = new Set<string>();
  const flows: GuidedFlowSpec[] = [];
  for (const item of rawFlows) {
    const flow = sanitizeGuidedFlowSpec(item);
    if (!flow || seenIds.has(flow.id)) continue;
    seenIds.add(flow.id);
    flows.push(flow);
  }
  const repositoryUrl = trimOptionalString(raw.repositoryUrl);
  const featuredFlowId = trimOptionalString(raw.featuredFlowId);
  return {
    schemaVersion: 1,
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(featuredFlowId ? { featuredFlowId } : {}),
    flows,
  };
}

/**
 * Merges a primary manifest (`.chomp/stories.json`, git-ignored default) with an optional
 * secondary manifest (`chomp.stories.json`, committed opt-in), deduplicating flows by `id`
 * so the primary manifest takes precedence when both define the same `id`.
 */
export function mergeGuidedFlowsManifests(
  primary: GuidedFlowsManifest | null | undefined,
  secondary: GuidedFlowsManifest | null | undefined,
): GuidedFlowsManifest | null {
  if (!primary && !secondary) return null;
  const seenIds = new Set<string>();
  const flows: GuidedFlowSpec[] = [];

  for (const source of [primary, secondary]) {
    if (!source) continue;
    for (const flow of source.flows ?? []) {
      if (!flow?.id || seenIds.has(flow.id)) continue;
      seenIds.add(flow.id);
      flows.push(flow);
    }
  }

  const repositoryUrl = primary?.repositoryUrl ?? secondary?.repositoryUrl;
  const featuredFlowId = primary?.featuredFlowId ?? secondary?.featuredFlowId;

  return {
    schemaVersion: 1,
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(featuredFlowId ? { featuredFlowId } : {}),
    flows,
  };
}
