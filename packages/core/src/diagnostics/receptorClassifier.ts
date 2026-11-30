/**
 * Pure in-memory Database Dialect & External Receptor Classifier (`[PAT-VIS-16]`).
 *
 * Separated from `scoutSanity.ts` (which performs filesystem/workspace scans) so
 * edge runtimes such as `apps/cloud-layout-worker` can classify external receptors
 * with zero filesystem or TypeScript compiler dependencies.
 */

import type {
  EvidenceRecord,
  RepresentationGraph,
  StructuralEdge,
  StructuralNode,
} from '../types/index.js';

export type DatabaseReceptorDialect =
  | 'Database: PostgreSQL'
  | 'Database: MySQL'
  | 'Database: SQLite'
  | 'Database: MongoDB'
  | 'Database: SQL';

export interface ExternalReceptorSpec {
  pkg: string;
  nodeLabel: string;
  receptorId: string;
}

function getPrimaryEvidence(
  entity: Pick<StructuralNode | StructuralEdge, 'evidence'>
): EvidenceRecord | undefined {
  const ev = entity.evidence;
  if (!ev) return undefined;
  return Array.isArray(ev) ? ev[0] : ev;
}

const POSTGRES_PACKAGE_SPECS = new Set([
  'pg',
  'pg-pool',
  'pg-promise',
  'postgres',
  '@neondatabase/serverless',
  '@vercel/postgres',
  '@supabase/supabase-js',
  '@supabase/ssr',
  '@prisma/adapter-pg',
  '@prisma/adapter-neon',
  '@electric-sql/pglite',
  '@payloadcms/db-postgres',
  '@payloadcms/db-vercel-postgres',
]);

const POSTGRES_PACKAGE_PREFIXES = [
  'drizzle-orm/pg-core',
  'drizzle-orm/node-postgres',
  'drizzle-orm/postgres-js',
  'drizzle-orm/neon-',
  'drizzle-orm/vercel-postgres',
  'drizzle-orm/supabase',
  'drizzle-orm/pglite',
  'drizzle-orm/aws-data-api/pg',
  'drizzle-orm/prisma/pg',
  'drizzle-orm/xata',
];

const MYSQL_PACKAGE_SPECS = new Set([
  'mysql',
  'mysql2',
  'mysql2/promise',
  '@planetscale/database',
  '@prisma/adapter-planetscale',
  '@prisma/adapter-mariadb',
  'mariadb',
]);

const MYSQL_PACKAGE_PREFIXES = [
  'drizzle-orm/mysql-core',
  'drizzle-orm/mysql2',
  'drizzle-orm/planetscale-',
  'drizzle-orm/tidb-',
];

const SQLITE_PACKAGE_SPECS = new Set([
  'better-sqlite3',
  'sqlite3',
  'sqlite',
  '@libsql/client',
  '@prisma/adapter-libsql',
  '@prisma/adapter-better-sqlite3',
  'sql.js',
  '@payloadcms/db-sqlite',
]);

const SQLITE_PACKAGE_PREFIXES = [
  'drizzle-orm/sqlite-core',
  'drizzle-orm/better-sqlite3',
  'drizzle-orm/libsql',
  'drizzle-orm/d1',
  'drizzle-orm/bun-sqlite',
  'drizzle-orm/expo-sqlite',
  'drizzle-orm/op-sqlite',
  'drizzle-orm/sql-js',
];

const MONGODB_PACKAGE_SPECS = new Set([
  'mongodb',
  'mongoose',
  '@payloadcms/db-mongodb',
  '@typegoose/typegoose',
]);

function classifyPackageSpecifierDialect(spec: string): DatabaseReceptorDialect | null {
  const s = spec.trim().toLowerCase();
  if (
    POSTGRES_PACKAGE_SPECS.has(s) ||
    POSTGRES_PACKAGE_PREFIXES.some((p) => s === p || s.startsWith(p))
  ) {
    return 'Database: PostgreSQL';
  }
  if (
    MYSQL_PACKAGE_SPECS.has(s) ||
    MYSQL_PACKAGE_PREFIXES.some((p) => s === p || s.startsWith(p))
  ) {
    return 'Database: MySQL';
  }
  if (
    SQLITE_PACKAGE_SPECS.has(s) ||
    SQLITE_PACKAGE_PREFIXES.some((p) => s === p || s.startsWith(p))
  ) {
    return 'Database: SQLite';
  }
  if (MONGODB_PACKAGE_SPECS.has(s)) {
    return 'Database: MongoDB';
  }
  return null;
}

