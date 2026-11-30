import test from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_EXTRACTOR_VERSION, type RepresentationGraph } from "@getchomp/core";
import {
  LARGE_REPO_FILE_THRESHOLD,
  LARGE_REPO_PACKAGE_THRESHOLD,
  countAnalyzableFiles,
  formatLargeRepoScaleNotice,
  renderChompBanner,
  renderCompletedBiteSummary,
  runChompExtractionWithAnimation,
  shouldShowLargeRepoScaleNotice,
  type DetectedWorkspacePackage,
} from "./branding.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function visualLineWidth(s: string): number {
  let width = 0;
  for (const ch of stripAnsi(s)) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

test("renderChompBanner keeps CORE_EXTRACTOR_VERSION and stays <80 cols on default and narrow widths", () => {
  const longSubtitle =
    "Initializing Chomp in enterprise-syncular-monorepo (/Users/developer/workspace/deeply/nested/enterprise-syncular-monorepo)";
  const openBanner = renderChompBanner(longSubtitle, "open", 80);
  const chompBanner = renderChompBanner(longSubtitle, "chomp", 80);

  assert.ok(openBanner.includes(`v${CORE_EXTRACTOR_VERSION}`));
  assert.equal(openBanner.split("\n").length, chompBanner.split("\n").length);

  for (const line of openBanner.split("\n")) {
    assert.ok(
      visualLineWidth(line) < 80,
      `Expected open banner line <80 cols, got ${visualLineWidth(line)}: ${stripAnsi(line)}`,
    );
  }
  for (const line of chompBanner.split("\n")) {
    assert.ok(
      visualLineWidth(line) < 80,
      `Expected chomp banner line <80 cols, got ${visualLineWidth(line)}: ${stripAnsi(line)}`,
    );
  }

  const narrowBanner = renderChompBanner(longSubtitle, "open", 58);
  for (const line of narrowBanner.split("\n")) {
    assert.ok(
      visualLineWidth(line) <= 56,
      `Expected narrow banner line <=56 cols, got ${visualLineWidth(line)}: ${stripAnsi(line)}`,
    );
  }
});

test("renderCompletedBiteSummary stacks 20+ packages cleanly under <80 cols without horizontal overflow", () => {
  const packages: DetectedWorkspacePackage[] = Array.from({ length: 21 }, (_, idx) => ({
    name: `@syncular/package-module-${idx + 1}`,
    relPath: `packages/package-module-${idx + 1}`,
    absPath: `/workspace/syncular/packages/package-module-${idx + 1}`,
    frameworks: idx % 2 === 0 ? ["React", "Tailwind CSS", "Drizzle"] : [],
    currentlyExcluded: false,
  }));

  const nodes: RepresentationGraph["nodes"] = [];
  for (let i = 0; i < packages.length; i++) {
    const duId = `du-${i}`;
    nodes.push({
      id: duId,
      name: `Deployment Unit: ${packages[i].name}`,
      type: "BOUNDARY",
      entityType: "DEPLOYMENT_UNIT",
      patternId: "boundary.deployment-unit",
      scope: "USER",
      evidence: { filePath: `${packages[i].relPath}/package.json` },
    });
    for (let c = 0; c < 10; c++) {
      nodes.push({
        id: `contract-${i}-${c}`,
        name: `Exported Function: fn_${i}_${c}`,
        type: "CONTRACT",
        entityType: c === 0 ? "HTTP_ENDPOINT" : "EXPORTED_FUNCTION",
        patternId: "contract.exported-function",
        scope: "USER",
        parentBoundaryId: duId,
        evidence: { filePath: `${packages[i].relPath}/src/index.ts`, lineNumber: c + 1 },
      });
    }
  }

  const graph: RepresentationGraph = {
    extractorVersion: CORE_EXTRACTOR_VERSION,
    analyzedAt: "2026-11-28T08:09:35.000Z",
    nodes,
    edges: [
      {
        id: "edge-1",
        name: "Call: fn_0_1()",
        type: "RELATIONSHIP",
        entityType: "CALL",
        patternId: "relationship.function-call",
        sourceId: "contract-0-0",
        targetId: "contract-0-1",
        confidence: "HIGH",
        evidence: { filePath: "packages/package-module-1/src/index.ts", lineNumber: 2 },
      },
    ],
  };

  const rendered = renderCompletedBiteSummary({
    repoName: "syncular",
    repoPath: "/workspace/syncular",
    dbPath: "/workspace/syncular/.chomp/graph.db",
    gitTag: "main (33ccbe8)",
    fileCount: 842,
    packagesToDisplay: packages,
    graph,
    durationMs: 42150,
    maxColsOverride: 80,
    timestamp: "2026-11-28 08:09:35",
  });

  const plain = stripAnsi(rendered);
  assert.ok(plain.includes("Chomped syncular in 42.15s"));
  assert.ok(plain.includes("+17 more packages — 170 nodes"));
  assert.ok(plain.includes("210 nodes mapped"));

  for (const line of rendered.split("\n")) {
    assert.ok(
      visualLineWidth(line) < 80,
      `Expected summary line <80 cols, got ${visualLineWidth(line)}: ${stripAnsi(line)}`,
    );
  }
});

test("pre-flight file count & large-repo scale notice flush before extraction starts", async () => {
  const monorepoFixture = resolve(repoRoot, "fixtures/test-repos/monorepo-pnpm");
  const allCount = countAnalyzableFiles(monorepoFixture);
  assert.ok(allCount >= 2, `Expected >=2 source files in monorepo-pnpm, got ${allCount}`);

  assert.equal(shouldShowLargeRepoScaleNotice(12, 2), false);
  assert.equal(shouldShowLargeRepoScaleNotice(LARGE_REPO_FILE_THRESHOLD, 1), true);
  assert.equal(shouldShowLargeRepoScaleNotice(20, LARGE_REPO_PACKAGE_THRESHOLD), true);

  const notice = formatLargeRepoScaleNotice(842, 21, 80);
  assert.ok(stripAnsi(notice).includes("Scanning 842 source files across 21 packages"));
  assert.ok(visualLineWidth(notice) < 80);

  // Verify notice is emitted & flushed BEFORE executeExtraction begins
  const capturedChunks: string[] = [];
  let noticeFlushedBeforeExecute = false;

  const emptyGraph: RepresentationGraph = {
    extractorVersion: CORE_EXTRACTOR_VERSION,
    analyzedAt: new Date().toISOString(),
    nodes: [],
    edges: [],
  };

  const res = await runChompExtractionWithAnimation({
    repoName: "large-monorepo",
    repoPath: monorepoFixture,
    preFlightFileCount: 320,
    dbPath: resolve(monorepoFixture, ".chomp/graph.db"),
    writeOutput: (chunk) => {
      capturedChunks.push(chunk);
    },
    executeExtraction: async () => {
      const joinedSoFar = stripAnsi(capturedChunks.join(""));
      noticeFlushedBeforeExecute = joinedSoFar.includes("Scanning 320 source files");
      return { graph: emptyGraph, durationMs: 125, extraMarker: "preserved" };
    },
  });

  assert.equal(noticeFlushedBeforeExecute, true, "Scale notice must flush before executeExtraction starts");
  assert.equal(res.extraMarker, "preserved");
  assert.ok(stripAnsi(capturedChunks.join("")).includes("Chomped large-monorepo"));
});
