/**
 * @file modelWarnings.ts
 * Pure, runtime-agnostic (Cloudflare Worker / Browser / Node) deterministic detectors for
 * repository-level Partial Model / Unmodeled Stack warnings (`[PAT-VIS-15]`).
 *
 * Zero filesystem, zero compiler, and zero network dependencies. Optional disk-discovered
 * facts (`extraDetectedDeps`, `nestedRuntimeDirs`, `hasSupabaseFunctions`, `hasUserBoundaries`,
 * `activeConventionSets`) may be supplied by Node callers (`packages/cli`, `packages/mcp`).
 */

import type { EvidenceRecord, RepresentationGraph, StructuralEdge, StructuralNode } from '../types/index.js';
import type { ModelWarning } from './types.js';

export const INIT_GRAVITY_MIN_EDGES = 25;
export const INIT_GRAVITY_MIN_FILES = 5;

export const BUILTIN_CONVENTION_SET_IDS = [
  'nextjs',
  'react',
  'express',
  'mcp',
  'drizzle',
  'payload',
  'astro',
  'sveltekit',
  'supabase',
  'expo',
  'core',
] as const;

export const MULTI_RUNTIME_CONTAINER_DIRS = new Set<string>([
  'apps',
  'packages',
  'services',
  'frontend',
  'backend',
  'client',
  'server',
  'web',
  'mobile',
  'api',
  'workers',
  'worker',
  'functions',
  'supabase',
  'edge',
  'desktop',
  'admin',
  'studio',
  'portal',
]);

interface UnmodeledFrameworkSpec {
  id: string;
  label: string;
  deps: readonly string[];
  conventionSetId: string;
  degradedHint: string;
  supersededByDeps?: readonly string[];
}

const UNMODELED_FRAMEWORK_SPECS: readonly UnmodeledFrameworkSpec[] = [
  {
    id: 'expo-router',
    label: 'Expo Router (expo-router)',
    deps: ['expo-router'],
    conventionSetId: 'expo',
    degradedHint: 'Expo Router screens and layouts are shown as generic exports',
  },
  {
    id: 'react-native',
    label: 'React Native (react-native)',
    deps: ['react-native'],
    conventionSetId: 'react-native',
    degradedHint: 'imperative navigator screens are shown as generic components/exports',
    supersededByDeps: ['expo-router', 'next'],
  },
  {
    id: 'nuxt',
    label: 'Nuxt (nuxt)',
    deps: ['nuxt'],
    conventionSetId: 'nuxt',
    degradedHint: 'file-based pages, server routes, and auto-imports are shown as generic exports',
  },
  {
    id: 'remix',
    label: 'Remix (@remix-run/*)',
    deps: ['@remix-run/react', '@remix-run/node', '@remix-run/cloudflare'],
    conventionSetId: 'remix',
    degradedHint: 'route modules and nested layout outlets are partially modeled as generic exports',
  },
  {
    id: 'angular',
    label: 'Angular (@angular/core)',
    deps: ['@angular/core'],
    conventionSetId: 'angular',
    degradedHint: 'Angular component templates and module wiring are partially modeled',
  },
  {
    id: 'solid-start',
    label: 'SolidStart (solid-start)',
    deps: ['solid-start', '@solidjs/start'],
    conventionSetId: 'solid-start',
    degradedHint: 'file-based routes and server functions are shown as generic exports',
  },
  {
    id: 'fastify',
    label: 'Fastify (fastify)',
    deps: ['fastify'],
    conventionSetId: 'fastify',
    degradedHint: 'plugin-scoped route registrations may appear as generic calls',
  },
  {
    id: 'koa',
    label: 'Koa (koa)',
    deps: ['koa'],
    conventionSetId: 'koa',
    degradedHint: 'Koa router and middleware chains may appear as generic calls',
  },
];