function classifySchemaOrAdapterNodeDialect(node: StructuralNode): DatabaseReceptorDialect | null {
  const meta =
    node.metadata && typeof node.metadata === 'object'
      ? (node.metadata as Record<string, any>)
      : undefined;
  const metaDialect = typeof meta?.dialect === 'string' ? meta.dialect.toLowerCase() : '';
  if (metaDialect === 'postgresql' || metaDialect === 'postgres') return 'Database: PostgreSQL';
  if (metaDialect === 'mysql') return 'Database: MySQL';
  if (metaDialect === 'sqlite') return 'Database: SQLite';
  if (metaDialect === 'mongodb' || metaDialect === 'mongo') return 'Database: MongoDB';

  if (node.entityType === 'DB_SCHEMA' || node.patternId === 'contract.drizzle-schema') {
    const evs = Array.isArray(node.evidence)
      ? node.evidence
      : node.evidence
        ? [node.evidence]
        : [];
    for (const ev of evs) {
      const snip = ev?.snippet ?? '';
      if (/\b(?:pgTable|pgEnum|pgSchema)\b/.test(snip)) return 'Database: PostgreSQL';
      if (/\b(?:mysqlTable|mysqlEnum|mysqlSchema)\b/.test(snip)) return 'Database: MySQL';
      if (/\b(?:sqliteTable)\b/.test(snip)) return 'Database: SQLite';
    }
  }

  if (node.patternId === 'open-connector.payload-db-adapter') {
    const lower = node.name.toLowerCase();
    if (lower.includes('postgres')) return 'Database: PostgreSQL';
    if (lower.includes('sqlite')) return 'Database: SQLite';
    if (lower.includes('mongoose') || lower.includes('mongo')) return 'Database: MongoDB';
  }

  return null;
}

function resolveDialectSet(dialects: Set<DatabaseReceptorDialect>): DatabaseReceptorDialect {
  if (dialects.size === 1) {
    return [...dialects][0];
  }
  const sqlOnly = [...dialects].filter(
    (d) =>
      d === 'Database: PostgreSQL' ||
      d === 'Database: MySQL' ||
      d === 'Database: SQLite'
  );
  if (sqlOnly.length === 1) {
    return sqlOnly[0];
  }
  return 'Database: SQL';
}

function normalizeUnitShortLabel(name: string): string {
  return name.replace(/^Deployment Unit:\s*/i, '').split('/').pop() || name;
}

