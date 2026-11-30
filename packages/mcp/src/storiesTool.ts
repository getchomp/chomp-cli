import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  matchesGuidedFlowBranch,
  mergeGuidedFlowsManifests,
  sanitizeGuidedFlowSpec,
  sanitizeGuidedFlowsManifest,
  type GuidedFlowNodeSelector,
  type GuidedFlowSpec,
  type GuidedFlowStepSpec,
  type GuidedFlowsManifest,
  type RepresentationGraph,
  type StructuralEntity,
} from "@getchomp/core";

export type StoriesScope = "repo" | "local";
export type StoriesAction = "list" | "upsert" | "delete" | "validate";

export interface ManageGuidedStoriesInput {
  repoPath: string;
  action: StoriesAction;
  scope?: StoriesScope;
  graph?: RepresentationGraph | null;
  activeBranch?: string;
  baseUrl?: string;
  flow?: GuidedFlowSpec;
  flowId?: string;
  repositoryUrl?: string;
  featuredFlowId?: string | null;
}

export interface StepValidationResult {
  stepIndex: number;
  stepId?: string;
  resolved: boolean;
  matchedBy?: "nodeId" | "selector";
  nodeId?: string;
  selector?: GuidedFlowNodeSelector;
  reason?: string;
}

export interface FlowValidationReport {
  id: string;
  title: string;
  status: "READY" | "PARTIAL" | "UNAVAILABLE" | "OTHER_BRANCH";
  branchCompatible: boolean;
  resolvedCount: number;
  totalSteps: number;
  steps: StepValidationResult[];
  flowUrl?: string;
}

export interface ManageGuidedStoriesResult {
  action: StoriesAction;
  scope: StoriesScope;
  filePath: string;
  activeBranch?: string;
  repositoryUrl?: string;
  featuredFlowId?: string;
  flowCount: number;
  flows: GuidedFlowSpec[];
  validation?: FlowValidationReport[];
  upsertedFlow?: GuidedFlowSpec;
  deletedFlowId?: string;
  flowUrl?: string;
}

const REPO_STORIES_FILE = "chomp.stories.json";
const LOCAL_STORIES_FILE = join(".chomp", "stories.json");

