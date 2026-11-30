import type { Express } from "express";
import {
  clearChompCredentials,
  decodeJwtPayloadUnsafe,
  loadChompCredentials,
  resolveActiveBearerToken,
  saveChompCredentials,
} from "../../utils/credentials.js";
import { getGitInfoAsync } from "../../utils/git.js";
import { DEFAULT_HOSTED_UI_URL } from "../../visualizer/localEngineBridge.js";
import {
  openInLocalEditor,
  readSingleSourceLine,
} from "../../visualizer/sourceAccess.js";
import {
  getActiveUiTarget,
  invalidateAuthCachesOnly,
  loadBaseGraphCached,
  type UiServerState,
} from "../graphLayoutState.js";
import { isAllowedLocalhostOrigin } from "../loopbackSecurity.js";

export function resolveSafeAuthReturnUrl(
  state: UiServerState,
  rawReturnTo: string | undefined,
  cleanHandle?: string,
): string {
  let baseTarget = state.url;
  if (
    !state.isMasterLocalMode &&
    baseTarget === state.localDaemonUrl &&
    !state.localWebDir
  ) {
    baseTarget = `${DEFAULT_HOSTED_UI_URL.replace(/\/+$/, "")}?port=${state.port}`;
  }
  if (rawReturnTo && rawReturnTo.trim()) {
    try {
      const parsed = new URL(rawReturnTo.trim());
      if (isAllowedLocalhostOrigin(parsed.origin)) {
        baseTarget = parsed.toString();
      }
    } catch {
      // Ignore malformed return_to URL
    }
  }
  try {
    const targetUrl = new URL(baseTarget);
    targetUrl.searchParams.set("auth", "success");
    if (cleanHandle) {
      targetUrl.searchParams.set("handle", cleanHandle);
    }
    return targetUrl.toString();
  } catch {
    return baseTarget;
  }
}