export function inferDatabaseDialectFromGraph(
  graph?: Pick<RepresentationGraph, 'nodes'> | null
): {
  defaultDialect: DatabaseReceptorDialect;
  dialectByPackage: Record<string, DatabaseReceptorDialect>;
} {
  if (!graph || !Array.isArray(graph.nodes)) {
    return { defaultDialect: 'Database: SQL', dialectByPackage: {} };
  }

  const nodeById = new Map<string, StructuralNode>();
  const unitInfoById = new Map<
    string,
    { label: string; unitPath: string; analyzedFiles: Set<string> }
  >();

  for (const n of graph.nodes) {
    if (!nodeById.has(n.id)) nodeById.set(n.id, n);
    if (n.type === 'BOUNDARY' && n.entityType === 'DEPLOYMENT_UNIT') {
      const label = normalizeUnitShortLabel(n.name);
      const ev = getPrimaryEvidence(n);
      const unitPath = ev?.filePath && ev.filePath !== '.' ? ev.filePath.replace(/\/+$/, '') : '';
      const meta =
        n.metadata && typeof n.metadata === 'object'
          ? (n.metadata as Record<string, any>)
          : undefined;
      const files = Array.isArray(meta?.analyzedFiles)
        ? new Set<string>(meta.analyzedFiles.filter((f: unknown): f is string => typeof f === 'string'))
        : new Set<string>();
      unitInfoById.set(n.id, { label, unitPath, analyzedFiles: files });
    }
  }

  const findUnitLabelForNode = (n: StructuralNode): string[] => {
    const labels = new Set<string>();
    let cur: StructuralNode | undefined = n;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.entityType === 'DEPLOYMENT_UNIT') {
        labels.add(normalizeUnitShortLabel(cur.name));
        break;
      }
      cur = cur.parentBoundaryId ? nodeById.get(cur.parentBoundaryId) : undefined;
    }
    if (labels.size > 0) return [...labels];

    const evs = Array.isArray(n.evidence) ? n.evidence : n.evidence ? [n.evidence] : [];
    for (const ev of evs) {
      const fp = ev?.filePath;
      if (!fp) continue;
      for (const unit of unitInfoById.values()) {
        if (
          unit.analyzedFiles.has(fp) ||
          (unit.unitPath && (fp === unit.unitPath || fp.startsWith(`${unit.unitPath}/`)))
        ) {
          labels.add(unit.label);
        }
      }
    }
    return [...labels];
  };

  const repoDialects = new Set<DatabaseReceptorDialect>();
  const dialectsByPkg = new Map<string, Set<DatabaseReceptorDialect>>();

  const recordDialect = (node: StructuralNode, dialect: DatabaseReceptorDialect) => {
    repoDialects.add(dialect);
    for (const pkgLabel of findUnitLabelForNode(node)) {
      let set = dialectsByPkg.get(pkgLabel);
      if (!set) {
        set = new Set<DatabaseReceptorDialect>();
        dialectsByPkg.set(pkgLabel, set);
      }
      set.add(dialect);
    }
  };

  for (const node of graph.nodes) {
    if ((node.scope ?? 'USER') !== 'USER') continue;

    if (node.type === 'OPEN_CONNECTOR' && node.entityType === 'EXTERNAL_PACKAGE') {
      const spec = node.name.replace(/^Package:\s*/i, '').trim();
      const dialect = classifyPackageSpecifierDialect(spec);
      if (dialect) recordDialect(node, dialect);
      continue;
    }

    const schemaOrAdapterDialect = classifySchemaOrAdapterNodeDialect(node);
    if (schemaOrAdapterDialect) {
      recordDialect(node, schemaOrAdapterDialect);
    }
  }

  const defaultDialect = resolveDialectSet(repoDialects);
  const dialectByPackage: Record<string, DatabaseReceptorDialect> = {};
  for (const unit of unitInfoById.values()) {
    const pkgSet = dialectsByPkg.get(unit.label);
    const pkgDialect = pkgSet && pkgSet.size > 0 ? resolveDialectSet(pkgSet) : defaultDialect;
    dialectByPackage[unit.label] = pkgDialect;
  }
  for (const [pkgLabel, pkgSet] of dialectsByPkg.entries()) {
    if (!(pkgLabel in dialectByPackage)) {
      dialectByPackage[pkgLabel] = resolveDialectSet(pkgSet);
    }
  }

  return { defaultDialect, dialectByPackage };
}

function dialectToReceptorSpec(dialect: DatabaseReceptorDialect): ExternalReceptorSpec {
  switch (dialect) {
    case 'Database: PostgreSQL':
      return {
        pkg: 'Database: PostgreSQL',
        nodeLabel: 'PostgreSQL Database',
        receptorId: 'ext-receptor-postgresql',
      };
    case 'Database: MySQL':
      return {
        pkg: 'Database: MySQL',
        nodeLabel: 'MySQL Database',
        receptorId: 'ext-receptor-mysql',
      };
    case 'Database: SQLite':
      return {
        pkg: 'Database: SQLite',
        nodeLabel: 'SQLite Database',
        receptorId: 'ext-receptor-sqlite',
      };
    case 'Database: MongoDB':
      return {
        pkg: 'Database: MongoDB',
        nodeLabel: 'MongoDB',
        receptorId: 'ext-receptor-mongodb',
      };
    case 'Database: SQL':
    default:
      return {
        pkg: 'Database: SQL',
        nodeLabel: 'SQL Database',
        receptorId: 'ext-receptor-sql',
      };
  }
}