function stripEntityPrefix(raw: string): string {
  return String(raw ?? "")
    .replace(/\s*\[INFERRED\]\s*$/, "")
    .replace(
      /^(Exported Function|Exported Constant|Public Method|Express Route|Next\.js Route|Next\.js Page|Next\.js Layout|Next\.js Middleware|Module Export|Class|Interface|Type|Middleware|Handler|Component|React Component|UI Component|MCP Tool|Deployment Unit):\s*/i,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePackageName(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/^deployment unit:\s*/i, "")
    .replace(/^@[^/]+\//, "")
    .replace(/^(packages|apps)\//, "")
    .replace(/\/+$/, "");
}

function normalizeFilePath(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function getEntityFilePath(entity: StructuralEntity): string | undefined {
  const evList = Array.isArray(entity.evidence)
    ? entity.evidence
    : entity.evidence
      ? [entity.evidence]
      : [];
  const fp = evList.find((e) => typeof e?.filePath === "string" && e.filePath.trim())?.filePath;
  return fp ? normalizeFilePath(fp) : undefined;
}

interface GraphResolverIndex {
  byId: Map<string, StructuralEntity>;
  pkgByEntityId: Map<string, string>;
  nodes: StructuralEntity[];
}

function buildGraphResolverIndex(
  graph: RepresentationGraph | null | undefined,
): GraphResolverIndex {
  const byId = new Map<string, StructuralEntity>();
  const nodes = graph?.nodes ?? [];
  for (const n of nodes) {
    if (n?.id) byId.set(n.id, n);
  }
  const pkgByEntityId = new Map<string, string>();
  const resolvePkg = (id: string): string => {
    const cached = pkgByEntityId.get(id);
    if (cached !== undefined) return cached;
    let cur = byId.get(id);
    const seen = new Set<string>();
    let pkg = "";
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.entityType === "DEPLOYMENT_UNIT") {
        pkg = normalizePackageName(cur.name);
        break;
      }
      cur = cur.parentBoundaryId ? byId.get(cur.parentBoundaryId) : undefined;
    }
    pkgByEntityId.set(id, pkg);
    return pkg;
  };
  for (const n of nodes) {
    resolvePkg(n.id);
  }
  return { byId, pkgByEntityId, nodes };
}

function buildSelectorForEntity(
  entity: StructuralEntity,
  index: GraphResolverIndex,
): GuidedFlowNodeSelector {
  const pkg = index.pkgByEntityId.get(entity.id) || undefined;
  const symbolName = stripEntityPrefix(entity.name);
  const filePath = getEntityFilePath(entity);
  return {
    ...(pkg ? { packageName: pkg } : {}),
    ...(symbolName ? { symbolName } : {}),
    ...(filePath ? { filePath } : {}),
  };
}

function matchEntityForStep(
  step: GuidedFlowStepSpec,
  index: GraphResolverIndex,
): { entity: StructuralEntity; matchedBy: "nodeId" | "selector" } | null {
  if (step.nodeId) {
    const rawId = step.nodeId.trim();
    const baseId = (rawId.includes("::") ? rawId.split("::")[1] : rawId).split("@")[0];
    const direct = index.byId.get(rawId) ?? index.byId.get(baseId);
    if (direct) {
      return { entity: direct, matchedBy: "nodeId" };
    }
  }

  const sel = step.selector;
  if (!sel) return null;
  const wantPkg = normalizePackageName(sel.packageName);
  const wantSym = sel.symbolName ? stripEntityPrefix(sel.symbolName) : "";
  const wantFile = normalizeFilePath(sel.filePath);

  let bestEntity: StructuralEntity | null = null;
  let bestScore = -1;

  for (const node of index.nodes) {
    if (node.entityType === "DEPLOYMENT_UNIT") continue;
    const nodePkg = index.pkgByEntityId.get(node.id) ?? "";
    const nodeSym = stripEntityPrefix(node.name);
    const nodeFile = getEntityFilePath(node) ?? "";

    if (wantPkg && nodePkg && nodePkg !== wantPkg) continue;
    if (wantSym && nodeSym !== wantSym) continue;
    if (
      wantFile &&
      nodeFile !== wantFile &&
      !nodeFile.endsWith(`/${wantFile}`) &&
      !nodeFile.endsWith(wantFile)
    ) {
      continue;
    }

    let score = 0;
    if (wantPkg && nodePkg === wantPkg) score += 20;
    if (wantSym && nodeSym === wantSym) score += 40;
    if (wantFile && nodeFile === wantFile) score += 40;
    else if (wantFile && nodeFile.endsWith(wantFile)) score += 25;
    if (node.type === "CONTRACT") score += 5;

    if (score > bestScore) {
      bestScore = score;
      bestEntity = node;
    }
  }

  return bestEntity ? { entity: bestEntity, matchedBy: "selector" } : null;
}

export function buildGuidedFlowUrl(
  baseUrl: string | undefined,
  flowId: string,
  focus = true,
): string {
  const cleanBase = (baseUrl?.trim() || "https://app.getchomp.dev/?port=5555").replace(
    /\/+$/,
    "",
  );
  try {
    const parsed = new URL(cleanBase);
    parsed.searchParams.set("flow", flowId);
    if (focus) {
      parsed.searchParams.set("focus", "1");
    }
    return parsed.toString();
  } catch {
    const sep = cleanBase.includes("?") ? "&" : "?";
    return `${cleanBase}${sep}flow=${encodeURIComponent(flowId)}${focus ? "&focus=1" : ""}`;
  }
}

function readStoriesFile(filePath: string): GuidedFlowsManifest | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    return sanitizeGuidedFlowsManifest(parsed);
  } catch {
    return null;
  }
}

function writeStoriesFile(filePath: string, manifest: GuidedFlowsManifest): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
}

