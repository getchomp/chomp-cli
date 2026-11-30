/**
 * Pure, dependency-free SHA-256 entity ID helpers (`[PAT-EXT-06]`, `[PAT-EXT-19]`).
 *
 * Kept separate from `id.ts` (which imports the `typescript` compiler API for AST
 * namespace traversal) so edge runtimes such as Cloudflare Workers (`workerd`) can
 * hash synthesized boundary/connector IDs without bundling `typescript`.
 */

import { createHash } from 'node:crypto';

/**
 * Produces a deterministic, stable 12-char hex ID for a structural entity:
 * `SHA-256("${entityType}:${logicalBoundaryScope}:${canonicalName}").slice(0, 12)`
 */
export function stableEntityId(
  logicalBoundaryScope: string,
  entityType: string,
  canonicalName: string
): string {
  return createHash('sha256')
    .update(`${entityType}:${logicalBoundaryScope}:${canonicalName}`)
    .digest('hex')
    .slice(0, 12);
}

/**
 * Produces a deterministic 12-char hex ID for a CommonJS or file-scoped export contract,
 * scoping by `(logicalBoundaryScope, normalizedRelativePath, canonicalName)`.
 */
export function cjsContractEntityId(
  logicalBoundaryScope: string,
  relativeFilePath: string,
  canonicalName: string
): string {
  const normRel = relativeFilePath.replace(/\\/g, '/');
  return stableEntityId(`${logicalBoundaryScope}::${normRel}`, 'CONTRACT', canonicalName);
}