export interface DetectGraphModelWarningsOptions {
  /** Optional package filter (`packageName`). */
  packageName?: string;
  /** Active convention set IDs (defaults to `BUILTIN_CONVENTION_SET_IDS`). */
  activeConventionSets?: Iterable<string>;
  /** Extra dependencies discovered from `package.json` manifests on disk. */
  extraDetectedDeps?: Iterable<string>;
  /** Nested runtime directory relative paths discovered from manifests (`<dir>/<subDir>/package.json`, `deno.json`, etc.). */
  nestedRuntimeDirs?: Iterable<string>;
  /** True when `<repoRoot>/supabase/functions` exists on disk. */
  hasSupabaseFunctions?: boolean;
  /** True when user configured explicit `chomp.config.json#boundaries`. */
  hasUserBoundaries?: boolean;
}

function getEvidenceList(ev: EvidenceRecord | EvidenceRecord[] | undefined): EvidenceRecord[] {
  if (!ev) return [];
  return Array.isArray(ev) ? ev : [ev];
}

function getPrimarySyntaxLoc(entity: {
  evidence?: EvidenceRecord | EvidenceRecord[];
}): { filePath: string; lineNumber?: number } | null {
  const list = getEvidenceList(entity.evidence);
  const syntaxEv = list.find(
    (r) =>
      r &&
      typeof r.filePath === 'string' &&
      r.evidenceRole !== 'import-match' &&
      r.evidenceRole !== 'target-signature'
  );
  const chosen = syntaxEv ?? list.find((r) => r && typeof r.filePath === 'string');
  if (!chosen?.filePath) return null;
  return {
    filePath: chosen.filePath.replace(/\\/g, '/'),
    lineNumber: chosen.lineNumber,
  };
}

function getPrimarySyntaxFilePath(entity: {
  evidence?: EvidenceRecord | EvidenceRecord[];
}): string | undefined {
  return getPrimarySyntaxLoc(entity)?.filePath;
}

function parseDuFiles(meta: unknown): string[] {
  if (!meta) return [];
  let obj: any = meta;
  if (typeof meta === 'string') {
    try {
      obj = JSON.parse(meta);
    } catch {
      return [];
    }
  }
  if (obj && Array.isArray(obj.analyzedFiles)) {
    return obj.analyzedFiles.filter((f: unknown): f is string => typeof f === 'string');
  }
  return [];
}

function collectAllAnalyzedFiles(
  graph: Pick<RepresentationGraph, 'nodes' | 'edges' | 'analyzedFiles'>
): string[] {
  const files = new Set<string>();
  if (Array.isArray(graph.analyzedFiles)) {
    for (const f of graph.analyzedFiles) {
      if (typeof f === 'string' && f.trim()) {
        files.add(f.replace(/\\/g, '/'));
      }
    }
  }
  for (const n of graph.nodes ?? []) {
    if (n.type === 'BOUNDARY' && n.entityType === 'DEPLOYMENT_UNIT') {
      for (const f of parseDuFiles(n.metadata)) {
        files.add(f.replace(/\\/g, '/'));
      }
    }
    if ((n.scope ?? 'USER') === 'USER' && n.type !== 'OPEN_CONNECTOR') {
      const fp = getPrimarySyntaxFilePath(n);
      if (fp) files.add(fp);
    }
  }
  return [...files].sort();
}

function normalizePackageSpecifier(pkgLabel: string): string {
  const raw = pkgLabel.replace(/^Package:\s*/, '').trim();
  if (!raw || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('node:')) {
    return raw;
  }
  if (raw.startsWith('@')) {
    const parts = raw.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : raw;
  }
  return raw.split('/')[0];
}

/**
 * Pure deterministic model-honesty warning detector (`[PAT-VIS-15]`).
 */
