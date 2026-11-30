import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Express } from "express";
import {
  mergeGuidedFlowsManifests,
  sanitizeGuidedFlowsManifest,
  type GuidedFlowsApiResponse,
  type GuidedFlowsManifest,
} from "@getchomp/core";
import {
  getGitInfo,
  getGitInfoFromFs,
  normalizeGitRemoteWebUrl,
} from "../../utils/git.js";
import {
  getActiveUiTarget,
  loadBaseGraphCached,
  type UiServerState,
} from "../graphLayoutState.js";

export const REPO_STORIES_FILENAME = "chomp.stories.json";
export const LOCAL_STORIES_REL_PATH = join(".chomp", "stories.json");

function readManifestFile(filePath: string): GuidedFlowsManifest | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf-8"));
    return sanitizeGuidedFlowsManifest(raw);
  } catch {
    return null;
  }
}

/**
 * Loads and merges `.chomp/stories.json` (primary, git-ignored default inside `.chomp/`)
 * and optional committed `chomp.stories.json` (secondary, team-shared opt-in),
 * resolving `repositoryUrl` from git origin when omitted.
 */
export function loadStoriesManifestFromRepo(
  repoPath: string,
  fallbackRemoteUrl?: string,
): GuidedFlowsManifest | null {
  const absRepo = resolve(repoPath);
  const localManifest = readManifestFile(join(absRepo, LOCAL_STORIES_REL_PATH));
  const repoManifest = readManifestFile(join(absRepo, REPO_STORIES_FILENAME));
  const merged = mergeGuidedFlowsManifests(localManifest, repoManifest);

  const normalizedRemote =
    merged?.repositoryUrl ??
    normalizeGitRemoteWebUrl(fallbackRemoteUrl) ??
    normalizeGitRemoteWebUrl(getGitInfo(absRepo).remoteUrl);

  if (!merged) {
    return null;
  }

  return {
    ...merged,
    ...(normalizedRemote ? { repositoryUrl: normalizedRemote } : {}),
  };
}

/**
 * Persists a Guided Flows manifest to either `.chomp/stories.json` (`scope: "local"`, git-ignored default)
 * or `chomp.stories.json` (`scope: "repo"`, opt-in committed).
 */
export function saveStoriesManifestToRepo(
  repoPath: string,
  manifestInput: unknown,
  scope: "repo" | "local" = "local",
): GuidedFlowsManifest {
  const sanitized = sanitizeGuidedFlowsManifest(manifestInput) ?? {
    schemaVersion: 1 as const,
    flows: [],
  };
  const absRepo = resolve(repoPath);
  const targetPath =
    scope === "local"
      ? join(absRepo, LOCAL_STORIES_REL_PATH)
      : join(absRepo, REPO_STORIES_FILENAME);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, `${JSON.stringify(sanitized, null, 2)}\n`, "utf-8");
  return sanitized;
}

export function registerStoriesRoutes(
  app: Express,
  state: UiServerState,
): void {
  // GET /api/stories?branch=<ref> — returns merged curated Guided Flows manifest + repositoryUrl
  app.get("/api/stories", async (req, res) => {
    try {
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state).catch(() => null);
      const repoPath = baseData?.repo.path || activeTarget;
      const fsGit = getGitInfoFromFs(repoPath);
      const requestedBranch =
        typeof req.query.branch === "string" && req.query.branch.trim()
          ? req.query.branch.trim()
          : undefined;
      const activeBranch =
        requestedBranch ||
        fsGit.branchName ||
        baseData?.repo.branchName ||
        baseData?.graph.branchName;

      const manifest = loadStoriesManifestFromRepo(repoPath, fsGit.remoteUrl);
      const fallbackRepositoryUrl =
        manifest?.repositoryUrl ??
        normalizeGitRemoteWebUrl(fsGit.remoteUrl) ??
        normalizeGitRemoteWebUrl(getGitInfo(repoPath).remoteUrl);

      const response: GuidedFlowsApiResponse = {
        schemaVersion: 1,
        ...(fallbackRepositoryUrl
          ? { repositoryUrl: fallbackRepositoryUrl }
          : {}),
        ...(manifest?.featuredFlowId
          ? { featuredFlowId: manifest.featuredFlowId }
          : {}),
        ...(activeBranch ? { activeBranch } : {}),
        flows: manifest?.flows ?? [],
      };
      return res.json(response);
    } catch (e) {
      console.error("Error reading guided flows:", e);
      return res.status(500).json({ error: "Failed to read guided flows" });
    }
  });

  // PUT /api/stories — saves .chomp/stories.json (default, git-ignored) or chomp.stories.json when scope === "repo"
  app.put("/api/stories", async (req, res) => {
    try {
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state).catch(() => null);
      const repoPath = baseData?.repo.path || activeTarget;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const scope: "repo" | "local" =
        body.scope === "repo" ? "repo" : "local";
      const manifestCandidate =
        body.manifest && typeof body.manifest === "object"
          ? body.manifest
          : body;

      saveStoriesManifestToRepo(repoPath, manifestCandidate, scope);
      const fsGit = getGitInfoFromFs(repoPath);
      const merged = loadStoriesManifestFromRepo(repoPath, fsGit.remoteUrl);
      const activeBranch =
        fsGit.branchName ||
        baseData?.repo.branchName ||
        baseData?.graph.branchName;

      const response: GuidedFlowsApiResponse = {
        schemaVersion: 1,
        ...(merged?.repositoryUrl
          ? { repositoryUrl: merged.repositoryUrl }
          : {}),
        ...(merged?.featuredFlowId
          ? { featuredFlowId: merged.featuredFlowId }
          : {}),
        ...(activeBranch ? { activeBranch } : {}),
        flows: merged?.flows ?? [],
      };
      return res.json(response);
    } catch (e) {
      console.error("Error saving guided flows:", e);
      return res.status(500).json({ error: "Failed to save guided flows" });
    }
  });
}