function validateAndHydrateFlow(
  flow: GuidedFlowSpec,
  index: GraphResolverIndex,
  activeBranch: string | undefined,
  baseUrl: string | undefined,
): { hydratedFlow: GuidedFlowSpec; report: FlowValidationReport } {
  const branchCompatible = matchesGuidedFlowBranch(flow.branches, activeBranch);
  const hydratedSteps: GuidedFlowStepSpec[] = [];
  const stepResults: StepValidationResult[] = [];
  let resolvedCount = 0;

  flow.steps.forEach((step, idx) => {
    const match = index.nodes.length > 0 ? matchEntityForStep(step, index) : null;
    if (match) {
      resolvedCount += 1;
      const autoSelector = buildSelectorForEntity(match.entity, index);
      const mergedSelector: GuidedFlowNodeSelector = {
        ...autoSelector,
        ...(step.selector?.packageName
          ? { packageName: autoSelector.packageName ?? step.selector.packageName }
          : {}),
        ...(step.selector?.symbolName
          ? { symbolName: autoSelector.symbolName ?? step.selector.symbolName }
          : {}),
        ...(step.selector?.filePath
          ? { filePath: autoSelector.filePath ?? step.selector.filePath }
          : {}),
      };
      hydratedSteps.push({
        ...step,
        nodeId: match.entity.id,
        selector: mergedSelector,
      });
      stepResults.push({
        stepIndex: idx,
        ...(step.id ? { stepId: step.id } : {}),
        resolved: true,
        matchedBy: match.matchedBy,
        nodeId: match.entity.id,
        selector: mergedSelector,
      });
    } else {
      hydratedSteps.push(step);
      stepResults.push({
        stepIndex: idx,
        ...(step.id ? { stepId: step.id } : {}),
        resolved: false,
        ...(step.nodeId ? { nodeId: step.nodeId } : {}),
        ...(step.selector ? { selector: step.selector } : {}),
        reason:
          index.nodes.length === 0
            ? "Graph not loaded; unable to verify step against live entities"
            : `No matching node found for ${step.nodeId ?? step.selector?.symbolName ?? "step"}`,
      });
    }
  });

  const status: FlowValidationReport["status"] = !branchCompatible
    ? "OTHER_BRANCH"
    : flow.steps.length > 0 && resolvedCount === flow.steps.length
      ? "READY"
      : resolvedCount > 0
        ? "PARTIAL"
        : "UNAVAILABLE";

  return {
    hydratedFlow: {
      ...flow,
      steps: hydratedSteps,
    },
    report: {
      id: flow.id,
      title: flow.title,
      status,
      branchCompatible,
      resolvedCount,
      totalSteps: flow.steps.length,
      steps: stepResults,
      flowUrl: buildGuidedFlowUrl(baseUrl, flow.id, flow.defaultFocusMode !== "all"),
    },
  };
}