export function detectGraphModelWarnings(
  graph: Pick<RepresentationGraph, 'nodes' | 'edges' | 'analyzedFiles'>,
  options?: DetectGraphModelWarningsOptions
): ModelWarning[] {
  const warnings: ModelWarning[] = [];
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];
  const pkgFilter = options?.packageName?.trim().toLowerCase();

  const nodeById = new Map<string, StructuralNode>(nodes.map((n) => [n.id, n]));
  const duNodes = nodes.filter(
    (n) => n.type === 'BOUNDARY' && n.entityType === 'DEPLOYMENT_UNIT' && (n.scope ?? 'USER') === 'USER'
  );
  const duLabelById = new Map<string, string>();
  for (const du of duNodes) {
    duLabelById.set(du.id, du.name.replace(/^Deployment Unit:\s*/, '').trim() || du.name);
  }
  const resolveDuLabel = (node: StructuralNode | undefined): string | undefined => {
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 8) {
      if (cur.entityType === 'DEPLOYMENT_UNIT') {
        return duLabelById.get(cur.id);
      }
      cur = cur.parentBoundaryId ? nodeById.get(cur.parentBoundaryId) : undefined;
    }
    return undefined;
  };

  const allFiles = collectAllAnalyzedFiles(graph);
  const activeConventions = new Set<string>(
    [...(options?.activeConventionSets ?? BUILTIN_CONVENTION_SET_IDS)].map((f) =>
      f.trim().toLowerCase()
    )
  );

  // -------------------------------------------------------------------------
  // 1. UNMODELED_FRAMEWORK
  // -------------------------------------------------------------------------
  const detectedDeps = new Set<string>();
  for (const n of nodes) {
    if (n.type === 'OPEN_CONNECTOR' && n.entityType === 'EXTERNAL_PACKAGE') {
      const dep = normalizePackageSpecifier(n.name);
      if (dep) detectedDeps.add(dep);
    }
  }
  if (options?.extraDetectedDeps) {
    for (const dep of options.extraDetectedDeps) {
      if (dep) detectedDeps.add(dep);
    }
  }

  const unmodeledLabels: string[] = [];
  const unmodeledReasons: string[] = [];
  const affectedFrameworkFiles: string[] = [];

  for (const spec of UNMODELED_FRAMEWORK_SPECS) {
    if (!spec.deps.some((d) => detectedDeps.has(d))) continue;
    if (spec.supersededByDeps?.some((sup) => detectedDeps.has(sup))) continue;

    if (!activeConventions.has(spec.conventionSetId)) {
      unmodeledLabels.push(spec.label);
      unmodeledReasons.push(
        `Detected ${spec.label} without an active convention pack — ${spec.degradedHint}.`
      );
      continue;
    }

    if (spec.conventionSetId === 'expo') {
      const expoAppFiles = allFiles.filter((f) =>
        /(?:^|\/)app\/[^/]+\.(?:tsx|ts|jsx|js)$/i.test(f)
      );
      const expoContractCount = nodes.filter(
        (n) => n.patternId === 'contract.expo-router-screen-and-layout'
      ).length;
      if (expoAppFiles.length > 0 && expoContractCount === 0) {
        unmodeledLabels.push(spec.label);
        unmodeledReasons.push(
          `Detected ${spec.label} with ${expoAppFiles.length} app/ route file(s) and 0 modeled Expo contracts — ${spec.degradedHint}.`
        );
        affectedFrameworkFiles.push(...expoAppFiles.slice(0, 3));
      }
    }
  }

  const supabaseFnEntryFiles = allFiles.filter((f) =>
    /(?:^|\/)supabase\/functions\/(?!_|\.)[^/]+\/index\.(?:ts|tsx|js|mjs)$/i.test(f)
  );
  const hasSupabaseFnMarker =
    Boolean(options?.hasSupabaseFunctions) ||
    supabaseFnEntryFiles.length > 0 ||
    nodes.some(
      (n) =>
        n.type === 'OPEN_CONNECTOR' &&
        (n.name.startsWith('Package: https://deno.land/') ||
          n.name.startsWith('Package: https://esm.sh/'))
    );

  if (hasSupabaseFnMarker) {
    const edgeFnContractCount = nodes.filter(
      (n) => n.patternId === 'contract.supabase-deno-edge-function-serve'
    ).length;
    if (!activeConventions.has('supabase')) {
      unmodeledLabels.push('Supabase Edge Functions (supabase/functions/)');
      unmodeledReasons.push(
        'Detected supabase/functions/ Deno runtime without an active Supabase convention pack — Edge Function handlers collapse into module Init.'
      );
      affectedFrameworkFiles.push(...supabaseFnEntryFiles.slice(0, 3));
    } else if (supabaseFnEntryFiles.length > 0 && edgeFnContractCount === 0) {
      unmodeledLabels.push('Supabase Edge Functions (supabase/functions/)');
      unmodeledReasons.push(
        `Detected ${supabaseFnEntryFiles.length} supabase/functions/*/index.* entrypoint(s) with 0 modeled Edge Function contracts — handlers may be collapsed into Init.`
      );
      affectedFrameworkFiles.push(...supabaseFnEntryFiles.slice(0, 3));
    }
  }

  if (unmodeledLabels.length > 0 && !pkgFilter) {
    warnings.push({
      kind: 'UNMODELED_FRAMEWORK',
      ruleId: 'UNMODELED_FRAMEWORK',
      severity: 'ADVISORY',
      title: `Unmodeled stack conventions (${unmodeledLabels.join(', ')})`,
      summary: unmodeledReasons.join(' '),
      remediation:
        'Add declarative rules under chomp.config.json#conventions ([PAT-EXT-28]), bridge custom wrappers via chomp_local_shims, or re-run `chomp analyze` if the graph is stale.',
      frameworks: unmodeledLabels,
      ...(affectedFrameworkFiles.length > 0
        ? { affectedFiles: [...new Set(affectedFrameworkFiles)].slice(0, 6) }
        : {}),
    });
  }

  // -------------------------------------------------------------------------
  // 2. UNSPLIT_MULTI_RUNTIME
  // -------------------------------------------------------------------------
  if (duNodes.length === 1 && !options?.hasUserBoundaries && !pkgFilter) {
    const singleDuLabel = duLabelById.get(duNodes[0].id) ?? duNodes[0].name;
    const candidateRuntimes = new Set<string>();

    if (options?.nestedRuntimeDirs) {
      for (const dir of options.nestedRuntimeDirs) {
        if (dir && dir !== '.') candidateRuntimes.add(dir);
      }
    }
    if (options?.hasSupabaseFunctions) {
      candidateRuntimes.add('supabase/functions');
    }

    const filesByRuntimeRoot = new Map<string, string[]>();
    for (const fp of allFiles) {
      const segs = fp.split('/').filter(Boolean);
      if (segs.length < 2) continue;
      const top = segs[0];
      if (!MULTI_RUNTIME_CONTAINER_DIRS.has(top)) continue;
      const runtimeKey =
        (top === 'apps' || top === 'packages' || top === 'services') && segs.length >= 3
          ? `${top}/${segs[1]}`
          : top === 'supabase' && segs[1] === 'functions'
            ? 'supabase/functions'
            : top;
      const bucket = filesByRuntimeRoot.get(runtimeKey) ?? [];
      bucket.push(fp);
      filesByRuntimeRoot.set(runtimeKey, bucket);
    }

    const populatedSubtrees = [...filesByRuntimeRoot.entries()]
      .filter(([, list]) => list.length >= 2)
      .map(([key]) => key)
      .sort();

    let hasDisconnectedRuntimeSubtrees = false;
    if (populatedSubtrees.length >= 2) {
      const subtreeForFile = (fp: string | undefined): string | undefined => {
        if (!fp) return undefined;
        for (const root of populatedSubtrees) {
          if (fp === root || fp.startsWith(`${root}/`)) return root;
        }
        return undefined;
      };

      const subtreeByNodeId = new Map<string, string>();
      for (const n of nodes) {
        if (n.type === 'OPEN_CONNECTOR' || n.entityType === 'DEPLOYMENT_UNIT') continue;
        const st = subtreeForFile(getPrimarySyntaxFilePath(n));
        if (st) subtreeByNodeId.set(n.id, st);
      }

      let crossSubtreeCodeEdges = 0;
      for (const e of edges) {
        if (!e.targetId || e.entityType === 'REQUESTS') continue;
        const srcSt =
          subtreeByNodeId.get(e.sourceId) ?? subtreeForFile(getPrimarySyntaxFilePath(e));
        const tgtSt = subtreeByNodeId.get(e.targetId);
        if (srcSt && tgtSt && srcSt !== tgtSt) {
          crossSubtreeCodeEdges++;
        }
      }

      if (crossSubtreeCodeEdges === 0) {
        hasDisconnectedRuntimeSubtrees = true;
        for (const st of populatedSubtrees) candidateRuntimes.add(st);
      }
    }

    if (candidateRuntimes.size >= 2) {
      const runtimeList = [...candidateRuntimes].sort();
      const reasonDetail = hasDisconnectedRuntimeSubtrees
        ? `top-level runtime trees [${runtimeList.join(', ')}] have 0 cross-tree module edges`
        : `nested runtime manifests were detected at [${runtimeList.join(', ')}]`;
      warnings.push({
        kind: 'UNSPLIT_MULTI_RUNTIME',
        ruleId: 'UNSPLIT_MULTI_RUNTIME',
        severity: 'ADVISORY',
        packageName: singleDuLabel,
        title: `Multiple runtimes merged into '${singleDuLabel}'`,
        summary: `Only 1 DEPLOYMENT_UNIT ('${singleDuLabel}') was emitted while ${reasonDetail}. Cross-runtime HTTP/RPC boundaries may be hidden inside a single package box.`,
        remediation:
          'Configure explicit runtime splits in chomp.config.json#boundaries ([PAT-EXT-30]) or re-run `chomp analyze` to emit separate DEPLOYMENT_UNIT boundaries.',
        candidateRuntimes: runtimeList,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 3. INIT_BLOCK_GRAVITY_WELL
  // -------------------------------------------------------------------------
  const BUILTIN_INIT_CALL_PREFIX_RE =
    /^(?:Object|Array|String|Number|Boolean|Math|Date|JSON|Promise|RegExp|Map|Set|WeakMap|WeakSet|Symbol|Reflect|Intl|Error|TypeError|RangeError|URL|URLSearchParams|Headers|Response|Request|Buffer|console|process|Deno|Bun)\./;
  const BUILTIN_INIT_BARE_CALLS = new Set<string>([
    'require',
    'parseInt',
    'parseFloat',
    'isNaN',
    'isFinite',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'setImmediate',
    'clearImmediate',
    'queueMicrotask',
    'structuredClone',
    'encodeURIComponent',
    'decodeURIComponent',
    'atob',
    'btoa',
  ]);

  const contractDeclaredLocs = new Set<string>();
  for (const n of nodes) {
    if (n.type !== 'CONTRACT') continue;
    for (const ev of getEvidenceList(n.evidence)) {
      if (ev?.filePath && ev?.lineNumber) {
        contractDeclaredLocs.add(`${ev.filePath.replace(/\\/g, '/')}:${ev.lineNumber}`);
      }
    }
  }

  const isBehavioralInitEdge = (e: StructuralEdge): boolean => {
    if (e.targetId) {
      const tgt = nodeById.get(e.targetId);
      if (!tgt) return false;
      if (
        tgt.entityType === 'EXTERNAL_PACKAGE' ||
        tgt.entityType === 'NODE_BUILTIN' ||
        tgt.entityType === 'DEPLOYMENT_UNIT'
      ) {
        return false;
      }
      return true;
    }
    if (e.confidence === 'LOW') return false;
    const rawCall = (e.name ?? '')
      .replace(/^Call:\s*/i, '')
      .replace(/\(.*\)$/, '')
      .trim();
    if (!rawCall) return false;
    if (BUILTIN_INIT_CALL_PREFIX_RE.test(rawCall) || BUILTIN_INIT_BARE_CALLS.has(rawCall)) {
      return false;
    }
    return true;
  };

  const behavioralCallersByInitId = new Map<
    string,
    { edgeCount: number; edgeCountByFile: Map<string, number> }
  >();

  for (const e of edges) {
    if ((e.scope ?? 'USER') !== 'USER') continue;
    const src = nodeById.get(e.sourceId);
    if (!src || src.entityType !== 'INIT_BLOCK') continue;
    if (!isBehavioralInitEdge(e)) continue;

    const evList = getEvidenceList(e.evidence);
    const syntaxEvs = evList.filter(
      (r) =>
        r &&
        typeof r.filePath === 'string' &&
        r.evidenceRole !== 'import-match' &&
        r.evidenceRole !== 'target-signature'
    );
    const candidateEvs =
      syntaxEvs.length > 0
        ? syntaxEvs
        : evList.filter((r) => r && typeof r.filePath === 'string').slice(0, 1);

    const validFilesForEdge = new Set<string>();
    for (const ev of candidateEvs) {
      const fp = ev.filePath.replace(/\\/g, '/');
      if (!fp) continue;
      if (/(?:^|\/)scripts\//i.test(fp)) continue;
      if (ev.lineNumber && contractDeclaredLocs.has(`${fp}:${ev.lineNumber}`)) {
        continue;
      }
      validFilesForEdge.add(fp);
    }
    if (validFilesForEdge.size === 0) continue;

    let bucket = behavioralCallersByInitId.get(src.id);
    if (!bucket) {
      bucket = { edgeCount: 0, edgeCountByFile: new Map<string, number>() };
      behavioralCallersByInitId.set(src.id, bucket);
    }
    bucket.edgeCount += validFilesForEdge.size;
    for (const fp of validFilesForEdge) {
      bucket.edgeCountByFile.set(fp, (bucket.edgeCountByFile.get(fp) ?? 0) + 1);
    }
  }

  for (const [initId, bucket] of behavioralCallersByInitId.entries()) {
    if (bucket.edgeCount < INIT_GRAVITY_MIN_EDGES) continue;
    if (bucket.edgeCountByFile.size < INIT_GRAVITY_MIN_FILES) continue;
    const initNode = nodeById.get(initId)!;
    const pkgName = resolveDuLabel(initNode) ?? initNode.name.replace(/^Init:\s*/, '').trim();
    if (pkgFilter && pkgName.toLowerCase() !== pkgFilter) continue;

    const sortedFiles = [...bucket.edgeCountByFile.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
    );
    const topFiles = sortedFiles.slice(0, 6).map(([fp, count]) => `${fp} (${count})`);

    warnings.push({
      kind: 'INIT_BLOCK_GRAVITY_WELL',
      ruleId: 'INIT_BLOCK_GRAVITY_WELL',
      severity: 'ADVISORY',
      packageName: pkgName,
      title: `'${initNode.name}' absorbed ${bucket.edgeCount} calls across ${bucket.edgeCountByFile.size} files`,
      summary: `'${initNode.name}' owns ${bucket.edgeCount} behavioral outgoing edges spanning ${bucket.edgeCountByFile.size} source files (top files: ${topFiles.slice(0, 3).join(', ')}). Unmodeled top-level callback registrations (e.g. serve(handler), cron/queue wrappers) are likely collapsing into module Init.`,
      remediation:
        'Declare an entrypoint rule in chomp.config.json#conventions ([PAT-EXT-28]) or extract named exported handler functions so each entrypoint forms its own contract.',
      edgeCount: bucket.edgeCount,
      fileCount: bucket.edgeCountByFile.size,
      affectedFiles: sortedFiles.slice(0, 10).map(([fp]) => fp),
    });
  }

  return warnings;
}
