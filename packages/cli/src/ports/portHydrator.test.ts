import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeTarget, mergeContractPortValves } from '@getchomp/core';
import { createSQLiteStorage } from '@getchomp/db';
import {
  CHOMP_PORTS_LAYER,
  CHOMP_PORTS_SOURCE,
  hasUninstalledExternalDependencies,
  hydrateRepositoryPortValves,
} from './portHydrator.js';

const PORT_VALVES_FIXTURE = resolve(
  fileURLToPath(
    new URL('../../../../fixtures/test-repos/port-valves', import.meta.url)
  )
);

test('hydrateRepositoryPortValves resolves cross-file fields, inferred returns, diagnostics, and caches unchanged contracts', async () => {
  const storage = createSQLiteStorage(':memory:');
  try {
    const repoId = 'port_valves';
    const rawGraph = analyzeTarget(PORT_VALVES_FIXTURE, '1.1.0');
    await storage.saveRepresentationGraph(
      { id: repoId, name: 'port-valves', path: PORT_VALVES_FIXTURE },
      rawGraph
    );
    const savedGraph = (await storage.getRepresentationGraph(repoId)) ?? rawGraph;

    const summarizeNode = savedGraph.nodes.find(
      (n) => n.name === 'Exported Function: summarizeAudit'
    );
    const createOrderNode = savedGraph.nodes.find(
      (n) => n.name === 'Exported Function: createOrder'
    );
    const brokenNode = savedGraph.nodes.find(
      (n) => n.name === 'Exported Function: submitBrokenOrder'
    );
    assert.ok(summarizeNode, 'Expected summarizeAudit contract');
    assert.ok(createOrderNode, 'Expected createOrder contract');
    assert.ok(brokenNode, 'Expected submitBrokenOrder contract');

    // Speed 1 syntactic baseline: cross-file RemoteAuditRecord has no fields yet and no return annotation
    assert.equal(summarizeNode.metadata?.portValves?.tier, 'syntactic');
    assert.equal(summarizeNode.metadata?.portValves?.inputs?.[0]?.fields, undefined);
    assert.equal(summarizeNode.metadata?.portValves?.output, undefined);

    // First Speed 2 run hydrates all callable contracts
    const firstRun = await hydrateRepositoryPortValves({
      repoPath: PORT_VALVES_FIXTURE,
      repoId,
      storage,
      graph: savedGraph,
      cacheDir: false,
    });
    assert.ok(firstRun.hydratedCount >= 4, `Expected >=4 hydrated contracts, got ${firstRun.hydratedCount}`);
    assert.equal(firstRun.cachedCount, 0);
    assert.ok(firstRun.diagnosticCount >= 1, 'Expected at least 1 port mismatch diagnostic');

    const overlays = await storage.getEntityOverlays(repoId, {
      layer: CHOMP_PORTS_LAYER,
      source: CHOMP_PORTS_SOURCE,
    });

    // Verify summarizeAudit cross-file RemoteAuditRecord fields + inferred return schema + input hash tracking
    const summarizeOv = overlays.find((o) => o.entityId === summarizeNode.id);
    assert.ok(summarizeOv, 'Expected L1_PORTS overlay for summarizeAudit');
    assert.equal(summarizeOv.stale, false);
    assert.ok(
      summarizeOv.inputs?.some((inp) => inp.path === 'types.ts' && inp.hash.length > 0),
      'Expected cross-file hash dependency on types.ts'
    );

    const mergedSummarize = mergeContractPortValves(
      summarizeNode.metadata,
      [summarizeOv]
    );
    assert.ok(mergedSummarize);
    assert.equal(mergedSummarize.tier, 'typechecked');
    assert.equal(mergedSummarize.origin, 'ts-typecheck');
    assert.deepEqual(mergedSummarize.inputs?.[0]?.declaration, {
      filePath: 'types.ts',
      lineNumber: 1,
    });
    assert.deepEqual(
      mergedSummarize.inputs?.[0]?.fields?.map((f) => ({
        name: f.name,
        type: f.type,
        optional: Boolean(f.optional),
      })),
      [
        { name: 'auditId', type: 'string', optional: false },
        { name: 'flagged', type: 'boolean', optional: true },
      ]
    );
    assert.ok(mergedSummarize.output, 'Expected inferred output valve on summarizeAudit');
    assert.deepEqual(
      mergedSummarize.output.fields?.map((f) => ({ name: f.name, type: f.type })),
      [
        { name: 'summaryId', type: 'string' },
        { name: 'isClean', type: 'boolean' },
      ]
    );

    // Verify boundary call mismatch diagnostic on submitBrokenOrder -> createOrder
    const brokenOv = overlays.find((o) => o.entityId === brokenNode.id);
    assert.ok(brokenOv, 'Expected L1_PORTS overlay for submitBrokenOrder');
    const mergedBroken = mergeContractPortValves(brokenNode.metadata, [brokenOv]);
    assert.ok(mergedBroken?.diagnostics && mergedBroken.diagnostics.length >= 1);
    const callMismatch = mergedBroken.diagnostics[0];
    assert.equal(callMismatch.kind, 'TS_CALL_MISMATCH');
    assert.match(callMismatch.message, /totalCents/);
    assert.equal(callMismatch.filePath, 'orders.ts');
    assert.equal(callMismatch.peerEntityId, createOrderNode.id);

    // Stale overlay guard: if overlay is marked stale, mergeContractPortValves drops ghost diagnostics
    const staleMerged = mergeContractPortValves(brokenNode.metadata, [
      { ...brokenOv, stale: true },
    ]);
    assert.equal(staleMerged?.tier, 'syntactic');
    assert.equal(staleMerged?.diagnostics, undefined);

    // Second Speed 2 run short-circuits via stale === false cache without re-hydrating
    const secondRun = await hydrateRepositoryPortValves({
      repoPath: PORT_VALVES_FIXTURE,
      repoId,
      storage,
      graph: savedGraph,
      cacheDir: false,
    });
    assert.equal(secondRun.hydratedCount, 0);
    assert.equal(secondRun.cachedCount, firstRun.hydratedCount);
    assert.equal(secondRun.diagnosticCount, firstRun.diagnosticCount);

    // Pruning: if a contract is removed from graph, its L1_PORTS overlay is pruned
    const prunedGraph = {
      ...savedGraph,
      nodes: savedGraph.nodes.filter((n) => n.id !== brokenNode.id),
    };
    const thirdRun = await hydrateRepositoryPortValves({
      repoPath: PORT_VALVES_FIXTURE,
      repoId,
      storage,
      graph: prunedGraph,
      cacheDir: false,
    });
    assert.equal(thirdRun.prunedCount, 1);
  } finally {
    await storage.close();
  }
});

