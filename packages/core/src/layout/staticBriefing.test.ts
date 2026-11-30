import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildRemoteBlobUrl,
  buildStaticDemoAgentSummary,
  buildStaticDemoCloneCommand,
  type StaticBriefingSnapshotLike,
} from "./staticBriefing.js";

describe("staticBriefing ([PAT-CLI-13], [PAT-VIS-28])", () => {
  it("builds git clone + chomp init commands and falls back safely when repositoryUrl is absent", () => {
    assert.equal(
      buildStaticDemoCloneCommand({
        repositoryUrl: "https://github.com/nextjs/saas-starter",
      }),
      "git clone https://github.com/nextjs/saas-starter && cd saas-starter && npx @getchomp/cli init",
    );

    assert.equal(
      buildStaticDemoCloneCommand({
        repositoryUrl: "git@github.com:getchomp/chomp.git",
      }),
      "git clone https://github.com/getchomp/chomp && cd chomp && npx @getchomp/cli init",
    );

    assert.equal(
      buildStaticDemoCloneCommand({
        layout: { remoteUrl: "https://github.com/w3cj/hono-open-api-starter/" },
      }),
      "git clone https://github.com/w3cj/hono-open-api-starter && cd hono-open-api-starter && npx @getchomp/cli init",
    );

    assert.equal(
      buildStaticDemoCloneCommand({ layout: { repoName: "local-only" } }),
      "npx @getchomp/cli init",
    );

    assert.equal(
      buildStaticDemoCloneCommand(null),
      "npx @getchomp/cli init",
    );
  });

  it("builds exact GitHub and GitLab blob links anchored to commit SHA and line number", () => {
    assert.equal(
      buildRemoteBlobUrl(
        "https://github.com/acme/demo",
        "deadbeef1234",
        "apps/web/src/page.tsx",
        42,
      ),
      "https://github.com/acme/demo/blob/deadbeef1234/apps/web/src/page.tsx#L42",
    );
    assert.equal(
      buildRemoteBlobUrl(
        "https://gitlab.com/acme/demo.git",
        "main",
        "packages/api/src/index.ts",
        10,
      ),
      "https://gitlab.com/acme/demo/-/blob/main/packages/api/src/index.ts#L10",
    );
  });

  it("generates a compact, deterministic Markdown agent briefing with packages, entry points, connections, external calls, unresolved count, Guided Flows, and GitHub blob links", () => {
    const snapshot: StaticBriefingSnapshotLike = {
      repositoryUrl: "https://github.com/acme/saas",
      layout: {
        repoName: "saas",
        branchName: "main",
        commitSha: "abcdef1234567890",
        packageBounds: {
          web: {
            displayName: "@acme/web",
            nodeCount: 12,
            ingressCount: 2,
            egressCount: 1,
            health: {
              packagePath: "apps/web",
              contractCount: 12,
              unresolvedCallCount: 1,
              summary: "Next.js storefront and dashboard UI.",
            },
          },
          api: {
            displayName: "@acme/api",
            nodeCount: 18,
            ingressCount: 3,
            egressCount: 2,
            health: {
              packagePath: "apps/api",
              contractCount: 18,
              unresolvedCallCount: 2,
            },
          },
          "Database: PostgreSQL": {
            displayName: "Database: PostgreSQL",
            nodeCount: 1,
          },
        },
        macroEdges: [
          { sourcePkg: "web", targetPkg: "api", weight: 4 },
          { sourcePkg: "api", targetPkg: "Database: PostgreSQL", weight: 6 },
        ],
        nodes: [
          {
            id: "web::n-checkout@0",
            label: "POST /checkout",
            role: "INGRESS",
            entityType: "HTTP_ENDPOINT",
            packageLabel: "web",
            evidence: [{ filePath: "apps/web/src/app/checkout/route.ts", lineNumber: 14 }],
            unresolvedCount: 1,
          },
          {
            id: "api::n-charge@0",
            label: "createCharge",
            role: "TRANSIT",
            entityType: "EXPORTED_FUNCTION",
            packageLabel: "api",
            evidence: [{ filePath: "apps/api/src/billing.ts", lineNumber: 88 }],
            unresolvedCount: 2,
          },
          {
            id: "api::n-db@0",
            label: "DB Call: db.insert(orders)",
            role: "EGRESS",
            ontologyType: "OPEN_CONNECTOR",
            entityType: "DB_OPERATION",
            packageLabel: "api",
            evidence: [{ filePath: "apps/api/src/orders.ts", lineNumber: 33 }],
          },
        ],
        edges: [
          { id: "e1", sourceId: "web::n-checkout@0", targetId: "api::n-charge@0" },
        ],
        healthSummary: {
          repoName: "saas",
          branchName: "main",
          commitSha: "abcdef1234567890",
          totalContracts: 30,
          totalRelationships: 42,
          totalOpenConnectors: 4,
          unresolvedCallCount: 3,
        },
      },
      stories: {
        schemaVersion: 1,
        repositoryUrl: "https://github.com/acme/saas",
        flows: [
          {
            id: "checkout-flow",
            title: "Checkout & Billing Pipeline",
            summary: "End-to-end payment flow from Next.js route to PostgreSQL.",
            branches: ["main"],
            steps: [
              {
                nodeId: "n-checkout",
                title: "Receive checkout submission",
                narrative: "Validates the cart payload and dispatches a billing request.",
                badge: "Entry point",
              },
              {
                selector: { packageName: "api", symbolName: "createCharge" },
                title: "Charge customer & record order",
                narrative: "Invokes Stripe and persists the order row.",
              },
            ],
          },
          {
            id: "other-branch-flow",
            title: "Experimental Branch Only",
            summary: "Should be excluded on main.",
            branches: ["feat/experimental"],
            steps: [{ nodeId: "n-checkout" }],
          },
        ],
      },
    };

    const md1 = buildStaticDemoAgentSummary(snapshot);
    const md2 = buildStaticDemoAgentSummary(snapshot);
    assert.equal(md1, md2, "Summary output must be strictly deterministic");

    assert.match(md1, /^# saas — Chomp Codebase Summary/);
    assert.match(md1, /Repository:\*\* https:\/\/github\.com\/acme\/saas/);
    assert.match(md1, /`?` 3 unresolved|`\? 3 unresolved`/);
    assert.match(md1, /## Packages/);
    assert.match(md1, /\*\*@acme\/web\*\* \(`apps\/web`\)/);
    assert.match(md1, /\*\*@acme\/api\*\* \(`apps\/api`\)/);
    assert.match(md1, /## Entry points/);
    assert.match(
      md1,
      /https:\/\/github\.com\/acme\/saas\/blob\/abcdef1234567890\/apps\/web\/src\/app\/checkout\/route\.ts#L14/,
    );
    assert.match(md1, /## Connections/);
    assert.match(md1, /`@acme\/web` -> `@acme\/api` \(4 calls\)/);
    assert.match(md1, /## External calls/);
    assert.match(md1, /`@acme\/api` -> \*\*Database: PostgreSQL\*\* \(6 calls\)/);
    assert.match(
      md1,
      /https:\/\/github\.com\/acme\/saas\/blob\/abcdef1234567890\/apps\/api\/src\/orders\.ts#L33/,
    );
    assert.match(md1, /## Unresolved calls/);
    assert.match(md1, /`\? 3 unresolved` calls/);
    assert.match(
      md1,
      /https:\/\/github\.com\/acme\/saas\/blob\/abcdef1234567890\/apps\/api\/src\/billing\.ts#L88/,
    );
    assert.match(md1, /## Guided flows/);
    assert.match(md1, /### Checkout & Billing Pipeline/);
    assert.match(md1, /Validates the cart payload and dispatches a billing request\./);
    assert.match(md1, /Invokes Stripe and persists the order row\./);
    assert.doesNotMatch(md1, /Experimental Branch Only/);
  });
});
