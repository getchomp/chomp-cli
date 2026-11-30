import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  auditLayoutGeometry,
  computeGraphHealthMetrics,
  DEFAULT_BUILT_IN_RULES,
  deploymentUnitLabel,
  estimateNodeVisualHeight,
  matchesCustomRule,
  validateLayoutPayload,
} from "./index.js";

describe("@chomp/core layout contracts", () => {
  it("strips Deployment Unit prefixes and estimates multi-row station visual heights", () => {
    assert.equal(deploymentUnitLabel("Deployment Unit: @chomp/cli"), "cli");
    assert.equal(deploymentUnitLabel("Deployment Unit: payments-api"), "payments-api");

    const baseHeight = estimateNodeVisualHeight({
      height: 32,
      label: "shortFn",
      entityType: "EXPORTED_FUNCTION",
    });
    const expandedHeight = estimateNodeVisualHeight({
      height: 32,
      label: "Express Route: POST /api/v1/organizations/memberships/invite",
      entityType: "HTTP_ENDPOINT",
      badges: ["Middleware: requireAuth", "Middleware: rateLimiter", "Middleware: csrfCheck"],
      foldedFunctions: [{ originalId: "a" }],
    });
    assert.equal(baseHeight, 32);
    assert.ok(expandedHeight > 60, `Expected expanded height > 60, got ${expandedHeight}`);
  });

  it("evaluates matchesCustomRule against package, pattern, filePath, and overlay fields", () => {
    assert.equal(DEFAULT_BUILT_IN_RULES.foldMiddleware, true);
    const matched = matchesCustomRule(
      {
        id: "abc123",
        label: "requireSession",
        entityType: "EXPORTED_FUNCTION",
        patternId: "contract.exported-function",
        evidence: [{ filePath: "packages/cli/src/server/loopbackSecurity.ts" }],
        overlays: [{ layer: "L1_SEMANTIC", source: "audit", payload: { score: 9 } }],
      },
      "@chomp/cli",
      {
        id: "r1",
        name: "Session rule",
        enabled: true,
        action: "middleware_badge",
        match: {
          packageLabel: "cli",
          filePathPattern: "loopbackSecurity",
          overlayLayer: "L1_SEMANTIC",
          overlayField: "score",
          overlayValue: ">= 5",
        },
      },
    );
    assert.equal(matched, true);
  });

  it("validates 2D layout geometry and computes system/package health summaries", () => {
    const validLayout = {
      nodes: [
        {
          id: "core::fn1::row0",
          label: "analyzeTarget",
          entityType: "EXPORTED_FUNCTION",
          isPackage: false,
          packageLabel: "core",
          role: "INGRESS_RETURN" as const,
          badges: [],
          x: 40,
          y: 40,
          width: 240,
          height: 36,
        },
      ],
      edges: [],
      islandNodes: [],
      badgeNodes: [],
      storyRows: [{ y: 40, entryLabel: "analyzeTarget", packageLabel: "core" }],
      packageBounds: {
        core: {
          displayName: "@chomp/core",
          minX: 0,
          minY: 0,
          maxX: 320,
          maxY: 120,
          width: 320,
          height: 120,
          macroCol: 0,
          macroRow: 0,
        },
      },
    };
    const geom = auditLayoutGeometry(validLayout);
    assert.equal(geom.passed, true);
    assert.deepEqual(validateLayoutPayload(validLayout), []);

    const { systemHealth, packageHealthByPkg } = computeGraphHealthMetrics(
      {
        extractorVersion: "1.1.0",
        analyzedAt: "2026-01-01T00:00:00.000Z",
        nodes: [
          {
            id: "du1",
            name: "Deployment Unit: @chomp/core",
            type: "BOUNDARY",
            entityType: "DEPLOYMENT_UNIT",
            patternId: "boundary.deployment-unit",
            evidence: { filePath: "packages/core/package.json", lineNumber: 1 },
          },
          {
            id: "fn1",
            name: "Exported Function: analyzeTarget",
            type: "CONTRACT",
            entityType: "EXPORTED_FUNCTION",
            patternId: "contract.exported-function",
            parentBoundaryId: "du1",
            evidence: { filePath: "packages/core/src/extractor/index.ts", lineNumber: 1 },
          },
        ],
        edges: [],
      },
      "chomp",
      [],
      validLayout,
    );
    assert.equal(systemHealth.totalContracts, 1);
    assert.equal(packageHealthByPkg.core?.contractCount, 1);
  });
});