export function buildAuthStatusPayload(state: UiServerState) {
  const creds = loadChompCredentials();
  const activeToken = resolveActiveBearerToken();
  const jwtClaims = creds?.token
    ? decodeJwtPayloadUnsafe(creds.token)
    : activeToken?.startsWith("chomp_tok_")
      ? decodeJwtPayloadUnsafe(activeToken)
      : null;
  const rawHandle =
    creds?.githubHandle ||
    (typeof jwtClaims?.github_login === "string"
      ? jwtClaims.github_login
      : undefined);
  const githubHandle = rawHandle ? rawHandle.replace(/^@+/, "") : undefined;
  const expiresAt =
    typeof jwtClaims?.exp === "number"
      ? new Date(jwtClaims.exp * 1000).toISOString()
      : undefined;
  const tokenExpired =
    typeof jwtClaims?.exp === "number"
      ? jwtClaims.exp * 1000 <= Date.now()
      : false;
  const claimedTier =
    typeof jwtClaims?.tier === "string" ? jwtClaims.tier : undefined;

  return {
    authenticated: Boolean(activeToken && !tokenExpired),
    hasToken: Boolean(creds?.token),
    hasApiKey: Boolean(creds?.apiKey),
    ...(githubHandle ? { githubHandle } : {}),
    ...(claimedTier ? { claimedTier } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    tokenExpired,
    ...(creds?.updatedAt ? { updatedAt: creds.updatedAt } : {}),
    mode: state.isMasterLocalMode ? ("master" as const) : ("cloud" as const),
    cloudApiUrl: state.resolvedCloudApiUrl,
    port: Number(state.port),
    ...(state.latestEntitlement ? { entitlement: state.latestEntitlement } : {}),
  };
}

export function registerAuthAndSourceRoutes(
  app: Express,
  state: UiServerState,
): void {
  // Loopback Auth Endpoints (`~/.chomp/credentials.json`, 0600 perms)
  app.get("/api/auth/status", (_req, res) => {
    return res.json(buildAuthStatusPayload(state));
  });

  app.get("/api/auth/callback", (req, res) => {
    try {
      const rawToken =
        typeof req.query.token === "string" ? req.query.token.trim() : "";
      const rawHandle =
        typeof req.query.handle === "string" ? req.query.handle.trim() : "";
      const rawReturnTo =
        typeof req.query.return_to === "string"
          ? req.query.return_to.trim()
          : undefined;
      if (!rawToken) {
        return res
          .status(400)
          .json({ error: "Missing ?token= query parameter on auth callback." });
      }
      const claims = decodeJwtPayloadUnsafe(rawToken);
      const resolvedHandle =
        rawHandle ||
        (typeof claims?.github_login === "string"
          ? claims.github_login
          : undefined);
      const githubHandle = resolvedHandle
        ? resolvedHandle.replace(/^@+/, "")
        : undefined;
      saveChompCredentials({
        token: rawToken,
        ...(githubHandle ? { githubHandle } : {}),
      });
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      invalidateAuthCachesOnly(state, activeDbPath);
      const redirectTarget = resolveSafeAuthReturnUrl(
        state,
        rawReturnTo,
        githubHandle,
      );
      if (req.query.mode === "popup") {
        const safePayload = JSON.stringify({
          type: "chomp:auth-success",
          githubHandle: githubHandle ?? "",
          redirectTarget,
        }).replace(/</g, "\\u003c");
        return res
          .status(200)
          .type("text/html; charset=utf-8")
          .send(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Chomp — Signed In</title></head><body style="background:#0b0f15;color:#e8eef5;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><p>Signed in — returning to Chomp Map…</p><script>(function(){var d=${safePayload};try{if(window.opener&&!window.opener.closed){window.opener.postMessage({type:d.type,githubHandle:d.githubHandle},"*");}}catch(_e){}try{window.close();}catch(_e){}setTimeout(function(){if(!document.hidden){window.location.replace(d.redirectTarget);}},350);})();</script></body></html>`,
          );
      }
      return res.redirect(302, redirectTarget);
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || "Failed to persist GitHub trial token." });
    }
  });

  app.post("/api/auth/token", (req, res) => {
    try {
      const rawKey =
        typeof req.body?.apiKey === "string"
          ? req.body.apiKey.trim()
          : typeof req.body?.token === "string"
            ? req.body.token.trim()
            : "";
      if (!rawKey) {
        return res
          .status(400)
          .json({ error: "A license key (chomp_live_...) or token is required." });
      }
      if (rawKey.startsWith("chomp_tok_")) {
        const claims = decodeJwtPayloadUnsafe(rawKey);
        const bodyHandle =
          typeof req.body?.githubHandle === "string"
            ? req.body.githubHandle.trim()
            : "";
        const resolvedHandle =
          bodyHandle ||
          (typeof claims?.github_login === "string"
            ? claims.github_login
            : undefined);
        const githubHandle = resolvedHandle
          ? resolvedHandle.replace(/^@+/, "")
          : undefined;
        saveChompCredentials({
          token: rawKey,
          apiKey: "",
          ...(githubHandle ? { githubHandle } : {}),
        });
      } else {
        saveChompCredentials({ apiKey: rawKey });
      }
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      invalidateAuthCachesOnly(state, activeDbPath);
      return res.json({ ok: true, ...buildAuthStatusPayload(state) });
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || "Failed to save license key." });
    }
  });

  app.delete("/api/auth/token", (_req, res) => {
    try {
      clearChompCredentials();
      const { dbPath: activeDbPath } = getActiveUiTarget(state);
      invalidateAuthCachesOnly(state, activeDbPath);
      if (!state.isMasterLocalMode) {
        state.latestEntitlement = undefined;
      }
      return res.json({ ok: true, ...buildAuthStatusPayload(state) });
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || "Failed to clear credentials." });
    }
  });

  // GET /api/source-line — localhost-only 1-line call-shape lookup for UNKNOWN / LIKELY tooltips
  app.get("/api/source-line", async (req, res) => {
    try {
      const filePath =
        typeof req.query.file === "string" ? req.query.file.trim() : "";
      const rawLine =
        typeof req.query.line === "string" ? Number(req.query.line) : NaN;
      if (!filePath || !Number.isInteger(rawLine) || rawLine < 1) {
        return res
          .status(400)
          .json({ error: "Valid file and 1-based line query parameters are required." });
      }
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      const hit = readSingleSourceLine(repoPath, filePath, rawLine);
      if (!hit) {
        return res.status(404).json({ error: "Source line unavailable." });
      }
      return res.json(hit);
    } catch (e) {
      console.error("Error reading source line:", e);
      return res.status(500).json({ error: "Failed to read source line" });
    }
  });

  // POST /api/open-in-ide — localhost-only IDE deep-link launcher (with editorUri + remoteFileUrl fallback)
  app.post("/api/open-in-ide", async (req, res) => {
    try {
      const body = req.body ?? {};
      const filePath =
        typeof body.filePath === "string" ? body.filePath.trim() : "";
      const lineNumber =
        typeof body.lineNumber === "number" &&
        Number.isInteger(body.lineNumber) &&
        body.lineNumber >= 1
          ? body.lineNumber
          : undefined;
      if (!filePath) {
        return res.status(400).json({ error: "filePath is required." });
      }
      const { target: activeTarget } = getActiveUiTarget(state);
      const baseData = await loadBaseGraphCached(state);
      const repoPath = baseData?.repo.path || activeTarget;
      const liveGit = await getGitInfoAsync(repoPath, { includeCommitMessage: false });
      const result = await openInLocalEditor({
        repoRoot: repoPath,
        relFilePath: filePath,
        lineNumber,
        remoteUrl: liveGit.remoteUrl,
        commitSha:
          liveGit.commitSha ||
          baseData?.repo.commitSha ||
          baseData?.graph.commitSha,
      });
      if (!result.ok) {
        return res.status(404).json(result);
      }
      return res.json(result);
    } catch (e) {
      console.error("Error opening file in IDE:", e);
      return res.status(500).json({ error: "Failed to open file in IDE" });
    }
  });
}
