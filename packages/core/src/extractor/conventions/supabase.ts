/**
 * @file supabase.ts
 * Supabase & Deno Edge Functions routing and invocation conventions, as DATA (`[PAT-EXT-28]`, `[PAT-EXT-77]`).
 *
 * Covers:
 * - Deno / Supabase Edge Function entrypoints (`supabase/functions/<name>/index.{ts,tsx,js,mjs}`)
 *   calling top-level `serve(handler)` or `Deno.serve([opts,] handler)` -> `HTTP_ENDPOINT` (`INGRESS`)
 * - Frontend / client invocations via `*.functions.invoke('<name>', ...)` -> `HTTP_FETCH` Open Connector,
 *   deterministically stitched to internal `Edge Function: <name>` contracts when present in the repo.
 */

import type { ConventionSet } from './types.js';

/**
 * Derives the canonical Supabase Edge Function slug from a repository-relative file path
 * under `supabase/functions/<name>/index.<ext>` (or `<name>/index.<ext>` when `supabase/functions`
 * itself is the analyzed root).
 *
 * @param relativeFilePath - Repository-relative path of the Edge Function entrypoint file.
 * @returns Extracted Edge Function slug (e.g. `'approve-event'`).
 *
 * @example
 * supabaseEdgeFunctionName('supabase/functions/approve-event/index.ts') // 'approve-event'
 * supabaseEdgeFunctionName('approve-event/index.ts')                    // 'approve-event'
 */
export function supabaseEdgeFunctionName(relativeFilePath: string): string {
  const normalized = relativeFilePath.replace(/\\/g, '/');
  const match = /(?:^|\/)(?:supabase\/)?functions\/([^/]+)\/index\.[A-Za-z0-9.]+$/i.exec(normalized);
  if (match && match[1]) return match[1];
  const directMatch = /^([^/]+)\/index\.[A-Za-z0-9.]+$/i.exec(normalized);
  if (directMatch && directMatch[1]) return directMatch[1];
  return 'unknown';
}

export const SUPABASE_CONVENTIONS: ConventionSet = {
  framework: 'supabase',

  fileRoles: [{ role: 'EDGE_FUNCTION_ENTRY', fileName: 'index', under: 'functions' }],
  baseExtensions: ['ts', 'tsx', 'js', 'mjs'],

  rules: [
    {
      id: 'supabase.edge-function-serve',
      roles: ['EDGE_FUNCTION_ENTRY'],
      match: [
        { kind: 'callToIdentifier', names: ['serve'] },
        { kind: 'callToMember', receivers: ['Deno'], methods: ['serve'], minArgs: 1 },
      ],
      emit: {
        type: 'CONTRACT',
        entityType: 'HTTP_ENDPOINT',
        patternId: 'contract.supabase-deno-edge-function-serve',
        name: 'Edge Function: {edgeFunctionName}',
        metadata: {
          routePath: '/functions/v1/{edgeFunctionName}',
          httpMethod: 'POST',
          flowRole: 'INGRESS',
          runtime: 'deno',
        },
      },
      meta: {
        framework: 'supabase',
        fixture: 'expo-supabase',
        specRef: 'PAT-EXT-77',
        description:
          'A top-level `serve(handler)` or `Deno.serve([opts,] handler)` call in `supabase/functions/<name>/index.<ext>` registers a Deno Edge Function HTTP endpoint.',
      },
    },
    {
      id: 'supabase.functions-invoke',
      roles: null,
      match: {
        kind: 'callToMember',
        receiverEndsWith: ['functions'],
        methods: ['invoke'],
        minArgs: 1,
        arg0: 'optionalStringLiteral',
      },
      emit: {
        type: 'OPEN_CONNECTOR',
        entityType: 'HTTP_FETCH',
        patternId: 'open-connector.http-call',
        name: 'Supabase Function: {arg0}',
        metadata: {
          httpMethod: 'POST',
          urlPath: '/functions/v1/{arg0}',
        },
      },
      meta: {
        framework: 'supabase',
        fixture: 'expo-supabase',
        specRef: 'PAT-EXT-77',
        description:
          "A `supabase.functions.invoke('<name>', ...)` call opens an HTTP_FETCH connector to `/functions/v1/<name>` (and stitches to internal `Edge Function: <name>` contracts via `REQUESTS`).",
      },
    },
  ],

  derivers: {
    edgeFunctionName: supabaseEdgeFunctionName,
  },

  escapeHatches: [],
};
