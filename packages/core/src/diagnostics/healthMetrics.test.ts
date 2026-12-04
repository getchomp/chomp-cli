import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { analyzeTarget } from '../extractor/index.js';
import {
  classifyCallEdgeResolution,
  computeStructuralHealthMetrics,
} from './healthMetrics.js';

const fixturesDir = path.join(process.cwd(), '..', '..', 'fixtures', 'test-repos');

test('classifyCallEdgeResolution and computeStructuralHealthMetrics separate RESOLVED, KNOWABLE_GAP, DYNAMIC_BOUNDARY, and PLATFORM_PRIMITIVE on resolution-classes fixture', () => {
  const fixturePath = path.join(fixturesDir, 'resolution-classes');
  const graph = analyzeTarget(fixturePath);

  const byName = new Map(
    graph.edges.map((e) => [e.name, classifyCallEdgeResolution(e)])
  );

  assert.equal(byName.get('Call: validateInput()'), 'RESOLVED');
  assert.equal(byName.get('Call: createDynamicClient()'), 'KNOWABLE_GAP');
  assert.equal(byName.get('Call: client.sendPayload()'), 'KNOWABLE_GAP');
  assert.equal(byName.get('Call: callbackHandler.onComplete()'), 'DYNAMIC_BOUNDARY');
  assert.equal(byName.get('Call: payload.trim()'), 'PLATFORM_PRIMITIVE');
  assert.equal(byName.get('Call: JSON.stringify()'), 'PLATFORM_PRIMITIVE');

  const metrics = computeStructuralHealthMetrics(graph);
  assert.equal(metrics.status, 'PASS');
  assert.equal(metrics.connectivityRate, 100);
  assert.equal(metrics.rawConnectivityRate, 16.7);
  assert.equal(metrics.knowableConnectivityRate, 33.3);
  assert.equal(metrics.entityTypeCoverage, 100);
  assert.equal(metrics.parentCoverage, 100);
  assert.equal(metrics.scopePurity, 100);
  assert.deepEqual(metrics.callResolutionCounts, {
    totalCallFamilyEdges: 6,
    provableCallCount: 1,
    resolvedCount: 1,
    knowableGapCount: 2,
    dynamicBoundaryCount: 1,
    platformPrimitiveCount: 2,
    unprovableFallbackCount: 5,
  });
});

test('planned-architecture fixture eagerly emits 0-file workspace packages, @chomp-planned metadata, workspaceDependencies, and PLANNED health status', () => {
  const fixturePath = path.join(fixturesDir, 'planned-architecture');
  const graph = analyzeTarget(fixturePath);

  const duByName = new Map(
    graph.nodes
      .filter((n) => n.entityType === 'DEPLOYMENT_UNIT')
      .map((n) => [n.name, n])
  );

  const emptyDu = duByName.get('Deployment Unit: @planned/empty-pkg');
  assert.ok(emptyDu, 'Expected 0-file @planned/empty-pkg DEPLOYMENT_UNIT to be emitted');
  assert.equal(emptyDu.metadata?.planned, true);
  assert.equal(emptyDu.metadata?.planSummary, 'Future telemetry persistence adapter');

  const engineDu = duByName.get('Deployment Unit: @planned/engine');
  assert.ok(engineDu, 'Expected @planned/engine DEPLOYMENT_UNIT');
  assert.deepEqual(engineDu.metadata?.workspaceDependencies, ['@planned/empty-pkg']);

  const webDu = duByName.get('Deployment Unit: @planned/web');
  assert.ok(webDu, 'Expected @planned/web DEPLOYMENT_UNIT');
  assert.deepEqual(webDu.metadata?.workspaceDependencies, [
    '@planned/empty-pkg',
    '@planned/engine',
  ]);

  const computeFn = graph.nodes.find(
    (n) => n.name === 'Exported Function: computeExecutionPlan'
  );
  assert.ok(computeFn);
  assert.equal(computeFn.metadata?.planned, true);
  assert.equal(
    computeFn.metadata?.planSummary,
    'Computes deterministic execution plan for a user goal'
  );
  assert.deepEqual(computeFn.metadata?.inputTypes, ['PlanRequest']);
  assert.equal(computeFn.metadata?.outputType, 'PlanOutcome');

  const validateFn = graph.nodes.find(
    (n) => n.name === 'Exported Function: validatePlanConstraints'
  );
  assert.ok(validateFn);
  assert.equal(validateFn.metadata?.planned, true);

  const sysMetrics = computeStructuralHealthMetrics(graph);
  assert.equal(sysMetrics.status, 'PLANNED');
  assert.equal(sysMetrics.isPlanned, true);
  assert.equal(sysMetrics.plannedContractCount, 3);
  assert.equal(sysMetrics.connectivityRate, 100);

  // Explicitly planned empty scaffold package slice reports PLANNED without low-connectivity failure
  const emptyMetrics = computeStructuralHealthMetrics({
    nodes: [emptyDu],
    edges: [],
  });
  assert.equal(emptyMetrics.status, 'PLANNED');
  assert.equal(emptyMetrics.isPlanned, true);
  assert.equal(emptyMetrics.isScaffoldedOrPlannedPackage, true);
  assert.equal(emptyMetrics.connectivityRate, 100);

  // Unmarked types-only package slice (@rv/core shape) reports PASS (not PLANNED) with typeCount
  const typesOnlyMetrics = computeStructuralHealthMetrics({
    nodes: [
      {
        id: 'du-types-only',
        name: 'Deployment Unit: @rv/core',
        type: 'BOUNDARY',
        entityType: 'DEPLOYMENT_UNIT',
        patternId: 'boundary.deployment-unit',
        scope: 'USER',
        evidence: { filePath: 'packages/core' },
      },
      {
        id: 'type-specimen',
        name: 'Interface: Specimen',
        type: 'CONTRACT',
        entityType: 'EXPORTED_TYPE',
        patternId: 'contract.interface-declaration',
        parentBoundaryId: 'du-types-only',
        scope: 'USER',
        evidence: { filePath: 'packages/core/src/index.ts', lineNumber: 1 },
      },
      {
        id: 'type-trait',
        name: 'Type: TraitKey',
        type: 'CONTRACT',
        entityType: 'EXPORTED_TYPE',
        patternId: 'contract.type-alias-declaration',
        parentBoundaryId: 'du-types-only',
        scope: 'USER',
        evidence: { filePath: 'packages/core/src/index.ts', lineNumber: 5 },
      },
    ],
    edges: [],
  });
  assert.equal(typesOnlyMetrics.status, 'PASS');
  assert.equal(typesOnlyMetrics.isPlanned, false);
  assert.equal(typesOnlyMetrics.isScaffoldedOrPlannedPackage, true);
  assert.equal(typesOnlyMetrics.typeCount, 2);
});
