import { execFile, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { LayoutData } from "@getchomp/core";
import { getGitInfoFromFs } from "../utils/git.js";

const execFileAsync = promisify(execFile);

const DISK_LAYOUT_CACHE_VERSION = "v2";
const MAX_DISK_CACHE_FILES = 4;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "out",
  ".chomp",
  ".turbo",
  "coverage",
]);

const SOURCE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|json)$/i;

function hashWorkingTreeStatus(
  repoPath: string,
  headSha: string,
  branchOut: string,
  statusOut: string,
): string {
  const hash = createHash("sha1");
  hash.update(`head:${headSha}:${branchOut}\n`);

  const lines = statusOut.split("\n").filter(Boolean);
  for (const line of lines) {
    // Porcelain format: XY PATH or XY ORIG -> PATH
    const rawPath = line.slice(3).trim();
    const relPath = rawPath.includes(" -> ")
      ? rawPath.split(" -> ").pop()!.trim()
      : rawPath;
    // Ignore ephemeral UI/debug files inside .chomp/ while still tracking .chomp/plugins/** (and legacy .chomp/shims.json)
    if (
      ((relPath.startsWith(".chomp/") || relPath === ".chomp") &&
        !relPath.startsWith(".chomp/plugins/") &&
        relPath !== ".chomp/shims.json") ||
      relPath.endsWith("layout_debug.csv") ||
      relPath.endsWith("matrix_debug.csv")
    ) {
      continue;
    }
    const absPath = resolve(repoPath, relPath);
    let fileMeta = "deleted";
    try {
      if (existsSync(absPath)) {
        const st = statSync(absPath);
        fileMeta = `${Math.trunc(st.mtimeMs)}:${st.size}`;
      }
    } catch {
      // Ignore stat race
    }
    hash.update(`${line.slice(0, 2)}:${relPath}:${fileMeta}\n`);
  }

  // Track .chomp/plugins/** (and legacy .chomp/shims.json) explicitly even when .chomp/ is gitignored
  const pluginsDir = resolve(repoPath, ".chomp", "plugins");
  if (existsSync(pluginsDir)) {
    const walkPlugins = (dir: string, prefix: string, depth: number) => {
      if (depth > 4) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        return;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        const rel = `${prefix}/${e.name}`;
        if (e.isDirectory()) {
          walkPlugins(full, rel, depth + 1);
        } else if (e.isFile()) {
          try {
            const st = statSync(full);
            hash.update(`plugin:${rel}:${Math.trunc(st.mtimeMs)}:${st.size}\n`);
          } catch {
            // Ignore stat race
          }
        }
      }
    };
    walkPlugins(pluginsDir, ".chomp/plugins", 0);
  }

  const legacyShimsPath = resolve(repoPath, ".chomp", "shims.json");
  if (existsSync(legacyShimsPath)) {
    try {
      const st = statSync(legacyShimsPath);
      hash.update(`shims:${Math.trunc(st.mtimeMs)}:${st.size}\n`);
    } catch {
      // Ignore stat race
    }
  }

  return hash.digest("hex").slice(0, 16);
}

function computeFsFallbackFingerprint(repoPath: string): string {
  // Fallback when git CLI is unavailable or directory is not a git repo:
  // walk source files and hash their count, total size, and max mtimeMs.
  let fileCount = 0;
  let totalSize = 0;
  let maxMtime = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name)) {
        try {
          const st = statSync(full);
          fileCount++;
          totalSize += st.size;
          if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        } catch {
          // Ignore transient file errors
        }
      }
    }
  };

  walk(repoPath, 0);
  return `fs:${fileCount}:${totalSize}:${Math.trunc(maxMtime)}`;
}

/**
 * Computes a fast, deterministic fingerprint of the working tree at `repoPath`
 * so `GET /api/layout?diff=true` can be served from memory in <5ms whenever
 * no source files have been modified since the last diff layout build.
 */