export function classifyExternalReceptorSpec(
  node: {
    name?: string;
    label?: string;
    rawLabel?: string;
    entityType: string;
    patternId?: string;
    metadata?: Record<string, any> | string;
    evidence?:
      | { filePath: string; lineNumber?: number; snippet?: string; evidenceRole?: string }
      | Array<{ filePath: string; lineNumber?: number; snippet?: string; evidenceRole?: string }>;
  },
  fallbackDialect?: string
): ExternalReceptorSpec | null {
  const displayLabel = node.label ?? node.name ?? '';
  if (displayLabel.includes('(To: ')) return null;

  const lbl = [node.name, node.label, node.rawLabel]
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .join(' ')
    .toLowerCase();

  let metaDialect = '';
  if (node.metadata) {
    try {
      const meta =
        typeof node.metadata === 'string' ? JSON.parse(node.metadata) : node.metadata;
      if (typeof meta?.dialect === 'string') {
        metaDialect = meta.dialect.toLowerCase();
      }
    } catch {
      // ignore malformed metadata JSON
    }
  }

  if (
    node.entityType === 'DB_QUERY' ||
    node.entityType === 'DB_OPERATION' ||
    node.entityType === 'DB_TRANSACTION'
  ) {
    const evArr = Array.isArray(node.evidence) ? node.evidence : node.evidence ? [node.evidence] : [];
    const evText = evArr
      .map((e) => `${e?.filePath ?? ''} ${e?.snippet ?? ''}`)
      .join(' ')
      .toLowerCase();
    if (
      metaDialect === 'redis' ||
      lbl.includes('redis') ||
      lbl.includes('ioredis') ||
      lbl.includes('upstash') ||
      /\b(?:redis|ioredis|upstash)\b/.test(evText)
    ) {
      return {
        pkg: 'Cache: Redis',
        nodeLabel: 'Redis Cache',
        receptorId: 'ext-receptor-redis',
      };
    }
    if (
      lbl.includes('bull') ||
      lbl.includes('kafka') ||
      lbl.includes('amqp') ||
      lbl.includes('nats')
    ) {
      return {
        pkg: 'Queue: Message Broker',
        nodeLabel: 'Message Broker',
        receptorId: 'ext-receptor-broker',
      };
    }
    if (
      lbl.includes('mongoose') ||
      lbl.includes('mongo') ||
      metaDialect === 'mongodb' ||
      metaDialect === 'mongo'
    ) {
      return dialectToReceptorSpec('Database: MongoDB');
    }
    if (
      lbl.includes('postgres') ||
      lbl.includes('pg.') ||
      lbl.includes('pgtable') ||
      lbl.includes('pgenum') ||
      lbl.includes('supabase') ||
      lbl.includes('neon') ||
      lbl.includes('pglite') ||
      metaDialect === 'postgresql' ||
      metaDialect === 'postgres'
    ) {
      return dialectToReceptorSpec('Database: PostgreSQL');
    }
    if (
      lbl.includes('mysql') ||
      lbl.includes('planetscale') ||
      metaDialect === 'mysql'
    ) {
      return dialectToReceptorSpec('Database: MySQL');
    }
    if (
      lbl.includes('sqlite') ||
      lbl.includes('libsql') ||
      lbl.includes('pragma') ||
      metaDialect === 'sqlite'
    ) {
      return dialectToReceptorSpec('Database: SQLite');
    }

    const isExplicitSqlOrm =
      lbl.includes('drizzle') ||
      lbl.includes('prisma') ||
      lbl.includes('sequelize') ||
      lbl.includes('typeorm') ||
      lbl.includes('knex') ||
      node.patternId === 'open-connector.drizzle-query-chain';

    if (
      fallbackDialect === 'Database: PostgreSQL' ||
      fallbackDialect === 'Database: MySQL' ||
      fallbackDialect === 'Database: SQLite'
    ) {
      return dialectToReceptorSpec(fallbackDialect);
    }
    if (fallbackDialect === 'Database: MongoDB' && !isExplicitSqlOrm) {
      return dialectToReceptorSpec('Database: MongoDB');
    }

    return dialectToReceptorSpec('Database: SQL');
  }

  if (node.entityType === 'HTTP_FETCH') {
    return {
      pkg: 'External: HTTP API',
      nodeLabel: 'External HTTP API',
      receptorId: 'ext-receptor-http',
    };
  }
  if (node.entityType === 'SOCKET_EGRESS') {
    return {
      pkg: 'External: WebSocket',
      nodeLabel: 'WebSocket Server',
      receptorId: 'ext-receptor-socket',
    };
  }
  return null;
}

export function classifyConnectorReceptorBox(
  node: {
    name?: string;
    label?: string;
    rawLabel?: string;
    entityType: string;
    patternId?: string;
    metadata?: Record<string, any> | string;
    evidence?:
      | { filePath: string; lineNumber?: number; snippet?: string; evidenceRole?: string }
      | Array<{ filePath: string; lineNumber?: number; snippet?: string; evidenceRole?: string }>;
  },
  graphOrFallbackDialect?: Pick<RepresentationGraph, 'nodes'> | string
): string | null {
  let fallbackDialect: string | undefined;
  if (typeof graphOrFallbackDialect === 'string') {
    fallbackDialect = graphOrFallbackDialect;
  } else if (graphOrFallbackDialect && Array.isArray(graphOrFallbackDialect.nodes)) {
    const { defaultDialect } = inferDatabaseDialectFromGraph(graphOrFallbackDialect);
    fallbackDialect = defaultDialect;
  }
  return classifyExternalReceptorSpec(node, fallbackDialect)?.pkg ?? null;
}
