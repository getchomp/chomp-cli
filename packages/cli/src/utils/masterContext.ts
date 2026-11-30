import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import {
  getGitRepoIdentity,
  isLinkedGitWorktree,
  resolveRepoName,
  sharesGitRepository,
} from "./git.js";

export { getGitRepoIdentity, isLinkedGitWorktree, resolveRepoName, sharesGitRepository };

export interface RecentChompRepo {
  id: string;
  name: string;
  path: string;
  lastConnectedAt: string;
}

export interface ChompMasterContext {
  activeRepoId: string;
  activeRepoPath: string;
  activeRepoName: string;
  masterRoot: string;
  updatedAt: string;
  recentRepos: RecentChompRepo[];
}

function toRepoId(repoName: string): string {
  return repoName.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
}

export function getChompMasterRoot(): string {
  if (process.env.CHOMP_MASTER_ROOT && existsSync(process.env.CHOMP_MASTER_ROOT)) {
    return resolve(process.env.CHOMP_MASTER_ROOT);
  }
  const metaUrl = typeof import.meta !== "undefined" ? import.meta.url : undefined;
  if (typeof metaUrl === "string" && metaUrl.startsWith("file:")) {
    const __dirname = dirname(fileURLToPath(metaUrl));
    return resolve(__dirname, "../../../..");
  }
  return process.cwd();
}

/**
 * Resolves the canonical primary checkout for the Chomp master repository.
 * If the current CLI is running inside a linked Git worktree (`git worktree add`),
 * maps back to the primary checkout root when it contains `packages/cli/src/index.ts`
 * so global `~/.local/bin/chomp` shims and fallback context never get hijacked by
 * ephemeral worktrees.
 */
export function getCanonicalChompMasterRoot(
  rawMasterRoot: string = getChompMasterRoot(),
): string {
  const identity = getGitRepoIdentity(rawMasterRoot);
  if (identity?.isLinkedWorktree && identity.primaryRepoRoot) {
    const primaryCliEntry = resolve(identity.primaryRepoRoot, "packages/cli/src/index.ts");
    if (existsSync(primaryCliEntry)) {
      return identity.primaryRepoRoot;
    }
  }
  return resolve(rawMasterRoot);
}

export function isChompMasterMonorepo(
  root: string = getChompMasterRoot(),
): boolean {
  try {
    return existsSync(resolve(root, "packages/cli/src/index.ts"));
  } catch {
    return false;
  }
}