export function manageGuidedStories(
  input: ManageGuidedStoriesInput,
): ManageGuidedStoriesResult {
  const absRepo = resolve(input.repoPath);
  const scope: StoriesScope = input.scope === "local" ? "local" : "repo";
  const repoFile = join(absRepo, REPO_STORIES_FILE);
  const localFile = join(absRepo, LOCAL_STORIES_FILE);
  const targetFile = scope === "local" ? localFile : repoFile;

  const repoManifest = readStoriesFile(repoFile);
  const localManifest = readStoriesFile(localFile);
  const merged = mergeGuidedFlowsManifests(repoManifest, localManifest) ?? {
    schemaVersion: 1 as const,
    flows: [],
  };
  const index = buildGraphResolverIndex(input.graph);

  if (input.action === "list") {
    const validation = merged.flows.map(
      (f) => validateAndHydrateFlow(f, index, input.activeBranch, input.baseUrl).report,
    );
    return {
      action: "list",
      scope,
      filePath: targetFile,
      ...(input.activeBranch ? { activeBranch: input.activeBranch } : {}),
      ...(merged.repositoryUrl ? { repositoryUrl: merged.repositoryUrl } : {}),
      ...(merged.featuredFlowId ? { featuredFlowId: merged.featuredFlowId } : {}),
      flowCount: merged.flows.length,
      flows: merged.flows,
      validation,
    };
  }

  if (input.action === "validate") {
    const targetFlows = input.flow
      ? [sanitizeGuidedFlowSpec(input.flow)].filter(
          (f): f is GuidedFlowSpec => f !== null,
        )
      : input.flowId
        ? merged.flows.filter((f) => f.id === input.flowId)
        : merged.flows;
    const validation = targetFlows.map(
      (f) => validateAndHydrateFlow(f, index, input.activeBranch, input.baseUrl).report,
    );
    return {
      action: "validate",
      scope,
      filePath: targetFile,
      ...(input.activeBranch ? { activeBranch: input.activeBranch } : {}),
      ...(merged.repositoryUrl ? { repositoryUrl: merged.repositoryUrl } : {}),
      ...(merged.featuredFlowId ? { featuredFlowId: merged.featuredFlowId } : {}),
      flowCount: targetFlows.length,
      flows: targetFlows,
      validation,
    };
  }

  const scopedCurrent: GuidedFlowsManifest = (scope === "local"
    ? localManifest
    : repoManifest) ?? {
    schemaVersion: 1,
    flows: [],
  };

  if (input.action === "delete") {
    const targetId = input.flowId?.trim();
    if (!targetId) {
      throw new Error("flowId is required for action 'delete'.");
    }
    const nextFlows = scopedCurrent.flows.filter((f) => f.id !== targetId);
    const nextManifest: GuidedFlowsManifest = {
      schemaVersion: 1,
      ...(scopedCurrent.repositoryUrl
        ? { repositoryUrl: scopedCurrent.repositoryUrl }
        : {}),
      ...(scopedCurrent.featuredFlowId && scopedCurrent.featuredFlowId !== targetId
        ? { featuredFlowId: scopedCurrent.featuredFlowId }
        : {}),
      flows: nextFlows,
    };
    writeStoriesFile(targetFile, nextManifest);
    const updatedMerged =
      mergeGuidedFlowsManifests(
        scope === "repo" ? nextManifest : repoManifest,
        scope === "local" ? nextManifest : localManifest,
      ) ?? nextManifest;
    return {
      action: "delete",
      scope,
      filePath: targetFile,
      ...(input.activeBranch ? { activeBranch: input.activeBranch } : {}),
      ...(updatedMerged.repositoryUrl
        ? { repositoryUrl: updatedMerged.repositoryUrl }
        : {}),
      ...(updatedMerged.featuredFlowId
        ? { featuredFlowId: updatedMerged.featuredFlowId }
        : {}),
      flowCount: updatedMerged.flows.length,
      flows: updatedMerged.flows,
      deletedFlowId: targetId,
    };
  }

  // action === "upsert"
  if (!input.flow) {
    throw new Error("flow payload is required for action 'upsert'.");
  }
  const sanitizedFlow = sanitizeGuidedFlowSpec(input.flow);
  if (!sanitizedFlow) {
    throw new Error(
      "Invalid flow payload: 'id', 'title', and valid steps with 'nodeId' or 'selector' are required.",
    );
  }

  const stampedFlow: GuidedFlowSpec = {
    ...sanitizedFlow,
    updatedAt: sanitizedFlow.updatedAt ?? new Date().toISOString(),
  };

  const { hydratedFlow, report } = validateAndHydrateFlow(
    stampedFlow,
    index,
    input.activeBranch,
    input.baseUrl,
  );

  const existingIdx = scopedCurrent.flows.findIndex(
    (f) => f.id === hydratedFlow.id,
  );
  const nextFlows = [...scopedCurrent.flows];
  if (existingIdx >= 0) {
    nextFlows[existingIdx] = hydratedFlow;
  } else {
    nextFlows.push(hydratedFlow);
  }

  const nextRepositoryUrl =
    input.repositoryUrl?.trim() || scopedCurrent.repositoryUrl;
  const nextFeaturedFlowId =
    input.featuredFlowId === null
      ? undefined
      : input.featuredFlowId?.trim() || scopedCurrent.featuredFlowId;

  const nextManifest: GuidedFlowsManifest = {
    schemaVersion: 1,
    ...(nextRepositoryUrl ? { repositoryUrl: nextRepositoryUrl } : {}),
    ...(nextFeaturedFlowId ? { featuredFlowId: nextFeaturedFlowId } : {}),
    flows: nextFlows,
  };
  writeStoriesFile(targetFile, nextManifest);

  const updatedMerged =
    mergeGuidedFlowsManifests(
      scope === "repo" ? nextManifest : repoManifest,
      scope === "local" ? nextManifest : localManifest,
    ) ?? nextManifest;

  const flowUrl = buildGuidedFlowUrl(
    input.baseUrl,
    hydratedFlow.id,
    hydratedFlow.defaultFocusMode !== "all",
  );

  return {
    action: "upsert",
    scope,
    filePath: targetFile,
    ...(input.activeBranch ? { activeBranch: input.activeBranch } : {}),
    ...(updatedMerged.repositoryUrl
      ? { repositoryUrl: updatedMerged.repositoryUrl }
      : {}),
    ...(updatedMerged.featuredFlowId
      ? { featuredFlowId: updatedMerged.featuredFlowId }
      : {}),
    flowCount: updatedMerged.flows.length,
    flows: updatedMerged.flows,
    validation: [report],
    upsertedFlow: hydratedFlow,
    flowUrl,
  };
}
