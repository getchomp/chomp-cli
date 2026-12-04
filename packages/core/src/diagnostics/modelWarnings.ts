/**
 * @file modelWarnings.ts
 * Node.js filesystem-enriched wrapper around `detectGraphModelWarnings` (`[PAT-VIS-15]`).
 *
 * Scans `<repoPath>` for nested `package.json`, `deno.json(c)`, `supabase/functions/`, and
 * `chomp.config.json` (`conventions` & `boundaries`) when available on disk, then delegates
 * to the pure, runtime-agnostic `detectGraphModelWarnings` engine.
 */

import fs from 'fs';
import path from 'path';
import type { RepresentationGraph } from '../types/index.js';
import type { ModelWarning } from '../layout/types.js';
import {
  MULTI_RUNTIME_CONTAINER_DIRS,
  detectGraphModelWarnings,
} from '../layout/modelWarnings.js';
import { CONVENTION_SETS, loadUserConventionSets } from '../extractor/conventions/index.js';
import { hasSupabaseFunctionsRuntime, loadUserBoundaryRules } from '../extractor/workspaceResolver.js';

export interface DetectModelWarningsOptions {
  /** Optional local repository root on disk for manifest (`package.json`, `deno.json`, `supabase/functions/`) inspection. */
  repoPath?: string;
  /** Optional package filter (`packageName` or path prefix). */
  packageName?: string;
  /** Optional explicit override of active convention set IDs. */
  activeConventionSets?: readonly string[];
}

function readDepsFromPackageJson(pkgJsonPath: string): string[] {
  const deps: string[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as Record<string, unknown>;
    for (const field of ['dependencies', 'devDependencies'] as const) {
      const obj = raw[field];
      if (obj && typeof obj === 'object') {
        deps.push(...Object.keys(obj as Record<string, unknown>));
      }
    }
  } catch {
    // Ignore malformed package.json
  }
  return deps;
}

function scanRepoDiskFacts(repoRoot: string): {
  extraDetectedDeps: string[];
  nestedRuntimeDirs: string[];
  hasSupabaseFunctions: boolean;
} {
  const extraDetectedDeps = new Set<string>();
  const nestedRuntimeDirs = new Set<string>();
  const hasSupabaseFunctions = hasSupabaseFunctionsRuntime(repoRoot);

  const checkDir = (relDir: string) => {
    const absDir = relDir === '.' ? repoRoot : path.join(repoRoot, relDir);
    const pkgPath = path.join(absDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      for (const d of readDepsFromPackageJson(pkgPath)) extraDetectedDeps.add(d);
      if (relDir !== '.') nestedRuntimeDirs.add(relDir);
    }
    if (
      relDir !== '.' &&
      (fs.existsSync(path.join(absDir, 'deno.json')) ||
        fs.existsSync(path.join(absDir, 'deno.jsonc')))
    ) {
      nestedRuntimeDirs.add(relDir);
    }
  };

  checkDir('.');
  try {
    const level1 = fs.readdirSync(repoRoot, { withFileTypes: true });
    for (const d1 of level1) {
      if (
        !d1.isDirectory() ||
        d1.name.startsWith('.') ||
        d1.name === 'node_modules' ||
        d1.name === 'dist' ||
        d1.name === 'build'
      ) {
        continue;
      }
      const rel1 = d1.name;
      checkDir(rel1);
      if (!MULTI_RUNTIME_CONTAINER_DIRS.has(d1.name)) continue;
      const level2 = fs.readdirSync(path.join(repoRoot, rel1), { withFileTypes: true });
      for (const d2 of level2) {
        if (
          !d2.isDirectory() ||
          d2.name.startsWith('.') ||
          d2.name.startsWith('_') ||
          d2.name === 'node_modules'
        ) {
          continue;
        }
        checkDir(`${rel1}/${d2.name}`);
      }
    }
  } catch {
    // Ignore fs scan errors
  }

  return {
    extraDetectedDeps: [...extraDetectedDeps].sort(),
    nestedRuntimeDirs: [...nestedRuntimeDirs].sort(),
    hasSupabaseFunctions,
  };
}

/**
 * Runs all three deterministic Partial Model / Unmodeled Stack detectors (`[PAT-VIS-15]`),
 * enriching with local disk manifest facts when `options.repoPath` exists.
 */
export function detectModelHonestyWarnings(
  graph: Pick<RepresentationGraph, 'nodes' | 'edges' | 'analyzedFiles'>,
  options?: DetectModelWarningsOptions
): ModelWarning[] {
  const repoPath =
    options?.repoPath && fs.existsSync(options.repoPath)
      ? path.resolve(options.repoPath)
      : undefined;

  const activeConventions = new Set<string>(
    (options?.activeConventionSets ?? CONVENTION_SETS.map((s) => s.framework)).map((f) =>
      f.trim().toLowerCase()
    )
  );
  if (repoPath && !options?.activeConventionSets) {
    try {
      for (const userSet of loadUserConventionSets(repoPath)) {
        activeConventions.add(userSet.framework.trim().toLowerCase());
      }
    } catch {
      // Ignore malformed user conventions
    }
  }

  const diskFacts = repoPath ? scanRepoDiskFacts(repoPath) : undefined;
  const hasUserBoundaries = repoPath
    ? loadUserBoundaryRules(repoPath, path.basename(repoPath)).length > 0
    : false;

  return detectGraphModelWarnings(graph, {
    packageName: options?.packageName,
    activeConventionSets: activeConventions,
    extraDetectedDeps: diskFacts?.extraDetectedDeps,
    nestedRuntimeDirs: diskFacts?.nestedRuntimeDirs,
    hasSupabaseFunctions: diskFacts?.hasSupabaseFunctions,
    hasUserBoundaries,
  });
}