function isUsableChompExecutable(binPath: string): boolean {
  if (!existsSync(binPath)) return false;
  try {
    const stat = statSync(binPath);
    if (!stat.isFile()) return false;
    // If this is an auto-generated master-repo shim, verify its target CLI file still exists
    if (stat.size < 4096) {
      const head = readFileSync(binPath, "utf8");
      if (head.includes("Auto-generated Chomp Master CLI shim")) {
        const match = /CHOMP_MASTER_ROOT="([^"]+)"/.exec(head);
        if (match && !existsSync(resolve(match[1], "packages/cli/src/index.ts"))) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a globally installed `chomp` CLI binary on `$PATH` or `~/.local/bin/chomp`,
 * ignoring ephemeral `npx` / `pnpm dlx` temporary cache directories.
 */
export function resolveGlobalChompBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDirOverride: string = homedir(),
): string | null {
  const localShim = resolve(homeDirOverride, ".local", "bin", "chomp");
  if (isUsableChompExecutable(localShim)) {
    return localShim;
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  const binNames =
    process.platform === "win32" ? ["chomp.cmd", "chomp.exe", "chomp"] : ["chomp"];
  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const norm = dir.replace(/\\/g, "/");
    if (
      norm.includes("/_npx/") ||
      norm.includes("/pnpm/dlx/") ||
      norm.includes("/node_modules/.bin")
    ) {
      continue;
    }
    for (const name of binNames) {
      const candidate = resolve(dir, name);
      if (isUsableChompExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function hasPrivateResearchLedger(): boolean {
  try {
    return existsSync(
      resolve(getChompMasterRoot(), "fixtures/research/pattern_ledger.db"),
    );
  } catch {
    return false;
  }
}

export function getGlobalContextPath(): string {
  if (process.env.CHOMP_GLOBAL_CONTEXT_PATH?.trim()) {
    return resolve(process.env.CHOMP_GLOBAL_CONTEXT_PATH.trim());
  }
  return resolve(homedir(), ".chomp", "context.json");
}

export function getWorkspaceFallbackContextPath(): string {
  return resolve(getCanonicalChompMasterRoot(), ".chomp", "master_context.json");
}

export function resolveGitRepoRoot(inputPath: string): string {
  const abs = resolve(inputPath);
  const dir = existsSync(abs) && !statSync(abs).isDirectory() ? dirname(abs) : abs;
  const masterRoot = getChompMasterRoot();

  // 1. If dir is inside <masterRoot>/fixtures/cloned-repos/<repo> or <masterRoot>/fixtures/test-repos/<repo>,
  //    resolve strictly to that fixture repo root — never let `git rev-parse` walk up to masterRoot!
  for (const fixtureBucket of ["cloned-repos", "test-repos"]) {
    const bucketPrefix = resolve(masterRoot, "fixtures", fixtureBucket) + "/";
    if (dir.startsWith(bucketPrefix)) {
      const rel = dir.slice(bucketPrefix.length);
      const repoFolder = rel.split("/")[0];
      if (repoFolder) {
        return resolve(masterRoot, "fixtures", fixtureBucket, repoFolder);
      }
    }
  }

  if (existsSync(resolve(dir, ".git")) || existsSync(resolve(dir, ".chomp"))) {
    return dir;
  }

  try {
    const gitTop = execSync("git rev-parse --show-toplevel", {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (
      resolve(gitTop) === resolve(masterRoot) &&
      resolve(dir) !== resolve(masterRoot) &&
      existsSync(resolve(dir, "package.json")) &&
      !dir.startsWith(resolve(masterRoot, "packages") + "/") &&
      !dir.startsWith(resolve(masterRoot, "apps") + "/")
    ) {
      return dir;
    }
    return gitTop;
  } catch {
    return dir;
  }
}

export function readMasterContext(): ChompMasterContext | null {
  const rawCandidates = isChompMasterMonorepo()
    ? [getGlobalContextPath(), getWorkspaceFallbackContextPath()]
    : [getGlobalContextPath()];
  const candidates = rawCandidates
    .filter((p) => existsSync(p))
    .sort((a, b) => {
      try {
        return statSync(b).mtimeMs - statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });

  for (const ctxPath of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(ctxPath, "utf8"));
      if (parsed && typeof parsed.activeRepoPath === "string") {
        const canonicalActiveName = resolveRepoName(parsed.activeRepoPath);
        const activeRepoName =
          parsed.activeRepoName && parsed.activeRepoName !== basename(parsed.activeRepoPath)
            ? parsed.activeRepoName
            : canonicalActiveName || parsed.activeRepoName || basename(parsed.activeRepoPath);
        const activeRepoId =
          parsed.activeRepoId && parsed.activeRepoId !== toRepoId(basename(parsed.activeRepoPath))
            ? parsed.activeRepoId
            : toRepoId(activeRepoName);
        return {
          activeRepoId,
          activeRepoPath: parsed.activeRepoPath,
          activeRepoName,
          masterRoot: parsed.masterRoot || getChompMasterRoot(),
          updatedAt: parsed.updatedAt || new Date().toISOString(),
          recentRepos: Array.isArray(parsed.recentRepos)
            ? parsed.recentRepos.map((r: any) => {
                const rPath = typeof r?.path === "string" ? r.path : "";
                const canonicalRecentName = rPath ? resolveRepoName(rPath) : "";
                const rName =
                  r?.name && rPath && r.name !== basename(rPath)
                    ? r.name
                    : canonicalRecentName || r?.name || basename(rPath);
                const rId =
                  r?.id && rPath && r.id !== toRepoId(basename(rPath))
                    ? r.id
                    : toRepoId(rName);
                return {
                  id: rId,
                  name: rName,
                  path: r?.path,
                  lastConnectedAt: r?.lastConnectedAt || new Date().toISOString(),
                };
              })
            : [],
        };
      }
    } catch {
      // Ignore malformed context file
    }
  }
  return null;
}

export type ResolvedCliTargetMode = "explicit" | "local" | "tethered" | "worktree";

/**
 * Resolves the target repository path for CLI commands (`chomp ui`, `chomp analyze`, `chomp health`).
 *
 * - When `inputPath` is explicitly passed (`.`, `./subpath`, `express`, `chomp`), resolves that explicit target
 *   (including short names inside `fixtures/cloned-repos/<name>`).
 * - When `inputPath` is omitted (`undefined`):
 *   1. Linked Git worktrees ALWAYS resolve to the current worktree (`mode: "worktree"`), never jumping
 *      to `main` or another worktree.
 *   2. If the caller's repo shares the same underlying Git repository (`commonDir`) as the tethered repo
 *      (e.g. `main` vs a linked worktree of `chomp`), always prefer the caller's checkout (`mode: "local"`).
 *   3. When inside the primary Chomp master repository and tethered to a *different* external repository
 *      (e.g. `chomp connect express`), follow the Master Tether (`[PAT-CLI-14]`, `mode: "tethered"`).
 *   4. When inside any other initialized Git/Chomp repository (e.g. `~/code/my-app`), prefer that local
 *      repository (`[PAT-CLI-13]`, `mode: "local"`).
 *   5. When outside any repository and `preferTetherWhenNoArg` is true, fall back to the active Master Tether.
 */
export function resolveDefaultCliTarget(
  inputPath: string | undefined,
  baseDir: string = process.env.INIT_CWD ?? process.cwd(),
  preferTetherWhenNoArg = false,
): { targetPath: string; explicit: boolean; mode: ResolvedCliTargetMode } {
  const masterRoot = getChompMasterRoot();
  const canonicalMasterRoot = getCanonicalChompMasterRoot(masterRoot);
  if (inputPath !== undefined && inputPath.trim().length > 0) {
    const trimmed = inputPath.trim();
    if (trimmed === "chomp" || trimmed === "master") {
      return { targetPath: canonicalMasterRoot, explicit: true, mode: "explicit" };
    }
    if (trimmed.startsWith("~/")) {
      const homeCandidate = resolve(homedir(), trimmed.slice(2));
      if (existsSync(homeCandidate)) {
        return { targetPath: homeCandidate, explicit: true, mode: "explicit" };
      }
    }
    const localCandidate = resolve(baseDir, trimmed);
    if (existsSync(localCandidate)) {
      return { targetPath: localCandidate, explicit: true, mode: "explicit" };
    }
    const clonedCandidate = resolve(canonicalMasterRoot, "fixtures", "cloned-repos", trimmed);
    if (existsSync(clonedCandidate)) {
      return { targetPath: clonedCandidate, explicit: true, mode: "explicit" };
    }
    const testCandidate = resolve(canonicalMasterRoot, "fixtures", "test-repos", trimmed);
    if (existsSync(testCandidate)) {
      return { targetPath: testCandidate, explicit: true, mode: "explicit" };
    }
    const ctx = readMasterContext();
    if (ctx) {
      const normalized = trimmed.toLowerCase();
      const normalizedId = toRepoId(trimmed);
      if (
        ctx.activeRepoPath &&
        existsSync(ctx.activeRepoPath) &&
        (ctx.activeRepoName?.toLowerCase() === normalized ||
          ctx.activeRepoId?.toLowerCase() === normalized ||
          ctx.activeRepoId?.toLowerCase() === normalizedId ||
          basename(ctx.activeRepoPath).toLowerCase() === normalized)
      ) {
        return { targetPath: resolve(ctx.activeRepoPath), explicit: true, mode: "explicit" };
      }
      for (const r of ctx.recentRepos ?? []) {
        if (!r?.path || !existsSync(r.path)) continue;
        if (
          r.name?.toLowerCase() === normalized ||
          r.id?.toLowerCase() === normalized ||
          r.id?.toLowerCase() === normalizedId ||
          basename(r.path).toLowerCase() === normalized
        ) {
          return { targetPath: resolve(r.path), explicit: true, mode: "explicit" };
        }
      }
    }
    return { targetPath: localCandidate, explicit: true, mode: "explicit" };
  }

  const callerRepoRoot = resolveGitRepoRoot(baseDir);
  const callerIsWorktree = isLinkedGitWorktree(callerRepoRoot);
  const callerHasRepo =
    existsSync(resolve(callerRepoRoot, ".git")) ||
    existsSync(resolve(callerRepoRoot, ".chomp"));

  if (callerIsWorktree) {
    return { targetPath: callerRepoRoot, explicit: false, mode: "worktree" };
  }

  const ctx = readMasterContext();
  if (ctx?.activeRepoPath && existsSync(ctx.activeRepoPath)) {
    // Never jump from a primary checkout (e.g. `main`) into a linked worktree of the same repo
    if (sharesGitRepository(callerRepoRoot, ctx.activeRepoPath)) {
      return { targetPath: callerRepoRoot, explicit: false, mode: "local" };
    }

    const inPrimaryMasterRepo =
      resolve(callerRepoRoot) === resolve(canonicalMasterRoot) ||
      resolve(callerRepoRoot) === resolve(masterRoot);
    if (inPrimaryMasterRepo) {
      return { targetPath: ctx.activeRepoPath, explicit: false, mode: "tethered" };
    }

    if (!callerHasRepo && preferTetherWhenNoArg) {
      return { targetPath: ctx.activeRepoPath, explicit: false, mode: "tethered" };
    }
  }

  if (callerHasRepo) {
    return { targetPath: callerRepoRoot, explicit: false, mode: "local" };
  }

  return { targetPath: resolve(baseDir, "."), explicit: false, mode: "local" };
}

export interface SetActiveChompTargetOptions {
  /**
   * When true (e.g. explicit `chomp connect`), permits writing a linked Git worktree path
   * into `~/.chomp/context.json`. Passive commands (`chomp analyze`, `chomp ui`) leave this
   * false so background worktree activity never hijacks global context.
   */
  allowWorktree?: boolean;
}

export function setActiveChompTarget(
  targetPath: string,
  options: SetActiveChompTargetOptions = {},
): ChompMasterContext {
  const repoRoot = resolveGitRepoRoot(targetPath);
  const repoName = resolveRepoName(repoRoot);
  const repoId = toRepoId(repoName);
  const canonicalMaster = getCanonicalChompMasterRoot();
  const now = new Date().toISOString();
  const prev = readMasterContext();
  const existingRecents = prev?.recentRepos ?? [];

  const filtered = existingRecents.filter((r) => r && r.path && resolve(r.path) !== repoRoot);
  const recentRepos: RecentChompRepo[] = [
    { id: repoId, name: repoName, path: repoRoot, lastConnectedAt: now },
    ...filtered,
  ].slice(0, 25);

  const nextCtx: ChompMasterContext = {
    activeRepoId: repoId,
    activeRepoPath: repoRoot,
    activeRepoName: repoName,
    masterRoot: canonicalMaster,
    updatedAt: now,
    recentRepos,
  };

  if (!options.allowWorktree && isLinkedGitWorktree(repoRoot)) {
    return nextCtx;
  }

  const payload = JSON.stringify(nextCtx, null, 2) + "\n";

  // Write to the canonical master workspace fallback only when inside the Chomp monorepo
  if (isChompMasterMonorepo(canonicalMaster)) {
    try {
      const fallbackPath = getWorkspaceFallbackContextPath();
      mkdirSync(dirname(fallbackPath), { recursive: true });
      writeFileSync(fallbackPath, payload, "utf8");
    } catch {
      // Ignore if master workspace is read-only
    }
  }

  // Also write to ~/.chomp/context.json when permitted
  try {
    const ctxPath = getGlobalContextPath();
    mkdirSync(dirname(ctxPath), { recursive: true });
    writeFileSync(ctxPath, payload, "utf8");
  } catch {
    // Ignore EPERM when running inside a restricted sandbox
  }

  return nextCtx;
}

/**
 * Removes an uninstalled repository from `~/.chomp/context.json` (`recentRepos`),
 * switching `activeRepoPath` to the next valid recent repo (or canonical master monorepo)
 * when available, or clearing `~/.chomp/context.json` cleanly in standalone NPM installs
 * so ephemeral `_npx/.../node_modules` paths are never persisted as active targets.
 */
export function clearRemovedChompTarget(removedPath: string): {
  switchedTo: string | null;
  cleared: boolean;
} {
  const repoRoot = resolve(removedPath);
  const prev = readMasterContext();
  if (!prev) {
    return { switchedTo: null, cleared: false };
  }

  const remainingRecents = (prev.recentRepos ?? []).filter(
    (r) => r && r.path && resolve(r.path) !== repoRoot && existsSync(r.path),
  );
  const wasActive =
    Boolean(prev.activeRepoPath) && resolve(prev.activeRepoPath) === repoRoot;

  if (!wasActive) {
    if (remainingRecents.length !== (prev.recentRepos ?? []).length) {
      const updated: ChompMasterContext = {
        ...prev,
        updatedAt: new Date().toISOString(),
        recentRepos: remainingRecents,
      };
      const payload = JSON.stringify(updated, null, 2) + "\n";
      try {
        const ctxPath = getGlobalContextPath();
        mkdirSync(dirname(ctxPath), { recursive: true });
        writeFileSync(ctxPath, payload, "utf8");
      } catch {
        // Ignore sandbox write errors
      }
    }
    return { switchedTo: null, cleared: false };
  }

  if (remainingRecents.length > 0) {
    const nextRepo = remainingRecents[0];
    const nextTarget = resolve(nextRepo.path);
    const canonicalMaster = getCanonicalChompMasterRoot();
    const updated: ChompMasterContext = {
      activeRepoId: nextRepo.id,
      activeRepoPath: nextTarget,
      activeRepoName: nextRepo.name,
      masterRoot: canonicalMaster,
      updatedAt: new Date().toISOString(),
      recentRepos: remainingRecents,
    };
    const payload = JSON.stringify(updated, null, 2) + "\n";
    if (isChompMasterMonorepo(canonicalMaster)) {
      try {
        const fallbackPath = getWorkspaceFallbackContextPath();
        mkdirSync(dirname(fallbackPath), { recursive: true });
        writeFileSync(fallbackPath, payload, "utf8");
      } catch {
        // Ignore read-only workspace
      }
    }
    try {
      const ctxPath = getGlobalContextPath();
      mkdirSync(dirname(ctxPath), { recursive: true });
      writeFileSync(ctxPath, payload, "utf8");
    } catch {
      // Ignore sandbox errors
    }
    return { switchedTo: nextTarget, cleared: false };
  }

  const canonicalMaster = getCanonicalChompMasterRoot();
  if (
    isChompMasterMonorepo(canonicalMaster) &&
    resolve(canonicalMaster) !== repoRoot
  ) {
    setActiveChompTarget(canonicalMaster);
    return { switchedTo: resolve(canonicalMaster), cleared: false };
  }

  try {
    const ctxPath = getGlobalContextPath();
    if (existsSync(ctxPath)) {
      unlinkSync(ctxPath);
    }
  } catch {
    // Ignore sandbox errors
  }
  return { switchedTo: null, cleared: true };
}

/**
 * Resolves the `.git` directory for a repository or git worktree and adds `.chomp/`
 * (and optional extra patterns) to `.git/info/exclude` so Chomp never dirties `.gitignore`
 * or `git status` in external repositories.
 */
export function ensureGitExcludeHasChomp(
  repoRoot: string,
  extraEntries: string[] = [],
): boolean {
  const dotGit = resolve(repoRoot, ".git");
  if (!existsSync(dotGit)) return false;

  let gitDir = dotGit;
  try {
    const stat = statSync(dotGit);
    if (!stat.isDirectory()) {
      const pointer = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (match) {
        gitDir = resolve(repoRoot, match[1].trim());
      } else {
        return false;
      }
    }
  } catch {
    return false;
  }

  const infoDir = resolve(gitDir, "info");
  if (!existsSync(infoDir)) {
    try {
      mkdirSync(infoDir, { recursive: true });
    } catch {
      return false;
    }
  }

  // If .gitignore already ignores .chomp, no need to modify .git/info/exclude
  const gitignorePath = resolve(repoRoot, ".gitignore");
  if (extraEntries.length === 0 && existsSync(gitignorePath)) {
    try {
      const gitignoreLines = readFileSync(gitignorePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim());
      if (
        gitignoreLines.includes(".chomp") ||
        gitignoreLines.includes(".chomp/") ||
        gitignoreLines.includes("/.chomp") ||
        gitignoreLines.includes("/.chomp/")
      ) {
        return false;
      }
    } catch {
      // continue
    }
  }

  const excludePath = resolve(infoDir, "exclude");
  const raw = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const lines = raw.split(/\r?\n/).map((l) => l.trim());
  const required = [".chomp/", ".chomp", ...extraEntries];
  const missing = required.filter((entry) => !lines.includes(entry));
  if (missing.length === 0) return false;

  const prefix = raw.length > 0 && !raw.endsWith("\n") ? `${raw}\n` : raw;
  const block = `\n# --- BEGIN CHOMP IGNORE ---\n${missing.join("\n")}\n# --- END CHOMP IGNORE ---\n`;
  try {
    writeFileSync(excludePath, prefix + block, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers all cloned repos under `<masterRoot>/fixtures/cloned-repos/*` plus `recentRepos`.
 */
export function listKnownTargetRepos(): Array<{
  name: string;
  path: string;
  source: "active" | "recent" | "cloned-fixture" | "master";
  isActive: boolean;
  hasGraphDb: boolean;
}> {
  const masterRoot = getChompMasterRoot();
  const ctx = readMasterContext();
  const activePath = ctx?.activeRepoPath ? resolve(ctx.activeRepoPath) : resolve(masterRoot);
  const byPath = new Map<
    string,
    {
      name: string;
      path: string;
      source: "active" | "recent" | "cloned-fixture" | "master";
      isActive: boolean;
      hasGraphDb: boolean;
    }
  >();

  const addCandidate = (
    repoPath: string,
    source: "active" | "recent" | "cloned-fixture" | "master",
  ) => {
    const abs = resolve(repoPath);
    if (!existsSync(abs)) return;
    const isAct = activePath === abs;
    const existing = byPath.get(abs);
    if (existing) {
      if (isAct) existing.isActive = true;
      if (source === "master" || source === "cloned-fixture") {
        existing.source = source;
      }
      return;
    }
    byPath.set(abs, {
      name: resolveRepoName(abs),
      path: abs,
      source,
      isActive: isAct,
      hasGraphDb: existsSync(resolve(abs, ".chomp", "graph.db")),
    });
  };

  if (isChompMasterMonorepo(masterRoot)) {
    addCandidate(masterRoot, "master");
  }
  if (activePath && (isChompMasterMonorepo(masterRoot) || activePath !== resolve(masterRoot))) {
    addCandidate(activePath, "recent");
  }
  for (const r of ctx?.recentRepos ?? []) {
    if (r?.path) addCandidate(r.path, "recent");
  }

  const clonedDir = resolve(masterRoot, "fixtures", "cloned-repos");
  if (existsSync(clonedDir)) {
    try {
      for (const entry of readdirSync(clonedDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          addCandidate(resolve(clonedDir, entry.name), "cloned-fixture");
        }
      }
    } catch {
      // Ignore read errors
    }
  }

  return Array.from(byPath.values());
}

/**
 * Installs global `chomp` and `chomp-research` CLI shims into `~/.local/bin` (which is on PATH)
 * so the user can run `chomp init`, `chomp connect`, `chomp analyze`, `chomp health`,
 * and `chomp ui` from any directory on the machine without installing `@getchomp/cli` into target repos.
 *
 * Worktree safety: resolves linked Git worktrees back to the primary checkout so ephemeral
 * worktrees never hijack `~/.local/bin/chomp` unless `CHOMP_ALLOW_WORKTREE_SHIM=1` (or
 * `options.allowWorktree === true`) is explicitly passed.
 */
export function installGlobalChompShims(
  binDir = resolve(homedir(), ".local", "bin"),
  options: { allowWorktree?: boolean } = {},
): {
  chompShimPath: string;
  researchShimPath: string;
  chompBin: string;
  researchBin: string;
  skippedWorktreeOverwrite?: boolean;
  targetMasterRoot?: string;
} {
  const allowWorktree = Boolean(
    options.allowWorktree || process.env.CHOMP_ALLOW_WORKTREE_SHIM === "1",
  );
  const rawMasterRoot = getChompMasterRoot();
  const masterRoot = allowWorktree
    ? rawMasterRoot
    : getCanonicalChompMasterRoot(rawMasterRoot);

  const chompShimPath = resolve(binDir, "chomp");
  const researchShimPath = resolve(binDir, "chomp-research");

  if (!allowWorktree && isLinkedGitWorktree(masterRoot) && existsSync(chompShimPath)) {
    return {
      chompShimPath,
      researchShimPath,
      chompBin: chompShimPath,
      researchBin: researchShimPath,
      skippedWorktreeOverwrite: true,
      targetMasterRoot: masterRoot,
    };
  }

  // Published NPM installs (`npm i -g @getchomp/cli` or `npx @getchomp/cli`) have no live monorepo
  // `packages/cli/src/index.ts`; never overwrite `~/.local/bin/chomp` with a broken tsx shim.
  if (!isChompMasterMonorepo(masterRoot)) {
    return {
      chompShimPath,
      researchShimPath,
      chompBin: resolveGlobalChompBinary() ?? "chomp",
      researchBin: researchShimPath,
      targetMasterRoot: masterRoot,
    };
  }

  const tsxBin = [
    resolve(masterRoot, "packages/db/node_modules/.bin/tsx"),
    resolve(masterRoot, "packages/cli/node_modules/.bin/tsx"),
    resolve(masterRoot, "node_modules/.bin/tsx"),
  ].find((p) => existsSync(p)) ?? "npx tsx";

  const cliEntry = resolve(masterRoot, "packages/cli/src/index.ts");
  const researchEntry = resolve(masterRoot, "fixtures/research/research-cli/src/index.ts");

  try {
    if (!existsSync(binDir)) {
      mkdirSync(binDir, { recursive: true });
    }

    const chompScript = [
      "#!/usr/bin/env bash",
      "# Auto-generated Chomp Master CLI shim — runs live TypeScript source from master repo",
      'export INIT_CWD="${INIT_CWD:-$(pwd)}"',
      `export CHOMP_MASTER_ROOT="${masterRoot}"`,
      `exec "${tsxBin}" "${cliEntry}" "$@"`,
      "",
    ].join("\n");
    writeFileSync(chompShimPath, chompScript, "utf8");
    chmodSync(chompShimPath, 0o755);

    const researchScript = [
      "#!/usr/bin/env bash",
      "# Auto-generated Chomp Research CLI shim — runs live TypeScript source from master repo",
      'export INIT_CWD="${INIT_CWD:-$(pwd)}"',
      `export CHOMP_MASTER_ROOT="${masterRoot}"`,
      `exec "${tsxBin}" "${researchEntry}" "$@"`,
      "",
    ].join("\n");
    writeFileSync(researchShimPath, researchScript, "utf8");
    chmodSync(researchShimPath, 0o755);
  } catch {
    // Ignore EPERM when running inside a restricted agent sandbox
  }

  return {
    chompShimPath,
    researchShimPath,
    chompBin: chompShimPath,
    researchBin: researchShimPath,
    targetMasterRoot: masterRoot,
  };
}
