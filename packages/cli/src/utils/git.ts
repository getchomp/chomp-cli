import { execFile, execFileSync, execSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitRepoIdentity {
  repoRoot: string;
  gitDir: string;
  commonDir: string;
  primaryRepoRoot: string;
  isLinkedWorktree: boolean;
}

export interface GitInfo {
  commitSha?: string;
  branchName?: string;
  commitMessage?: string;
  remoteUrl?: string;
}

export interface GitBranchOption {
  name: string;
  commitSha: string;
  fullCommitSha: string;
  subject?: string;
  committedAt?: string;
  isCurrent: boolean;
  isDefaultBase: boolean;
  worktreePath?: string;
  hasCachedGraphDb?: boolean;
}

export interface GitDiffTargetsResponse {
  currentBranch: string;
  currentCommitSha: string;
  defaultBaseBranch: string;
  workingTreeDirty: boolean;
  dirtyFileCount: number;
  branches: GitBranchOption[];
}

export interface ResolvedGitRefCommit {
  ref: string;
  commitSha: string;
  fullCommitSha: string;
  branchName?: string;
  commitMessage?: string;
}

export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_CEILING_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  return env;
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * Resolves Git repository / worktree identity using pure filesystem reads (zero subprocesses).
 * Distinguishes primary checkouts from linked Git worktrees (`git worktree add`) and maps
 * linked worktrees back to their shared `commonDir` and `primaryRepoRoot`.
 */
export function getGitRepoIdentity(inputPath: string): GitRepoIdentity | null {
  const abs = resolve(inputPath);
  let dir = abs;
  try {
    if (existsSync(abs) && !statSync(abs).isDirectory()) {
      dir = dirname(abs);
    }
  } catch {
    return null;
  }

  let cur = dir;
  let gitEntryPath: string | undefined;
  let gitOwnerDir: string | undefined;
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(cur, '.git');
    if (existsSync(candidate)) {
      gitEntryPath = candidate;
      gitOwnerDir = cur;
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitEntryPath || !gitOwnerDir) return null;

  try {
    const stat = statSync(gitEntryPath);
    const repoRoot = safeRealpath(gitOwnerDir);
    if (stat.isDirectory()) {
      const gitDir = safeRealpath(gitEntryPath);
      return {
        repoRoot,
        gitDir,
        commonDir: gitDir,
        primaryRepoRoot: repoRoot,
        isLinkedWorktree: false,
      };
    }

    if (stat.isFile()) {
      const ptr = readFileSync(gitEntryPath, 'utf-8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(ptr);
      if (!match) return null;

      const rawGitDir = resolve(gitOwnerDir, match[1].trim());
      const gitDir = safeRealpath(rawGitDir);
      let commonDir = gitDir;
      let hasCommonDirPointer = false;

      const commonDirFile = resolve(rawGitDir, 'commondir');
      if (existsSync(commonDirFile)) {
        const relCommon = readFileSync(commonDirFile, 'utf-8').trim();
        if (relCommon) {
          commonDir = safeRealpath(resolve(rawGitDir, relCommon));
          hasCommonDirPointer = true;
        }
      }

      const normalizedGitDir = gitDir.replace(/\\/g, '/');
      const wtMatch = /^(.*\/\.git)\/worktrees\/[^/]+\/?$/.exec(normalizedGitDir);
      const isLinkedWorktree =
        (hasCommonDirPointer && commonDir !== gitDir) || Boolean(wtMatch);

      let primaryRepoRoot = repoRoot;
      if (isLinkedWorktree) {
        if (basename(commonDir) === '.git') {
          primaryRepoRoot = safeRealpath(dirname(commonDir));
        } else if (wtMatch && wtMatch[1]) {
          primaryRepoRoot = safeRealpath(dirname(wtMatch[1]));
        }
      }

      return {
        repoRoot,
        gitDir,
        commonDir,
        primaryRepoRoot,
        isLinkedWorktree,
      };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Returns `true` when `inputPath` resides inside a linked Git worktree (created via
 * `git worktree add`) rather than the repository's primary checkout.
 */
export function isLinkedGitWorktree(inputPath: string): boolean {
  return getGitRepoIdentity(inputPath)?.isLinkedWorktree ?? false;
}

/**
 * Returns `true` when `pathA` and `pathB` belong to the same underlying Git repository
 * (e.g., `main` and a linked Git worktree sharing the same `.git` common directory).
 */
export function sharesGitRepository(pathA: string, pathB: string): boolean {
  const idA = getGitRepoIdentity(pathA);
  const idB = getGitRepoIdentity(pathB);
  if (!idA || !idB) return false;
  return idA.commonDir === idB.commonDir;
}

/**
 * Resolves the canonical repository name for `inputPath` (`[PAT-VIS-24]`, `[PAT-CLI-13]`).
 *
 * When running inside a Git worktree (where `.git` is a pointer file containing
 * `gitdir: /path/to/<repo>/.git/worktrees/<worktree>`), resolves `commondir` back to
 * the parent repository root (`<repo>`) instead of returning the worktree/branch directory name.
 * Preserves standalone non-git fixture directories (`fixtures/cloned-repos/<name>`,
 * `fixtures/test-repos/<name>`, or isolated `.chomp/` target directories).
 */
export function resolveRepoName(inputPath: string): string {
  const abs = resolve(inputPath);
  let dir = abs;
  try {
    if (existsSync(abs) && !statSync(abs).isDirectory()) {
      dir = dirname(abs);
    }
  } catch {
    // Path may not exist yet (e.g. dry-run); fall back to basename(abs)
  }

  const posixDir = dir.replace(/\\/g, '/');
  const fixtureMatch = /\/fixtures\/(?:cloned-repos|test-repos)\/([^/]+)(?:\/|$)/.exec(posixDir);
  if (fixtureMatch) {
    const matchEnd =
      posixDir.indexOf(fixtureMatch[0]) + fixtureMatch[0].replace(/\/$/, '').length;
    const fixtureRoot = dir.slice(0, matchEnd);
    if (!existsSync(resolve(fixtureRoot, '.git'))) {
      return fixtureMatch[1];
    }
  }

  if (existsSync(resolve(dir, '.chomp')) && !existsSync(resolve(dir, '.git'))) {
    return basename(dir);
  }

  try {
    let cur = dir;
    let gitEntryPath: string | undefined;
    let gitOwnerDir: string | undefined;
    for (let i = 0; i < 8; i++) {
      const candidate = resolve(cur, '.git');
      if (existsSync(candidate)) {
        gitEntryPath = candidate;
        gitOwnerDir = cur;
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    if (gitEntryPath && gitOwnerDir) {
      const stat = statSync(gitEntryPath);
      if (stat.isFile()) {
        const ptr = readFileSync(gitEntryPath, 'utf-8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(ptr);
        if (match) {
          const gitDir = resolve(gitOwnerDir, match[1].trim());
          const commonDirFile = resolve(gitDir, 'commondir');
          if (existsSync(commonDirFile)) {
            const relCommon = readFileSync(commonDirFile, 'utf-8').trim();
            if (relCommon) {
              const commonDir = resolve(gitDir, relCommon);
              if (basename(commonDir) === '.git') {
                return basename(dirname(commonDir));
              }
              const cleanBare = basename(commonDir).replace(/\.git$/i, '');
              if (cleanBare) return cleanBare;
            }
          }
          const normalizedGitDir = gitDir.replace(/\\/g, '/');
          const wtMatch = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(normalizedGitDir);
          if (wtMatch && wtMatch[1]) {
            return basename(wtMatch[1]);
          }
          return basename(gitOwnerDir);
        }
      }
      if (stat.isDirectory()) {
        if (
          gitOwnerDir !== dir &&
          existsSync(resolve(dir, 'package.json')) &&
          !dir.startsWith(resolve(gitOwnerDir, 'packages') + '/') &&
          !dir.startsWith(resolve(gitOwnerDir, 'apps') + '/')
        ) {
          return basename(dir);
        }
        if (!posixDir.includes('/.chomp/')) {
          return basename(gitOwnerDir);
        }
      }
    }
  } catch {
    // Fall back to basename(dir)
  }

  return basename(dir);
}

export function normalizeGitRemoteWebUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  // SSH SCP-like syntax: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@]+@)?([a-zA-Z0-9.-]+):([a-zA-Z0-9._/-]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (scpMatch && !trimmed.includes('://')) {
    const [, host, repoPath] = scpMatch;
    return `https://${host}/${repoPath.replace(/^\/+/, '')}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ssh:') {
      const cleanPath = parsed.pathname.replace(/\.git\/?$/, '').replace(/\/+$/, '');
      if (!cleanPath || cleanPath === '/') return undefined;
      const protocol = parsed.protocol === 'http:' ? 'http:' : 'https:';
      return `${protocol}//${parsed.host}${cleanPath}`;
    }
  } catch {
    // Ignore malformed remote URLs
  }
  return undefined;
}

function readRemoteOriginFromGitConfig(commonDir: string): string | undefined {
  try {
    const configPath = resolve(commonDir, 'config');
    if (!existsSync(configPath)) return undefined;
    const raw = readFileSync(configPath, 'utf-8');
    const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(raw);
    if (!originBlock) return undefined;
    const urlLine = /^\s*url\s*=\s*(.+)$/m.exec(originBlock[1]);
    return normalizeGitRemoteWebUrl(urlLine?.[1]);
  } catch {
    return undefined;
  }
}

function readGitInfoFromFs(startDir: string): {
  commitSha?: string;
  branchName?: string;
  commitMessage?: string;
  remoteUrl?: string;
} {
  try {
    let cur = resolve(startDir);
    let gitEntryPath: string | undefined;
    for (let i = 0; i < 8; i++) {
      const candidate = resolve(cur, '.git');
      if (existsSync(candidate)) {
        gitEntryPath = candidate;
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!gitEntryPath) return {};

    let gitDir = gitEntryPath;
    if (statSync(gitEntryPath).isFile()) {
      const ptr = readFileSync(gitEntryPath, 'utf-8').trim();
      if (ptr.startsWith('gitdir:')) {
        gitDir = resolve(dirname(gitEntryPath), ptr.slice('gitdir:'.length).trim());
      }
    }

    let commonDir = gitDir;
    const commonDirFile = resolve(gitDir, 'commondir');
    if (existsSync(commonDirFile)) {
      const relCommon = readFileSync(commonDirFile, 'utf-8').trim();
      if (relCommon) {
        commonDir = resolve(gitDir, relCommon);
      }
    }

    let commitMessage: string | undefined;
    for (const base of [gitDir, commonDir]) {
      const editMsgFile = resolve(base, 'COMMIT_EDITMSG');
      if (existsSync(editMsgFile)) {
        const rawMsg = readFileSync(editMsgFile, 'utf-8')
          .split('\n')
          .filter((line) => !line.startsWith('#'))
          .join('\n')
          .trim();
        if (rawMsg) {
          commitMessage = rawMsg;
          break;
        }
      }
    }

    const remoteUrl = readRemoteOriginFromGitConfig(commonDir);

    const headFile = resolve(gitDir, 'HEAD');
    if (!existsSync(headFile)) return remoteUrl ? { remoteUrl } : {};
    const headRaw = readFileSync(headFile, 'utf-8').trim();

    if (headRaw.startsWith('ref:')) {
      const refPath = headRaw.slice('ref:'.length).trim();
      const branchName = refPath.startsWith('refs/heads/')
        ? refPath.slice('refs/heads/'.length)
        : undefined;

      for (const base of [gitDir, commonDir]) {
        const looseRef = resolve(base, refPath);
        if (existsSync(looseRef)) {
          const sha = readFileSync(looseRef, 'utf-8').trim();
          if (sha) return { commitSha: sha, branchName, commitMessage, remoteUrl };
        }
      }

      const packedRefs = resolve(commonDir, 'packed-refs');
      if (existsSync(packedRefs)) {
        const lines = readFileSync(packedRefs, 'utf-8').split('\n');
        for (const line of lines) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [sha, ref] = line.trim().split(/\s+/);
          if (ref === refPath && sha) {
            return { commitSha: sha, branchName, commitMessage, remoteUrl };
          }
        }
      }

      return { branchName, commitMessage, remoteUrl };
    }

    if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
      return { commitSha: headRaw, commitMessage, remoteUrl };
    }
    return remoteUrl ? { remoteUrl } : {};
  } catch {
    return {};
  }
}

export function getGitInfo(cwd: string): {
  commitSha?: string;
  branchName?: string;
  commitMessage?: string;
  remoteUrl?: string;
} {
  const absCwd = resolve(cwd);
  if (
    (absCwd.includes('/fixtures/cloned-repos/') || absCwd.includes('/fixtures/test-repos/')) &&
    !existsSync(resolve(absCwd, '.git'))
  ) {
    return {};
  }
  try {
    const commitSha = execSync('git rev-parse HEAD', {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const branchName = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    let commitMessage: string | undefined;
    try {
      commitMessage = execSync('git log -1 --pretty=%B', {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // Ignore if git log fails on empty repo
    }
    let remoteUrl: string | undefined;
    try {
      const rawRemote = execSync('git config --get remote.origin.url', {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      remoteUrl = normalizeGitRemoteWebUrl(rawRemote);
    } catch {
      // Ignore if origin remote is not configured
    }

    return {
      commitSha: commitSha || undefined,
      branchName: branchName === 'HEAD' ? undefined : branchName || undefined, // handle detached head
      commitMessage: commitMessage || undefined,
      remoteUrl,
    };
  } catch {
    // Fallback to direct .git/HEAD filesystem inspection if git CLI fails or is restricted
    return readGitInfoFromFs(cwd);
  }
}

const gitInfoAsyncCache = new Map<string, { expiresAt: number; value: GitInfo }>();
const gitInfoInFlight = new Map<string, Promise<GitInfo>>();
const commitMessageByShaCache = new Map<string, string>();

/**
 * Fast, zero-subprocess branch/HEAD reader backed purely by `.git/HEAD` filesystem reads.
 * Safe to invoke on high-frequency polling routes (`/api/view`, `/api/status`) without blocking.
 */
export function getGitInfoFromFs(cwd: string): GitInfo {
  const absCwd = resolve(cwd);
  if (
    (absCwd.includes('/fixtures/cloned-repos/') || absCwd.includes('/fixtures/test-repos/')) &&
    !existsSync(resolve(absCwd, '.git'))
  ) {
    return {};
  }
  return readGitInfoFromFs(absCwd);
}

/**
 * Non-blocking, TTL-cached, single-flight equivalent of `getGitInfo` for HTTP server routes.
 * Uses direct `.git/` filesystem reads first for `branchName`, `commitSha`, and `remoteUrl`,
 * and only spawns async `git log -1` once per commit SHA (or falls back to async `git` when
 * ref resolution isn't available directly on disk).
 */
export async function getGitInfoAsync(
  cwd: string,
  options: { ttlMs?: number; includeCommitMessage?: boolean } = {},
): Promise<GitInfo> {
  const absCwd = resolve(cwd);
  if (
    (absCwd.includes('/fixtures/cloned-repos/') || absCwd.includes('/fixtures/test-repos/')) &&
    !existsSync(resolve(absCwd, '.git'))
  ) {
    return {};
  }

  const ttlMs = options.ttlMs ?? 1500;
  const includeCommitMessage = options.includeCommitMessage ?? true;
  const cacheKey = `${absCwd}:${includeCommitMessage ? 'full' : 'meta'}`;
  const now = Date.now();
  const cached = gitInfoAsyncCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const existing = gitInfoInFlight.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<GitInfo> => {
    const fsInfo = readGitInfoFromFs(absCwd);
    let commitSha = fsInfo.commitSha;
    let branchName = fsInfo.branchName;
    let remoteUrl = fsInfo.remoteUrl;
    let commitMessage: string | undefined;

    if (!commitSha) {
      try {
        const [shaRes, branchRes] = await Promise.all([
          execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: absCwd, timeout: 4000 }),
          execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: absCwd, timeout: 4000 }),
        ]);
        const sha = shaRes.stdout.trim();
        const br = branchRes.stdout.trim();
        if (sha) commitSha = sha;
        if (br && br !== 'HEAD') branchName = br;
      } catch {
        // Not a git repo or unborn HEAD; keep filesystem result
      }
    }

    if (includeCommitMessage && commitSha) {
      const msgKey = `${absCwd}:${commitSha}`;
      const cachedMsg = commitMessageByShaCache.get(msgKey);
      if (cachedMsg !== undefined) {
        commitMessage = cachedMsg || undefined;
      } else {
        try {
          const { stdout } = await execFileAsync('git', ['log', '-1', '--pretty=%B'], {
            cwd: absCwd,
            timeout: 4000,
          });
          const msg = stdout.trim();
          if (commitMessageByShaCache.size >= 64) {
            const oldest = commitMessageByShaCache.keys().next().value;
            if (oldest) commitMessageByShaCache.delete(oldest);
          }
          commitMessageByShaCache.set(msgKey, msg);
          commitMessage = msg || undefined;
        } catch {
          commitMessage = fsInfo.commitMessage;
        }
      }
    } else if (includeCommitMessage) {
      commitMessage = fsInfo.commitMessage;
    }

    if (!remoteUrl && commitSha) {
      try {
        const { stdout } = await execFileAsync('git', ['config', '--get', 'remote.origin.url'], {
          cwd: absCwd,
          timeout: 4000,
        });
        remoteUrl = normalizeGitRemoteWebUrl(stdout.trim());
      } catch {
        // No origin remote configured
      }
    }

    const result: GitInfo = {
      ...(commitSha ? { commitSha } : {}),
      ...(branchName ? { branchName } : {}),
      ...(commitMessage ? { commitMessage } : {}),
      ...(remoteUrl ? { remoteUrl } : {}),
    };

    if (ttlMs > 0) {
      if (gitInfoAsyncCache.size >= 64) {
        const oldest = gitInfoAsyncCache.keys().next().value;
        if (oldest) gitInfoAsyncCache.delete(oldest);
      }
      gitInfoAsyncCache.set(cacheKey, {
        expiresAt: Date.now() + ttlMs,
        value: result,
      });
    }
    return result;
  })().finally(() => {
    gitInfoInFlight.delete(cacheKey);
  });

  gitInfoInFlight.set(cacheKey, promise);
  return promise;
}

interface ParsedWorktreeEntry {
  worktreePath: string;
  headSha?: string;
  branchName?: string;
  hasCachedGraphDb: boolean;
}

function parseWorktreePorcelain(porcelainOut: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  const blocks = porcelainOut.split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    let wtPath: string | undefined;
    let headSha: string | undefined;
    let branchName: string | undefined;
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        wtPath = safeRealpath(line.slice('worktree '.length).trim());
      } else if (line.startsWith('HEAD ')) {
        headSha = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branchName = ref.startsWith('refs/heads/')
          ? ref.slice('refs/heads/'.length)
          : ref;
      }
    }
    if (wtPath) {
      entries.push({
        worktreePath: wtPath,
        headSha,
        branchName,
        hasCachedGraphDb: existsSync(resolve(wtPath, '.chomp', 'graph.db')),
      });
    }
  }
  return entries;
}

function countMeaningfulDirtyFiles(statusOut: string): number {
  let count = 0;
  for (const line of statusOut.split('\n')) {
    if (!line || line.length < 4) continue;
    const rawPath = line.slice(3).trim();
    if (!rawPath) continue;
    const relPath = (rawPath.includes(' -> ')
      ? rawPath.split(' -> ').pop()!.trim()
      : rawPath
    ).replace(/\\/g, '/');
    if (
      ((relPath.startsWith('.chomp/') || relPath === '.chomp') &&
        !relPath.startsWith('.chomp/plugins/') &&
        relPath !== '.chomp/shims.json') ||
      relPath.endsWith('layout_debug.csv') ||
      relPath.endsWith('matrix_debug.csv')
    ) {
      continue;
    }
    count++;
  }
  return count;
}

function assembleGitDiffTargets(params: {
  currentBranch: string;
  currentCommitSha: string;
  forEachRefOut: string;
  worktreesOut: string;
  statusOut: string;
  originHeadRef?: string;
}): GitDiffTargetsResponse {
  const worktrees = parseWorktreePorcelain(params.worktreesOut);
  const worktreeByBranch = new Map<string, ParsedWorktreeEntry>();
  for (const wt of worktrees) {
    if (wt.branchName) {
      worktreeByBranch.set(wt.branchName, wt);
    }
  }

  const rawBranches: Array<Omit<GitBranchOption, 'isDefaultBase'>> = [];
  for (const line of params.forEachRefOut.split('\n')) {
    if (!line.trim()) continue;
    const [name, shortSha, fullSha, committedAt, ...subjectParts] = line.split('\t');
    if (!name || !fullSha) continue;
    const wt = worktreeByBranch.get(name);
    const subject = subjectParts.join('\t').trim();
    rawBranches.push({
      name,
      commitSha: (shortSha || fullSha.slice(0, 7)).trim(),
      fullCommitSha: fullSha.trim(),
      ...(subject ? { subject } : {}),
      ...(committedAt ? { committedAt: committedAt.trim() } : {}),
      isCurrent: name === params.currentBranch,
      ...(wt ? { worktreePath: wt.worktreePath, hasCachedGraphDb: wt.hasCachedGraphDb } : {}),
    });
  }

  const branchNames = new Set(rawBranches.map((b) => b.name));
  const originDefault = params.originHeadRef
    ?.trim()
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^origin\//, '');
  const defaultBaseBranch =
    originDefault && branchNames.has(originDefault)
      ? originDefault
      : branchNames.has('main')
        ? 'main'
        : branchNames.has('master')
          ? 'master'
          : params.currentBranch || rawBranches[0]?.name || 'main';

  const branches: GitBranchOption[] = rawBranches.map((b) => ({
    ...b,
    isDefaultBase: b.name === defaultBaseBranch,
  }));

  // Promote defaultBaseBranch and currentBranch to the top while preserving recent committerdate order
  branches.sort((a, b) => {
    const rank = (item: GitBranchOption) =>
      item.isCurrent ? 0 : item.isDefaultBase ? 1 : 2;
    return rank(a) - rank(b);
  });

  const dirtyFileCount = countMeaningfulDirtyFiles(params.statusOut);
  return {
    currentBranch: params.currentBranch || defaultBaseBranch,
    currentCommitSha: params.currentCommitSha
      ? params.currentCommitSha.slice(0, 7)
      : '',
    defaultBaseBranch,
    workingTreeDirty: dirtyFileCount > 0,
    dirtyFileCount,
    branches,
  };
}

/**
 * Non-blocking discovery of local Git branches, linked Git worktrees, cached `.chomp/graph.db`
 * availability, and working-tree dirty state (`GET /api/git/branches`).
 */
export async function listGitBranchesAndWorktrees(
  repoPath: string,
): Promise<GitDiffTargetsResponse> {
  const absRepo = resolve(repoPath);
  const env = cleanGitEnv();
  const gitInfo = await getGitInfoAsync(absRepo, { ttlMs: 1000 });
  const currentBranch = gitInfo.branchName || 'HEAD';
  const currentCommitSha = gitInfo.commitSha || '';

  try {
    const [refsRes, wtRes, statusRes, originHeadRes] = await Promise.all([
      execFileAsync(
        'git',
        [
          'for-each-ref',
          '--sort=-committerdate',
          '--format=%(refname:short)\t%(objectname:short)\t%(objectname)\t%(committerdate:iso-strict)\t%(subject)',
          'refs/heads',
        ],
        { cwd: absRepo, env, timeout: 6000, maxBuffer: 8 * 1024 * 1024 },
      ),
      execFileAsync('git', ['worktree', 'list', '--porcelain'], {
        cwd: absRepo,
        env,
        timeout: 6000,
      }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['status', '--porcelain', '-uall'], {
        cwd: absRepo,
        env,
        timeout: 6000,
        maxBuffer: 16 * 1024 * 1024,
      }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], {
        cwd: absRepo,
        env,
        timeout: 3000,
      }).catch(() => ({ stdout: '' })),
    ]);

    return assembleGitDiffTargets({
      currentBranch,
      currentCommitSha,
      forEachRefOut: refsRes.stdout,
      worktreesOut: wtRes.stdout,
      statusOut: statusRes.stdout,
      originHeadRef: originHeadRes.stdout,
    });
  } catch {
    return {
      currentBranch,
      currentCommitSha: currentCommitSha ? currentCommitSha.slice(0, 7) : '',
      defaultBaseBranch: currentBranch || 'main',
      workingTreeDirty: false,
      dirtyFileCount: 0,
      branches: currentBranch
        ? [
            {
              name: currentBranch,
              commitSha: currentCommitSha.slice(0, 7),
              fullCommitSha: currentCommitSha,
              subject: gitInfo.commitMessage,
              isCurrent: true,
              isDefaultBase: true,
            },
          ]
        : [],
    };
  }
}

export async function resolveGitRefInfo(
  repoPath: string,
  refOrBranch: string,
  gitTargets?: GitDiffTargetsResponse | null,
): Promise<ResolvedGitRefCommit | null> {
  const cleanRef = refOrBranch.trim();
  if (!cleanRef || cleanRef.startsWith('-')) return null;
  if (gitTargets?.branches) {
    const matched = gitTargets.branches.find((b) => b.name === cleanRef);
    if (matched && /^[0-9a-f]{40}$/i.test(matched.fullCommitSha)) {
      return {
        ref: cleanRef,
        commitSha: matched.commitSha || matched.fullCommitSha.slice(0, 7),
        fullCommitSha: matched.fullCommitSha,
        branchName: matched.name,
        ...(matched.subject ? { commitMessage: matched.subject } : {}),
      };
    }
  }
  return resolveGitRefCommitAsync(repoPath, cleanRef);
}

export async function resolveGitRefCommitAsync(
  repoPath: string,
  refOrBranch: string,
): Promise<ResolvedGitRefCommit | null> {
  const cleanRef = refOrBranch.trim();
  if (!cleanRef || cleanRef.startsWith('-')) return null;
  const absRepo = resolve(repoPath);
  const env = cleanGitEnv();
  try {
    const { stdout: shaOut } = await execFileAsync(
      'git',
      ['rev-parse', '--verify', `${cleanRef}^{commit}`],
      { cwd: absRepo, env, timeout: 5000 },
    );
    const fullCommitSha = shaOut.trim();
    if (!/^[0-9a-f]{40}$/i.test(fullCommitSha)) return null;

    let commitMessage: string | undefined;
    try {
      const { stdout: msgOut } = await execFileAsync(
        'git',
        ['log', '-1', '--pretty=%B', fullCommitSha],
        { cwd: absRepo, env, timeout: 4000 },
      );
      commitMessage = msgOut.trim() || undefined;
    } catch {
      // Ignore missing commit message
    }

    let branchName: string | undefined;
    try {
      const { stdout: refCheck } = await execFileAsync(
        'git',
        ['show-ref', '--verify', '--quiet', `refs/heads/${cleanRef}`],
        { cwd: absRepo, env, timeout: 3000 },
      );
      void refCheck;
      branchName = cleanRef;
    } catch {
      if (cleanRef === 'HEAD') {
        const info = await getGitInfoAsync(absRepo, { includeCommitMessage: false });
        branchName = info.branchName;
      }
    }

    return {
      ref: cleanRef,
      commitSha: fullCommitSha.slice(0, 7),
      fullCommitSha,
      ...(branchName ? { branchName } : {}),
      ...(commitMessage ? { commitMessage } : {}),
    };
  } catch {
    return null;
  }
}
