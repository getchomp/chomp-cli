import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepresentationGraph } from "@getchomp/core";
import { buildGuidedFlowUrl, manageGuidedStories } from "./storiesTool.js";

function createTestGraph(): RepresentationGraph {
  return {
    extractorVersion: "0.2.46",
    analyzedAt: "2026-11-29T00:00:00.000Z",
    branchName: "main",
    nodes: [
      {
        id: "du-api",
        name: "Deployment Unit: @acme/api",
        type: "BOUNDARY",
        entityType: "DEPLOYMENT_UNIT",
        patternId: "boundary.deployment-unit",
        scope: "USER",
        evidence: { filePath: "packages/api" },
      },
      {
        id: "n-sync-route",
        name: "Express Route: POST /api/sync",
        type: "CONTRACT",
        entityType: "HTTP_ENDPOINT",
        patternId: "contract.express-route",
        parentBoundaryId: "du-api",
        scope: "USER",
        evidence: { filePath: "packages/api/src/sync.ts", lineNumber: 24 },
      },
      {
        id: "n-sync-handler",
        name: "Exported Function: handleSyncRequest",
        type: "CONTRACT",
        entityType: "EXPORTED_FUNCTION",
        patternId: "contract.exported-function",
        parentBoundaryId: "du-api",
        scope: "USER",
        evidence: { filePath: "packages/api/src/handler.ts", lineNumber: 55 },
      },
    ],
    edges: [
      {
        id: "e-sync",
        sourceId: "n-sync-route",
        targetId: "n-sync-handler",
        name: "calls handleSyncRequest",
        type: "RELATIONSHIP",
        entityType: "CALLS",
        patternId: "rel.call",
        scope: "USER",
        evidence: { filePath: "packages/api/src/sync.ts", lineNumber: 26 },
      },
    ],
  };
}

describe("chomp_manage_stories (manageGuidedStories)", () => {
  it("defaults to git-ignored .chomp/stories.json, supports opt-in repo scope, local precedence merge, validate, and delete", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chomp-stories-mcp-"));
    try {
      const graph = createTestGraph();

      // 1. Default scope omits `scope` -> writes git-ignored .chomp/stories.json (auto-populating nodeId + selector)
      const upserted = manageGuidedStories({
        repoPath: tempDir,
        action: "upsert",
        graph,
        activeBranch: "main",
        baseUrl: "https://app.getchomp.dev/?port=5555",
        repositoryUrl: "https://github.com/acme/demo",
        featuredFlowId: "realtime-sync",
        flow: {
          id: "realtime-sync",
          title: "Realtime Sync Flow",
          summary: "How sync requests flow from Express route into handler.",
          defaultFocusMode: "isolate",
          steps: [
            {
              id: "ingress",
              nodeId: "n-sync-route",
              title: "Sync Endpoint",
              narrative: "Receives POST payload.",
            },
            {
              id: "handler",
              selector: {
                packageName: "api",
                symbolName: "handleSyncRequest",
              },
              narrative: "Processes sync records.",
            },
          ],
        },
      });

      assert.equal(upserted.action, "upsert");
      assert.equal(upserted.scope, "local");
      assert.equal(upserted.flowCount, 1);
      assert.equal(
        upserted.flowUrl,
        "https://app.getchomp.dev/?port=5555&flow=realtime-sync&focus=1",
      );
      assert.ok(existsSync(join(tempDir, ".chomp", "stories.json")));
      assert.equal(existsSync(join(tempDir, "chomp.stories.json")), false);

      // Verify both nodeId AND selector were auto-populated on disk for branch resilience
      const savedDisk = JSON.parse(
        readFileSync(join(tempDir, ".chomp", "stories.json"), "utf-8"),
      );
      assert.equal(savedDisk.repositoryUrl, "https://github.com/acme/demo");
      assert.equal(savedDisk.featuredFlowId, "realtime-sync");
      assert.equal(savedDisk.flows[0].steps[0].nodeId, "n-sync-route");
      assert.deepEqual(savedDisk.flows[0].steps[0].selector, {
        packageName: "api",
        symbolName: "POST /api/sync",
        filePath: "packages/api/src/sync.ts",
      });
      assert.equal(savedDisk.flows[0].steps[1].nodeId, "n-sync-handler");
      assert.deepEqual(savedDisk.flows[0].steps[1].selector, {
        packageName: "api",
        symbolName: "handleSyncRequest",
        filePath: "packages/api/src/handler.ts",
      });

      // 2. Opt-in committed scope writes chomp.stories.json; local .chomp/stories.json takes precedence on ID collision
      const repoUpserted = manageGuidedStories({
        repoPath: tempDir,
        action: "upsert",
        scope: "repo",
        graph,
        activeBranch: "main",
        flow: {
          id: "shared-team-tour",
          title: "Shared Team Tour",
          summary: "Opt-in committed team walkthrough.",
          steps: [{ nodeId: "n-sync-handler" }],
        },
      });
      assert.equal(repoUpserted.scope, "repo");
      assert.equal(repoUpserted.flowCount, 2);
      assert.ok(existsSync(join(tempDir, "chomp.stories.json")));

      // 3. List & validate return merged flows with READY status
      const listed = manageGuidedStories({
        repoPath: tempDir,
        action: "list",
        graph,
        activeBranch: "main",
      });
      assert.equal(listed.flowCount, 2);
      assert.equal(listed.flows[0].id, "realtime-sync");
      assert.equal(listed.flows[1].id, "shared-team-tour");
      assert.equal(listed.validation?.[0]?.status, "READY");
      assert.equal(listed.validation?.[1]?.status, "READY");

      // 4. Delete defaults to local scope and leaves opt-in committed repo flow intact
      const deleted = manageGuidedStories({
        repoPath: tempDir,
        action: "delete",
        flowId: "realtime-sync",
      });
      assert.equal(deleted.scope, "local");
      assert.equal(deleted.deletedFlowId, "realtime-sync");
      assert.equal(deleted.flowCount, 1);
      assert.equal(deleted.flows[0].id, "shared-team-tour");
      assert.equal(
        buildGuidedFlowUrl("http://localhost:5555", "realtime-sync", true),
        "http://localhost:5555/?flow=realtime-sync&focus=1",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