test('hydrateRepositoryPortValves suppresses stdlib TS2769 Object.keys calls while preserving real CONTRACT call mismatches', async () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'chomp-ports-stdlib-'));
  const storage = createSQLiteStorage(':memory:');

  try {
    writeFileSync(
      join(tempRepo, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    mkdirSync(join(tempRepo, 'src'), { recursive: true });
    writeFileSync(
      join(tempRepo, 'src', 'app.config.ts'),
      [
        'export interface HelmetConfig {',
        '  helmet?: boolean | Record<string, unknown>;',
        '}',
        '',
        'export function registerSecurityRule(ruleName: string, enabled: boolean): boolean {',
        '  return ruleName.length > 0 && enabled;',
        '}',
        '',
        'export class ExpressConfiguration {',
        '  private options: HelmetConfig = {};',
        '',
        '  plug(): number {',
        '    registerSecurityRule("csp", true);',
        '    // Stdlib TS2769 when helmet can be undefined/boolean right next to a valid CONTRACT call:',
        '    const keys = Object.keys(this.options.helmet);',
        '    return keys.length;',
        '  }',
        '',
        '  plugBrokenContractCall(): boolean {',
        '    // Genuine repository CONTRACT call mismatch (boolean required for arg 2):',
        '    return registerSecurityRule("hsts", "not-a-boolean" as unknown as never ? true : ("bad" as any));',
        '  }',
        '}',
        '',
        'export function invokeBrokenSecurityRule(): boolean {',
        '  // Genuine TS2345 on extracted repository CONTRACT registerSecurityRule:',
        '  return registerSecurityRule(12345, true);',
        '}',
      ].join('\n'),
      'utf8',
    );

    const repoId = 'typeplate_stdlib_filter';
    const rawGraph = analyzeTarget(tempRepo, '1.1.0');
    await storage.saveRepresentationGraph(
      { id: repoId, name: 'typeplate-stdlib', path: tempRepo },
      rawGraph,
    );
    const savedGraph = (await storage.getRepresentationGraph(repoId)) ?? rawGraph;

    await hydrateRepositoryPortValves({
      repoPath: tempRepo,
      repoId,
      storage,
      graph: savedGraph,
      cacheDir: false,
    });

    const overlays = await storage.getEntityOverlays(repoId, {
      layer: CHOMP_PORTS_LAYER,
      source: CHOMP_PORTS_SOURCE,
    });

    const plugMethod = savedGraph.nodes.find((n) => n.name.includes('plug') && !n.name.includes('Broken'));
    const brokenCaller = savedGraph.nodes.find((n) => n.name.includes('invokeBrokenSecurityRule'));
    const targetRule = savedGraph.nodes.find((n) => n.name.includes('registerSecurityRule'));
    assert.ok(plugMethod, 'Expected ExpressConfiguration.plug method');
    assert.ok(brokenCaller, 'Expected invokeBrokenSecurityRule contract');
    assert.ok(targetRule, 'Expected registerSecurityRule target contract');

    const plugOv = overlays.find((o) => o.entityId === plugMethod.id);
    assert.ok(plugOv, 'Expected L1_PORTS overlay on ExpressConfiguration.plug');
    const mergedPlug = mergeContractPortValves(plugMethod.metadata, [plugOv]);
    assert.equal(
      mergedPlug?.diagnostics,
      undefined,
      `Stdlib Object.keys(this.options.helmet) TS2769 must not surface as a port mismatch, got: ${JSON.stringify(mergedPlug?.diagnostics)}`,
    );

    const brokenOv = overlays.find((o) => o.entityId === brokenCaller.id);
    assert.ok(brokenOv, 'Expected L1_PORTS overlay on invokeBrokenSecurityRule');
    const mergedBroken = mergeContractPortValves(brokenCaller.metadata, [brokenOv]);
    assert.equal(mergedBroken?.diagnostics?.length, 1);
    assert.equal(mergedBroken?.diagnostics?.[0]?.kind, 'TS_CALL_MISMATCH');
    assert.equal(mergedBroken?.diagnostics?.[0]?.peerEntityId, targetRule.id);
  } finally {
    await storage.close();
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test('hydrateRepositoryPortValves suppresses cascade mismatch diagnostics when package.json deps lack node_modules while still hydrating schemas', async () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'chomp-ports-no-nodemodules-'));
  const storage = createSQLiteStorage(':memory:');

  try {
    writeFileSync(
      join(tempRepo, 'package.json'),
      JSON.stringify(
        {
          name: 'cloned-uninstalled-app',
          version: '1.0.0',
          dependencies: {
            'nonexistent-external-framework-pkg': '^3.2.0',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(tempRepo, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    mkdirSync(join(tempRepo, 'src'), { recursive: true });
    writeFileSync(
      join(tempRepo, 'src', 'types.ts'),
      [
        'export interface AccountPayload {',
        '  accountId: string;',
        '  active: boolean;',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tempRepo, 'src', 'service.ts'),
      [
        "import { createExternalClient } from 'nonexistent-external-framework-pkg';",
        "import type { AccountPayload } from './types.js';",
        '',
        'export function syncAccount(payload: AccountPayload) {',
        '  const client = createExternalClient();',
        '  return { syncedId: payload.accountId, ok: payload.active, raw: Boolean(client) };',
        '}',
        '',
        'export function brokenCascadeCaller(): { syncedId: string; ok: boolean; raw: boolean } {',
        '  // Uninstalled node_modules cascade mismatch should be suppressed:',
        '  return syncAccount({ accountId: "acc_1" } as any ? ({ accountId: "acc_1" } as never) : syncAccount({ accountId: 999 } as unknown as any));',
        '}',
        '',
        'export function directMismatchUnderMissingDeps() {',
        '  return syncAccount({ accountId: "acc_1" });',
        '}',
      ].join('\n'),
      'utf8',
    );

    assert.equal(hasUninstalledExternalDependencies(tempRepo), true);
    assert.equal(hasUninstalledExternalDependencies(PORT_VALVES_FIXTURE), false);

    const repoId = 'uninstalled_repo';
    const rawGraph = analyzeTarget(tempRepo, '1.1.0');
    await storage.saveRepresentationGraph(
      { id: repoId, name: 'uninstalled-repo', path: tempRepo },
      rawGraph,
    );
    const savedGraph = (await storage.getRepresentationGraph(repoId)) ?? rawGraph;

    const result = await hydrateRepositoryPortValves({
      repoPath: tempRepo,
      repoId,
      storage,
      graph: savedGraph,
      cacheDir: false,
    });

    assert.equal(
      result.diagnosticCount,
      0,
      'Mismatch diagnostics must be suppressed when external node_modules is uninstalled',
    );
    assert.ok(result.hydratedCount >= 2);

    const overlays = await storage.getEntityOverlays(repoId, {
      layer: CHOMP_PORTS_LAYER,
      source: CHOMP_PORTS_SOURCE,
    });
    const syncNode = savedGraph.nodes.find((n) => n.name === 'Exported Function: syncAccount');
    assert.ok(syncNode);
    const syncOv = overlays.find((o) => o.entityId === syncNode.id);
    assert.ok(syncOv);
    const mergedSync = mergeContractPortValves(syncNode.metadata, [syncOv]);
    assert.equal(mergedSync?.tier, 'typechecked');
    assert.deepEqual(
      mergedSync?.inputs?.[0]?.fields?.map((f) => ({ name: f.name, type: f.type })),
      [
        { name: 'accountId', type: 'string' },
        { name: 'active', type: 'boolean' },
      ],
    );
    assert.ok(
      mergedSync?.output?.fields?.some((f) => f.name === 'syncedId' && f.type === 'string'),
      'Cross-file input and inferred return schemas must still hydrate cleanly without node_modules',
    );

    // Once node_modules exists on disk, hasUninstalledExternalDependencies returns false
    mkdirSync(join(tempRepo, 'node_modules'), { recursive: true });
    assert.equal(hasUninstalledExternalDependencies(tempRepo), false);
  } finally {
    await storage.close();
    rmSync(tempRepo, { recursive: true, force: true });
  }
});
