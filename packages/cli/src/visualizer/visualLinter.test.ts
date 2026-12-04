import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  analyzeTarget,
  auditLayoutGeometry,
  validateLayoutPayload,
} from "@getchomp/core";
import { createSQLiteStorage } from "@getchomp/db";
import { getChompMasterRoot } from "../utils/masterContext.js";
import { loadLocalMasterLayoutEngine } from "./localEngineBridge.js";

const { runGridMapper, runStoryTracer, runZipMerge } =
  await loadLocalMasterLayoutEngine();

describe("validateLayoutPayload and auditLayoutGeometry 2D spatial verification", () => {
  it("catches overlapping station cards, multi-line badge overflow collisions, package bounds leaks, macro cell collisions, NaN coords, and wire-through-card crossings", () => {
    // 1. Overlapping station cards (including dynamic height expansion via badges + 2-line label)
    const overlappingPayload = {
      nodes: [
        {
          id: "api::routeA::row0",
          label: "Express Route: POST /api/v1/organizations/memberships/invite",
          entityType: "HTTP_ENDPOINT",
          isPackage: false,
          packageLabel: "api",
          role: "INGRESS",
          badges: ["Middleware: requireAuth", "Middleware: rateLimiter", "Middleware: csrfCheck"],
          x: 40,
          y: 40,
          width: 240,
          height: 36, // understated height: estimateNodeVisualHeight expands > 60px into row1 at y=84
        },
        {
          id: "api::routeB::row1",
          label: "Express Route: GET /health",
          entityType: "HTTP_ENDPOINT",
          isPackage: false,
          packageLabel: "api",
          role: "INGRESS_RETURN",
          badges: [],
          x: 40,
          y: 84,
          width: 240,
          height: 36,
        },
      ],
      edges: [],
      packageBounds: {
        api: { minX: 0, minY: 0, maxX: 320, maxY: 220, macroCol: 0, macroRow: 0 },
      },
    };

    const overlapGeom = auditLayoutGeometry(overlappingPayload);
    assert.equal(overlapGeom.passed, false);
    assert.equal(overlapGeom.stationOverlaps.length, 1);
    const overlapErrors = validateLayoutPayload(overlappingPayload);
    assert.ok(
      overlapErrors.some((e) => e.includes("Overlapping station cards")),
      `Expected overlapping station card error, got: ${overlapErrors.join("; ")}`,
    );
    // Notice routeB has role === "INGRESS_RETURN" and 0 outgoing edges -> MUST NOT be flagged as Dead-End Ingress!
    assert.ok(
      !overlapErrors.some((e) => e.includes("Dead-End Ingress") && e.includes("GET /health")),
      "Self-contained INGRESS_RETURN endpoint must not be flagged as Dead-End Ingress ([PAT-VIS-35])",
    );

    // 2. Package bounds leak + Macro Grid cell collision + NaN routing coordinate + intra-package wire cutting through card
    const brokenSpatialPayload = {
      nodes: [
        {
          id: "web::pageHome::row0",
          label: "Next.js Page: /",
          entityType: "NEXTJS_PAGE",
          isPackage: false,
          packageLabel: "web",
          role: "INGRESS",
          x: 40,
          y: 40,
          width: 240,
          height: 36,
        },
        {
          id: "web::blockerMid::row0",
          label: "Unrelated Station",
          entityType: "EXPORTED_FUNCTION",
          isPackage: false,
          packageLabel: "web",
          role: "RETURN",
          x: 340,
          y: 30,
          width: 240,
          height: 56,
        },
        {
          id: "web::apiCall::row0",
          label: "HTTP Call: fetch /api/items",
          entityType: "HTTP_FETCH",
          isPackage: false,
          packageLabel: "web",
          role: "EGRESS",
          x: 700, // leaks past web.maxX (640)
          y: 40,
          width: 240,
          height: 36,
        },
        {
          id: "nanNode",
          label: "Broken Coord",
          entityType: "EXPORTED_FUNCTION",
          isPackage: false,
          packageLabel: "api",
          role: "RETURN",
          x: Number.NaN,
          y: 100,
          width: 240,
          height: 36,
        },
      ],
      edges: [
        {
          id: "e-wire-through-blocker",
          sourceId: "web::pageHome::row0",
          targetId: "web::apiCall::row0",
          sections: [
            {
              startPoint: { x: 280, y: 58 },
              bendPoints: [],
              endPoint: { x: 700, y: 58 }, // straight line y=58 cuts across blockerMid [340..580, 30..86]
            },
          ],
        },
      ],
      packageBounds: {
        web: { minX: 0, minY: 0, maxX: 640, maxY: 200, macroCol: 0, macroRow: 0 },
        api: { minX: 900, minY: 0, maxX: 1300, maxY: 200, macroCol: 0, macroRow: 0 }, // collides on macro cell (0, 0)
      },
    };

    const spatialGeom = auditLayoutGeometry(brokenSpatialPayload);
    assert.equal(spatialGeom.passed, false);
    assert.equal(spatialGeom.packageBoundsLeaks.length, 1);
    assert.equal(spatialGeom.macroPackageOverlaps.length, 1);
    assert.equal(spatialGeom.macroPackageOverlaps[0]?.reason, "MACRO_CELL_COLLISION");
    assert.equal(spatialGeom.nonFiniteItems.length, 1);
    assert.equal(spatialGeom.wireCollisions.length, 1);
    assert.equal(spatialGeom.wireCollisions[0]?.blockerId, "web::blockerMid::row0");
  });

  it("verifies zero 2D spatial/geometric overlaps or leaks across 10 diverse test-repo fixtures and Chomp's self-graph", async () => {
    const masterRoot = getChompMasterRoot();
    const fixtureNames = [
      "express-app",
      "fullstack-monolith-decomposition",
      "layered-app",
      "mcp-tool-ownership",
      "monolith-domains",
      "monorepo-pnpm",
      "multi-shape-workspaces",
      "nextjs-app-router",
      "nextjs-drizzle",
      "nodebb-socket",
    ];

    for (const fixtureName of fixtureNames) {
      const fixtureDir = resolve(masterRoot, "fixtures/test-repos", fixtureName);
      assert.ok(existsSync(fixtureDir), `Fixture missing: ${fixtureDir}`);
      const graph = analyzeTarget(fixtureDir);
      const traced = runStoryTracer(graph);
      const merged = runZipMerge(traced);
      const layout = runGridMapper(merged);
      const geom = auditLayoutGeometry(layout);

      assert.equal(
        geom.passed,
        true,
        `Fixture "${fixtureName}" failed 2D geometry audit: overlaps=${JSON.stringify(geom.stationOverlaps)}, leaks=${JSON.stringify(geom.packageBoundsLeaks)}, macroOverlaps=${JSON.stringify(geom.macroPackageOverlaps)}, nonFinite=${JSON.stringify(geom.nonFiniteItems)}`,
      );
    }

    // Also verify Chomp's persisted self-graph (.chomp/graph.db) if present
    const selfDbPath = resolve(masterRoot, ".chomp", "graph.db");
    if (existsSync(selfDbPath)) {
      const storage = createSQLiteStorage(selfDbPath);
      try {
        const repos = await storage.listRepositories();
        const selfRepo = repos.find((r) => r.name === "chomp") ?? repos[0];
        if (selfRepo) {
          const selfGraph = await storage.getRepresentationGraph(selfRepo.id);
          if (selfGraph) {
            const selfLayout = runGridMapper(runZipMerge(runStoryTracer(selfGraph)));
            const selfGeom = auditLayoutGeometry(selfLayout);
            assert.equal(
              selfGeom.passed,
              true,
              `Chomp self-layout failed 2D geometry audit: overlaps=${JSON.stringify(selfGeom.stationOverlaps)}, leaks=${JSON.stringify(selfGeom.packageBoundsLeaks)}, macroOverlaps=${JSON.stringify(selfGeom.macroPackageOverlaps)}`,
            );
          }
        }
      } finally {
        await storage.close();
      }
    }
  });

  it("folds leaf fs/child_process utility chains ([PAT-VIS-18]) and groups CLI + /api/<resource> CRUD routes contiguously ([PAT-VIS-33])", () => {
    const graph = {
      extractorVersion: "0.2.0",
      analyzedAt: "2026-11-27T00:00:00.000Z",
      nodes: [
        {
          id: "du-cli",
          name: "Deployment Unit: cli",
          type: "BOUNDARY" as const,
          entityType: "DEPLOYMENT_UNIT",
          patternId: "boundary.deployment-unit",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli" },
        },
        {
          id: "pkg-cp",
          name: "Package: node:child_process",
          type: "OPEN_CONNECTOR" as const,
          entityType: "NODE_BUILTIN",
          patternId: "boundary.node-builtin",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/git.ts", lineNumber: 1 },
        },
        {
          id: "cmd-ui",
          name: "CLI Command: ui",
          type: "CONTRACT" as const,
          entityType: "CLI_COMMAND",
          patternId: "contract.commander-command",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/ui.ts", lineNumber: 10 },
        },
        {
          id: "cmd-analyze",
          name: "CLI Command: analyze",
          type: "CONTRACT" as const,
          entityType: "CLI_COMMAND",
          patternId: "contract.commander-command",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/analyze.ts", lineNumber: 10 },
        },
        // Intentionally scrambled input order across /api/plugins, /api/overlays, and /api/layout
        {
          id: "rt-overlays-del",
          name: "Express Route: DELETE /api/overlays",
          type: "CONTRACT" as const,
          entityType: "HTTP_ENDPOINT",
          patternId: "contract.express-route",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 30 },
        },
        {
          id: "rt-plugins-run",
          name: "Express Route: POST /api/plugins/:name/run",
          type: "CONTRACT" as const,
          entityType: "HTTP_ENDPOINT",
          patternId: "contract.express-route",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 40 },
        },
        {
          id: "rt-overlays-get",
          name: "Express Route: GET /api/overlays",
          type: "CONTRACT" as const,
          entityType: "HTTP_ENDPOINT",
          patternId: "contract.express-route",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 10 },
        },
        {
          id: "rt-layout-get",
          name: "Express Route: GET /api/layout",
          type: "CONTRACT" as const,
          entityType: "HTTP_ENDPOINT",
          patternId: "contract.express-route",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 50 },
        },
        {
          id: "rt-plugins-get",
          name: "Express Route: GET /api/plugins",
          type: "CONTRACT" as const,
          entityType: "HTTP_ENDPOINT",
          patternId: "contract.express-route",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 35 },
        },
        {
          id: "rt-overlays-post",
          name: "Express Route: POST /api/overlays",
          type: "CONTRACT" as const,
          entityType: "HTTP_ENDPOINT",
          patternId: "contract.express-route",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 20 },
        },
        // Domain stations + leaf fs/git utilities + local side-effect Open Connectors
        {
          id: "fn-run-analyze",
          name: "Exported Function: runAnalyze",
          type: "CONTRACT" as const,
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/analyze.ts", lineNumber: 30 },
        },
        {
          id: "fn-build-layout",
          name: "Exported Function: buildLayout",
          type: "CONTRACT" as const,
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/layout.ts", lineNumber: 10 },
        },
        {
          id: "fn-write-cache",
          name: "Exported Function: writeDiskLayoutCache",
          type: "CONTRACT" as const,
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/cache.ts", lineNumber: 10 },
        },
        {
          id: "fn-get-git",
          name: "Exported Function: getGitInfo",
          type: "CONTRACT" as const,
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/git.ts", lineNumber: 10 },
        },
        {
          id: "oc-fs-write",
          name: "FS Write: fs.writeFileSync",
          type: "OPEN_CONNECTOR" as const,
          entityType: "FS_MUTATION",
          patternId: "open-connector.fs-mutation",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/cache.ts", lineNumber: 15 },
        },
        {
          id: "oc-git-exec",
          name: "Subprocess: child_process.execSync",
          type: "OPEN_CONNECTOR" as const,
          entityType: "SUBPROCESS_EXEC",
          patternId: "open-connector.subprocess-exec",
          parentBoundaryId: "du-cli",
          scope: "USER" as const,
          evidence: { filePath: "packages/cli/src/git.ts", lineNumber: 15 },
        },
      ],
      edges: [
        {
          id: "e1",
          name: "Call: runAnalyze()",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "cmd-analyze",
          targetId: "fn-run-analyze",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/analyze.ts", lineNumber: 12 },
        },
        {
          id: "e2",
          name: "Call: getGitInfo()",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "fn-run-analyze",
          targetId: "fn-get-git",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/analyze.ts", lineNumber: 35 },
        },
        {
          id: "e3",
          name: "Import: node:child_process",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.external-import",
          sourceId: "fn-get-git",
          targetId: "pkg-cp",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/git.ts", lineNumber: 1 },
        },
        {
          id: "e4",
          name: "Subprocess: child_process.execSync",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.subprocess-exec",
          sourceId: "fn-get-git",
          targetId: "oc-git-exec",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/git.ts", lineNumber: 15 },
        },
        {
          id: "e5",
          name: "Call: buildLayout()",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "rt-layout-get",
          targetId: "fn-build-layout",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/routes.ts", lineNumber: 52 },
        },
        {
          id: "e6",
          name: "Call: writeDiskLayoutCache()",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.function-call",
          sourceId: "fn-build-layout",
          targetId: "fn-write-cache",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/layout.ts", lineNumber: 20 },
        },
        {
          id: "e7",
          name: "FS Write: fs.writeFileSync",
          type: "RELATIONSHIP" as const,
          entityType: "CALL",
          patternId: "relationship.fs-mutation",
          sourceId: "fn-write-cache",
          targetId: "oc-fs-write",
          status: "DETERMINISTIC" as const,
          confidence: "HIGH" as const,
          evidence: { filePath: "packages/cli/src/cache.ts", lineNumber: 15 },
        },
      ],
    };

    const layout = runGridMapper(runZipMerge(runStoryTracer(graph as any)));
    const geom = auditLayoutGeometry(layout);
    assert.equal(geom.passed, true);

    const placedIds = layout.nodes.filter((n: any) => !n.isPackage).map((n: any) => n.id);
    assert.ok(
      !placedIds.some((id: string) => id.includes("oc-fs-write") || id.includes("oc-git-exec")),
      "Local FS_MUTATION and SUBPROCESS_EXEC side-effects must fold rather than render as EGRESS cards ([PAT-VIS-18])",
    );
    assert.ok(
      !placedIds.some((id: string) => id.includes("fn-write-cache") || id.includes("fn-get-git")),
      "Leaf fs/git utilities (writeDiskLayoutCache, getGitInfo) must fold into their owning domain stations ([PAT-VIS-35])",
    );

    const runAnalyzeStation = layout.nodes.find((n: any) => n.id.includes("fn-run-analyze"));
    assert.ok(runAnalyzeStation, "Domain station runAnalyze must remain on the board");
    assert.ok(
      runAnalyzeStation.foldedFunctions?.some((f: any) => f.originalId === "fn-get-git"),
      "getGitInfo should be recorded inside runAnalyze.foldedFunctions",
    );

    const ingressNodes = layout.nodes
      .filter((n: any) => !n.isPackage && (n.role === "INGRESS" || n.role === "INGRESS_RETURN"))
      .sort((a: any, b: any) => a.y - b.y);
    const orderedLabels = ingressNodes.map((n: any) => n.label);
    assert.deepEqual(orderedLabels, [
      "Command: analyze",
      "Command: ui",
      "GET /api/layout",
      "GET /api/overlays",
      "POST /api/overlays",
      "DELETE /api/overlays",
      "GET /api/plugins",
      "POST /api/plugins/:name/run",
    ]);
  });

  it("routes all System-view macroEdges through obstacle-free gutters on a multi-row 18-package monorepo grid ([PAT-VIS-34])", () => {
    // 1. Verify auditLayoutGeometry rejects a macro edge whose polyline slices across an intermediate card
    const brokenMacroPayload = {
      nodes: [],
      edges: [],
      packageBounds: {
        "@acme/app": { minX: 0, minY: 0, maxX: 280, maxY: 112, macroCol: 0, macroRow: 0 },
        "@acme/middle": { minX: 440, minY: 0, maxX: 720, maxY: 112, macroCol: 1, macroRow: 0 },
        "@acme/core": { minX: 880, minY: 0, maxX: 1160, maxY: 112, macroCol: 2, macroRow: 0 },
      },
      macroEdges: [
        {
          id: "macro:@acme/app->@acme/core",
          sourcePkg: "@acme/app",
          targetPkg: "@acme/core",
          weight: 3,
          pinCount: 3,
          status: "DETERMINISTIC",
          // Straight y=46 crosses @acme/middle [440..720, 0..92]
          points: [
            { x: 280, y: 46 },
            { x: 880, y: 46 },
          ],
        },
      ],
    };
    const brokenAudit = auditLayoutGeometry(brokenMacroPayload);
    assert.equal(brokenAudit.passed, false);
    assert.ok(
      brokenAudit.wireCollisions.some(
        (w) => w.kind === "MACRO_PACKAGE_CARD" && w.blockerId === "@acme/middle",
      ),
    );

    // 2. Build an 18-package multi-tier monorepo (apps -> services -> adapters -> shared core)
    //    producing non-adjacent skip-column, diagonal, same-column, and high-fan-in macro edges
    const pkgSpecs = [
      "@ent/web",
      "@ent/admin",
      "@ent/mobile",
      "@ent/cli",
      "@ent/docs",
      "@ent/gateway",
      "@ent/auth",
      "@ent/sync-server",
      "@ent/billing",
      "@ent/notifications",
      "@ent/analytics",
      "@ent/storage-s3",
      "@ent/dialect-pg",
      "@ent/dialect-sqlite",
      "@ent/queue",
      "@ent/transport",
      "@ent/schema",
      "@ent/core",
    ];

    const nodes: any[] = [];
    const edges: any[] = [];
    for (let i = 0; i < pkgSpecs.length; i++) {
      const pkg = pkgSpecs[i]!;
      const slug = pkg.replace("@ent/", "");
      nodes.push(
        {
          id: `du-${slug}`,
          name: `Deployment Unit: ${pkg}`,
          type: "BOUNDARY",
          entityType: "DEPLOYMENT_UNIT",
          patternId: "boundary.deployment-unit",
          scope: "USER",
          evidence: { filePath: `packages/${slug}/package.json` },
        },
        {
          id: `entry-${slug}`,
          name: i < 5 ? `HTTP Endpoint: GET /${slug}` : `Exported Function: run_${slug.replace(/-/g, "_")}`,
          type: "CONTRACT",
          entityType: i < 5 ? "HTTP_ENDPOINT" : "EXPORTED_FUNCTION",
          patternId: i < 5 ? "contract.express-route" : "contract.exported-function",
          parentBoundaryId: `du-${slug}`,
          scope: "USER",
          evidence: { filePath: `packages/${slug}/src/index.ts`, lineNumber: 1 },
        },
        {
          id: `svc-${slug}`,
          name: `Exported Function: handle_${slug.replace(/-/g, "_")}_Service`,
          type: "CONTRACT",
          entityType: "EXPORTED_FUNCTION",
          patternId: "contract.exported-function",
          parentBoundaryId: `du-${slug}`,
          scope: "USER",
          evidence: { filePath: `packages/${slug}/src/service.ts`, lineNumber: 10 },
        },
      );
      edges.push({
        id: `intra-${slug}`,
        name: "calls",
        type: "RELATIONSHIP",
        entityType: "CALL",
        patternId: "relationship.function-call",
        sourceId: `entry-${slug}`,
        targetId: `svc-${slug}`,
        status: "DETERMINISTIC",
        confidence: "HIGH",
        evidence: { filePath: `packages/${slug}/src/index.ts`, lineNumber: 3 },
      });
    }

    const linkPkgs = (fromIdx: number, toIdx: number) => {
      const srcSlug = pkgSpecs[fromIdx]!.replace("@ent/", "");
      const tgtSlug = pkgSpecs[toIdx]!.replace("@ent/", "");
      edges.push({
        id: `cross-${srcSlug}-to-${tgtSlug}`,
        name: "calls",
        type: "RELATIONSHIP",
        entityType: "CALL",
        patternId: "relationship.function-call",
        sourceId: `svc-${srcSlug}`,
        targetId: `entry-${tgtSlug}`,
        status: "DETERMINISTIC",
        confidence: "HIGH",
        evidence: { filePath: `packages/${srcSlug}/src/service.ts`, lineNumber: 20 },
      });
    };

    // Tier 0 (0..4) -> Tier 1 (5..10), plus direct skip-column wires to Tier 2 (11..15) and Tier 3 (16..17)
    for (let a = 0; a < 5; a++) {
      linkPkgs(a, 5 + (a % 6));
      linkPkgs(a, 5 + ((a + 2) % 6));
      linkPkgs(a, 11 + (a % 5)); // skip-column across Tier 1
      linkPkgs(a, 17); // 3-column skip straight to @ent/core
    }
    // Tier 1 (5..10) -> Tier 2 (11..15) + Tier 3 (16..17) + same-tier vertical links
    for (let s = 5; s <= 10; s++) {
      linkPkgs(s, 11 + ((s - 5) % 5));
      linkPkgs(s, 16);
      linkPkgs(s, 17);
    }
    linkPkgs(6, 9); // same-tier link
    // Tier 2 (11..15) -> Tier 3 (16..17)
    for (let d = 11; d <= 15; d++) {
      linkPkgs(d, 16);
      linkPkgs(d, 17);
    }
    linkPkgs(16, 17);

    const enterpriseGraph = {
      extractorVersion: "0.2.43",
      analyzedAt: "2026-11-28T00:00:00.000Z",
      nodes,
      edges,
    };

    const layout = runGridMapper(runZipMerge(runStoryTracer(enterpriseGraph as any)));
    const macroEdges = layout.macroEdges ?? [];
    assert.equal(Object.keys(layout.packageBounds ?? {}).length, 18);
    assert.ok(macroEdges.length >= 25, `Expected >=25 macro edges, got ${macroEdges.length}`);

    for (const me of macroEdges) {
      const pts: Array<{ x: number; y: number }> = me.points ?? [];
      assert.ok(
        pts.length >= 2,
        `Macro edge ${me.id} must carry pre-routed orthogonal points`,
      );
      for (let k = 0; k < pts.length - 1; k++) {
        const p1 = pts[k]!;
        const p2 = pts[k + 1]!;
        const isOrthogonal = Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01;
        assert.equal(
          isOrthogonal,
          true,
          `Macro edge ${me.id} segment ${k} (${p1.x},${p1.y})->(${p2.x},${p2.y}) must be orthogonal`,
        );
      }
    }

    const geom = auditLayoutGeometry(layout);
    assert.equal(
      geom.passed,
      true,
      `18-package Macro Grid failed geometry audit: wireCollisions=${JSON.stringify(geom.wireCollisions)}, macroOverlaps=${JSON.stringify(geom.macroPackageOverlaps)}`,
    );
    assert.equal(
      geom.wireCollisions.filter((w) => w.kind === "MACRO_PACKAGE_CARD").length,
      0,
      "Expected 0 macro edge collisions with intermediate packageBounds cards",
    );
    const lintErrors = validateLayoutPayload(layout).filter((m) => !m.includes("[PAT-VIS-07]"));
    assert.deepEqual(lintErrors, []);
  });
});