export function computeWorkingTreeFingerprint(repoPath?: string): string {
  if (!repoPath || !existsSync(repoPath)) {
    return "no-repo";
  }

  try {
    const headSha = execSync("git rev-parse HEAD", {
      cwd: repoPath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    const branchOut = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: repoPath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    const statusOut = execSync("git status --porcelain -uall", {
      cwd: repoPath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    return hashWorkingTreeStatus(repoPath, headSha, branchOut, statusOut);
  } catch {
    return computeFsFallbackFingerprint(repoPath);
  }
}

const wtFingerprintCache = new Map<string, { expiresAt: number; value: string }>();
const wtFingerprintInFlight = new Map<string, Promise<string>>();

/**
 * Clears the short-lived TTL cache used by `computeWorkingTreeFingerprintAsync`.
 */
export function clearWorkingTreeFingerprintCache(repoPath?: string): void {
  if (!repoPath) {
    wtFingerprintCache.clear();
    return;
  }
  wtFingerprintCache.delete(resolve(repoPath));
}

/**
 * Non-blocking, single-flight, TTL-cached version of `computeWorkingTreeFingerprint`
 * for `chomp ui` polling routes (`/api/layout/fingerprint`, `/api/layout`, `/api/graph`).
 * Produces the exact same SHA-1 digest as `computeWorkingTreeFingerprint` without
 * blocking the Node.js event loop via `execSync`.
 */
export async function computeWorkingTreeFingerprintAsync(
  repoPath?: string,
  options: { ttlMs?: number } = {},
): Promise<string> {
  if (!repoPath || !existsSync(repoPath)) {
    return "no-repo";
  }

  const absRepo = resolve(repoPath);
  const ttlMs = options.ttlMs ?? 1500;
  const now = Date.now();
  const cached = wtFingerprintCache.get(absRepo);
  if (ttlMs > 0 && cached && cached.expiresAt > now) {
    return cached.value;
  }

  const pending = wtFingerprintInFlight.get(absRepo);
  if (pending) {
    return pending;
  }

  const promise = (async (): Promise<string> => {
    try {
      const fsGit = getGitInfoFromFs(absRepo);
      let headSha = fsGit.commitSha;
      let branchOut = fsGit.commitSha ? (fsGit.branchName ?? "HEAD") : undefined;
      let statusOut: string;

      if (headSha && branchOut) {
        const statusRes = await execFileAsync(
          "git",
          ["status", "--porcelain", "-uall"],
          { cwd: absRepo, timeout: 8000, maxBuffer: 16 * 1024 * 1024 },
        );
        statusOut = statusRes.stdout;
      } else {
        const [shaRes, branchRes, statusRes] = await Promise.all([
          execFileAsync("git", ["rev-parse", "HEAD"], {
            cwd: absRepo,
            timeout: 8000,
          }),
          execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
            cwd: absRepo,
            timeout: 8000,
          }),
          execFileAsync("git", ["status", "--porcelain", "-uall"], {
            cwd: absRepo,
            timeout: 8000,
            maxBuffer: 16 * 1024 * 1024,
          }),
        ]);
        headSha = shaRes.stdout.trim();
        branchOut = branchRes.stdout.trim();
        statusOut = statusRes.stdout;
      }

      return hashWorkingTreeStatus(absRepo, headSha, branchOut, statusOut);
    } catch {
      return computeFsFallbackFingerprint(absRepo);
    }
  })()
    .then((digest) => {
      if (ttlMs > 0) {
        if (wtFingerprintCache.size >= 32) {
          const oldest = wtFingerprintCache.keys().next().value;
          if (oldest) wtFingerprintCache.delete(oldest);
        }
        wtFingerprintCache.set(absRepo, {
          expiresAt: Date.now() + ttlMs,
          value: digest,
        });
      }
      return digest;
    })
    .finally(() => {
      wtFingerprintInFlight.delete(absRepo);
    });

  wtFingerprintInFlight.set(absRepo, promise);
  return promise;
}

function resolveDiskCacheDir(dbPath: string): string {
  return join(dirname(dbPath), "cache");
}

function buildDiskCacheFilename(cacheSeed: string): string {
  const digest = createHash("sha1")
    .update(`${DISK_LAYOUT_CACHE_VERSION}:${cacheSeed}`)
    .digest("hex")
    .slice(0, 20);
  return `layout-${digest}.json`;
}

export function readDiskLayoutCache(
  dbPath: string,
  cacheSeed: string,
): LayoutData | null {
  try {
    const filePath = join(
      resolveDiskCacheDir(dbPath),
      buildDiskCacheFilename(cacheSeed),
    );
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      version?: string;
      layout?: LayoutData;
    };
    if (
      raw?.version !== DISK_LAYOUT_CACHE_VERSION ||
      !raw.layout ||
      !Array.isArray(raw.layout.nodes)
    ) {
      return null;
    }
    return raw.layout;
  } catch {
    return null;
  }
}

export function writeDiskLayoutCache(
  dbPath: string,
  cacheSeed: string,
  layout: LayoutData,
): void {
  try {
    const cacheDir = resolveDiskCacheDir(dbPath);
    mkdirSync(cacheDir, { recursive: true });
    const filename = buildDiskCacheFilename(cacheSeed);
    const targetFile = join(cacheDir, filename);
    writeFileSync(
      targetFile,
      JSON.stringify({
        version: DISK_LAYOUT_CACHE_VERSION,
        savedAt: new Date().toISOString(),
        layout,
      }),
      "utf8",
    );

    // Prune older cached layout files so `.chomp/cache/` stays bounded
    const entries = readdirSync(cacheDir)
      .filter((f) => f.startsWith("layout-") && f.endsWith(".json"))
      .map((f) => {
        const full = join(cacheDir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { f, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of entries.slice(MAX_DISK_CACHE_FILES)) {
      try {
        unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // Non-fatal if `.chomp/cache` is read-only
  }
}

export function clearDiskLayoutCache(dbPath: string): void {
  try {
    const cacheDir = resolveDiskCacheDir(dbPath);
    if (!existsSync(cacheDir)) return;
    // Remove layout-*.json and layout-diff-*.json while preserving immutable ref-graph-<sha12>.json entries
    for (const entry of readdirSync(cacheDir)) {
      if (entry.startsWith("layout-") && entry.endsWith(".json")) {
        try {
          unlinkSync(join(cacheDir, entry));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

const MAX_DIFF_LAYOUT_CACHE_FILES = 8;

function buildDiffDiskCacheFilename(
  baseSha: string,
  targetSha: string,
  cacheSeed: string,
): string {
  const shaA = baseSha.trim().slice(0, 12);
  const shaB = targetSha.trim().slice(0, 12);
  const seedHash = createHash("sha1")
    .update(`${DISK_LAYOUT_CACHE_VERSION}:${cacheSeed}`)
    .digest("hex")
    .slice(0, 10);
  return `layout-diff-${shaA}-${shaB}-${seedHash}.json`;
}

export function readDiskDiffLayoutCache(
  dbPath: string,
  baseSha: string,
  targetSha: string,
  cacheSeed: string,
): LayoutData | null {
  try {
    const filePath = join(
      resolveDiskCacheDir(dbPath),
      buildDiffDiskCacheFilename(baseSha, targetSha, cacheSeed),
    );
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      version?: string;
      layout?: LayoutData;
    };
    if (
      raw?.version !== DISK_LAYOUT_CACHE_VERSION ||
      !raw.layout ||
      !Array.isArray(raw.layout.nodes)
    ) {
      return null;
    }
    return raw.layout;
  } catch {
    return null;
  }
}

export function writeDiskDiffLayoutCache(
  dbPath: string,
  baseSha: string,
  targetSha: string,
  cacheSeed: string,
  layout: LayoutData,
): void {
  try {
    const cacheDir = resolveDiskCacheDir(dbPath);
    mkdirSync(cacheDir, { recursive: true });
    const filename = buildDiffDiskCacheFilename(baseSha, targetSha, cacheSeed);
    writeFileSync(
      join(cacheDir, filename),
      JSON.stringify({
        version: DISK_LAYOUT_CACHE_VERSION,
        savedAt: new Date().toISOString(),
        layout,
      }),
      "utf8",
    );

    const entries = readdirSync(cacheDir)
      .filter((f) => f.startsWith("layout-diff-") && f.endsWith(".json"))
      .map((f) => {
        const full = join(cacheDir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of entries.slice(MAX_DIFF_LAYOUT_CACHE_FILES)) {
      try {
        unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  } catch {
    // Non-fatal
  }
}
