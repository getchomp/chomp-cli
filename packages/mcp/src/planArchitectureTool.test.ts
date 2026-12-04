import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { createSQLiteStorage } from "@getchomp/db";
import { analyzeTarget } from "@getchomp/core";
import {
  auditDesignSystem,
  computeGitRefDeltaWithShims,
  diffDesignSystem,
} from "./index.js";
import { auditGraphHealth, findGraphRedundancies } from "./intelligence.js";
import { planArchitecture } from "./planArchitectureTool.js";

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_CEILING_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  return env;
}

function initTempGitRepo(dir: string): void {
  const env = cleanGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.name", "Chomp Test"], {
    cwd: dir,
    stdio: "ignore",
    env,
  });
  execFileSync("git", ["config", "user.email", "test@getchomp.dev"], {
    cwd: dir,
    stdio: "ignore",
    env,
  });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "acme-monorepo", private: true }, null, 2) + "\n",
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", "initial commit"], {
    cwd: dir,
    stdio: "ignore",
    env,
  });
}

function snapshotGlobalContextFile(): {
  existed: boolean;
  content: string | null;
  mtimeMs: number | null;
  unreadableInSandbox?: boolean;
} {
  const ctxPath = resolve(homedir(), ".chomp", "context.json");
  try {
    if (!existsSync(ctxPath)) {
      return { existed: false, content: null, mtimeMs: null };
    }
    return {
      existed: true,
      content: readFileSync(ctxPath, "utf8"),
      mtimeMs: statSync(ctxPath).mtimeMs,
    };
  } catch (err: any) {
    if (err?.code === "EPERM" || err?.code === "EACCES") {
      return { existed: true, content: null, mtimeMs: null, unreadableInSandbox: true };
    }
    throw err;
  }
}

describe("planArchitecture MCP tool ([PAT-MCP-12])", () => {
  it("scaffolds tsc-valid @chomp-planned packages & contracts, tracks status/readiness, graduates implemented stubs, and never touches ~/.chomp/context.json", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "chomp-plan-arch-"));
    const globalBefore = snapshotGlobalContextFile();

    try {
      initTempGitRepo(tmp);

      // 1. Scaffold 3 packages + planned contracts + cross-package planned calls on a new branch
      const scaffoldRes = await planArchitecture({
        repoPath: tmp,
        action: "scaffold",
        createBranch: "feat/billing-blueprint",
        packages: [
          {
            path: "packages/empty-pkg",
            name: "@acme/empty-pkg",
            summary: "Future webhook retry worker",
          },
          {
            path: "packages/db",
            name: "@acme/db",
            summary: "Invoice persistence layer",
          },
          {
            path: "packages/billing",
            name: "@acme/billing",
            summary: "Checkout and billing orchestration",
            workspaceDependencies: ["@acme/db", "@acme/empty-pkg"],
          },
        ],
        contracts: [
          {
            packagePath: "packages/db",
            filePath: "src/invoices.ts",
            symbolName: "insertInvoice",
            kind: "function",
            summary: "Persists a pending invoice row",
            params: [
              { name: "cartId", type: "string" },
              { name: "amountCents", type: "number" },
            ],
            returnType: "Promise<{ invoiceId: string }>",
          },
          {
            packagePath: "packages/billing",
            filePath: "src/index.ts",
            symbolName: "createCheckoutSession",
            kind: "function",
            summary: "Creates a checkout session and records an invoice",
            params: [{ name: "cartId", type: "string" }],
            returnType: "Promise<{ sessionId: string }>",
            plannedCalls: [
              {
                importFrom: "@acme/db",
                symbolName: "insertInvoice",
              },
            ],
          },
          {
            packagePath: "packages/billing",
            filePath: "src/index.ts",
            symbolName: "BillingService",
            kind: "class",
            summary: "Stateful billing service",
            methods: [
              {
                name: "refundInvoice",
                summary: "Issues a refund for an invoice",
                params: [{ name: "invoiceId", type: "string" }],
                returnType: "Promise<boolean>",
              },
            ],
          },
        ],
      });

      assert.equal(scaffoldRes.createdOrSwitchedBranch, "plan/billing-blueprint");
      assert.equal(scaffoldRes.activeBranch, "plan/billing-blueprint");
      assert.equal(scaffoldRes.planBranch, "plan/billing-blueprint");
      assert.equal(scaffoldRes.implementationBranch, "feat/billing-blueprint");
      assert.equal(scaffoldRes.healthStatus, "PLANNED");
      assert.equal(scaffoldRes.summary.plannedPackageCount, 3);
      assert.equal(scaffoldRes.summary.emptyScaffoldPackageCount, 1);
      assert.equal(scaffoldRes.summary.readyToGraduateContractCount, 0);
      assert.ok(scaffoldRes.guidedFlow);
      assert.equal(scaffoldRes.guidedFlow.id, "plan-billing-blueprint");
      assert.ok(existsSync(join(tmp, ".chomp", "stories.json")));
      assert.ok(existsSync(join(tmp, "pnpm-workspace.yaml")));
      assert.ok(existsSync(join(tmp, ".chomp", "graph.db")));
      // Barrel re-export created for packages/db/src/invoices.ts -> packages/db/src/index.ts
      assert.ok(existsSync(join(tmp, "packages/db/src/index.ts")));

      // Verify generated TypeScript files compile cleanly with 0 syntax/type errors
      const tsProgram = ts.createProgram(
        [
          join(tmp, "packages/db/src/invoices.ts"),
          join(tmp, "packages/db/src/index.ts"),
          join(tmp, "packages/billing/src/index.ts"),
        ],
        {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          strict: true,
          noEmit: true,
          paths: {
            "@acme/db": [join(tmp, "packages/db/src/index.ts")],
          },
        },
      );
      const tsDiagnostics = ts.getPreEmitDiagnostics(tsProgram);
      assert.equal(
        tsDiagnostics.length,
        0,
        `Expected 0 TS errors in generated stubs, got: ${tsDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("; ")}`,
      );

      // Verify persisted SQLite graph contains deterministic CALL edge + L1 syntactic port types + 0 orphans
      const storage = createSQLiteStorage(join(tmp, ".chomp", "graph.db"));
      const repos = await storage.listRepositories();
      assert.equal(repos.length, 1);
      const savedGraph = await storage.getRepresentationGraph(repos[0].id);
      await storage.close();
      assert.ok(savedGraph);

      const checkoutNode = savedGraph.nodes.find((n) =>
        n.name.includes("createCheckoutSession"),
      );
      const insertNode = savedGraph.nodes.find((n) =>
        n.name.includes("insertInvoice"),
      );
      assert.ok(checkoutNode);
      assert.ok(insertNode);
      assert.equal(checkoutNode.metadata?.planned, true);
      assert.equal(
        checkoutNode.metadata?.planSummary,
        "Creates a checkout session and records an invoice",
      );
      assert.equal(checkoutNode.metadata?.portValves?.tier, "syntactic");
      assert.equal(checkoutNode.metadata?.portValves?.inputs?.[0]?.name, "cartId");
      assert.equal(checkoutNode.metadata?.portValves?.inputs?.[0]?.type, "string");
      assert.equal(checkoutNode.metadata?.portValves?.output?.async, true);
      assert.equal(
        checkoutNode.metadata?.portValves?.output?.fields?.[0]?.name,
        "sessionId",
      );

      const callEdge = savedGraph.edges.find(
        (e) => e.sourceId === checkoutNode.id && e.targetId === insertNode.id,
      );
      assert.ok(
        callEdge,
        "Expected deterministic CALL edge from createCheckoutSession -> insertInvoice",
      );

      const healthAudit = auditGraphHealth(savedGraph, { repoPath: tmp });
      assert.equal(healthAudit.healthGate.status, "PLANNED");
      assert.equal(healthAudit.orphanContracts.length, 0);
      assert.equal(healthAudit.deadEndIngress.length, 0);

      const redundancies = findGraphRedundancies(savedGraph, { repoPath: tmp });
      assert.equal(redundancies.summary.passThroughMiddlemenCount, 0);
      assert.equal(redundancies.summary.duplicateStorySequenceGroups, 0);
      assert.equal(redundancies.summary.duplicateSymbolCount, 0);

      // 2. Implement insertInvoice & createCheckoutSession bodies on disk while keeping @chomp-planned comments
      writeFileSync(
        join(tmp, "packages/db/src/invoices.ts"),
        [
          `/** @chomp-planned Persists a pending invoice row */`,
          `export async function insertInvoice(cartId: string, amountCents: number): Promise<{ invoiceId: string }> {`,
          `  const invoiceId = \`inv_\${cartId}_\${amountCents}\`;`,
          `  return { invoiceId };`,
          `}`,
          ``,
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(tmp, "packages/billing/src/index.ts"),
        [
          `import { insertInvoice } from "@acme/db";`,
          ``,
          `/** @chomp-planned Creates a checkout session and records an invoice */`,
          `export async function createCheckoutSession(cartId: string): Promise<{ sessionId: string }> {`,
          `  if (Boolean(false)) {`,
          `    void insertInvoice(...([] as unknown as Parameters<typeof insertInvoice>));`,
          `  }`,
          `  const { invoiceId } = await insertInvoice(cartId, 4900);`,
          `  return { sessionId: \`cs_\${invoiceId}\` };`,
          `}`,
          ``,
          `/** @chomp-planned Stateful billing service */`,
          `export class BillingService {`,
          `  /** @chomp-planned Issues a refund for an invoice */`,
          `  refundInvoice(invoiceId: string): Promise<boolean> {`,
          `    void invoiceId;`,
          `    throw new Error("Planned contract not yet implemented: BillingService.refundInvoice");`,
          `  }`,
          `}`,
          ``,
        ].join("\n"),
        "utf8",
      );

      // Check status -> insertInvoice and createCheckoutSession are readyToGraduate, BillingService is still a stub
      const statusRes = await planArchitecture({
        repoPath: tmp,
        action: "status",
      });
      const readyNames = statusRes.plannedContracts
        .filter((c) => c.readyToGraduate)
        .map((c) => c.symbolName)
        .sort();
      assert.deepEqual(readyNames, ["createCheckoutSession", "insertInvoice"]);
      const refundItem = statusRes.plannedContracts.find(
        (c) => c.symbolName === "BillingService.refundInvoice",
      );
      assert.ok(refundItem);
      assert.equal(refundItem.readyToGraduate, false);

      // 3. Auto-graduate implemented contracts & completed packages
      const gradRes = await planArchitecture({
        repoPath: tmp,
        action: "graduate",
      });
      assert.deepEqual(
        gradRes.graduated?.contractsGraduated.map((c) => c.symbolName).sort(),
        ["createCheckoutSession", "insertInvoice"],
      );
      // @acme/db has 1 implemented contract and 0 remaining planned contracts -> auto-graduated!
      assert.deepEqual(gradRes.graduated?.packagesGraduated, ["@acme/db"]);

      const dbSourceAfter = readFileSync(
        join(tmp, "packages/db/src/invoices.ts"),
        "utf8",
      );
      assert.doesNotMatch(dbSourceAfter, /@chomp-planned/);
      const billingSourceAfter = readFileSync(
        join(tmp, "packages/billing/src/index.ts"),
        "utf8",
      );
      // Guard statement & @chomp-planned stripped from createCheckoutSession, kept on BillingService
      assert.doesNotMatch(billingSourceAfter, /if \(Boolean\(false\)\)/);
      assert.match(billingSourceAfter, /export async function createCheckoutSession/);
      assert.match(billingSourceAfter, /export class BillingService/);
      const dbPkgAfter = JSON.parse(
        readFileSync(join(tmp, "packages/db/package.json"), "utf8"),
      );
      assert.equal(dbPkgAfter.chomp?.planned, undefined);

      // 4. Explicit graduation of remaining BillingService + @acme/billing + @acme/empty-pkg
      const explicitGrad = await planArchitecture({
        repoPath: tmp,
        action: "graduate",
        autoGraduateImplemented: false,
        packages: ["@acme/billing", "@acme/empty-pkg"],
        contracts: ["BillingService", "refundInvoice"],
      });
      assert.equal(explicitGrad.summary.plannedPackageCount, 0);
      assert.equal(explicitGrad.summary.plannedContractCount, 0);

      // 5. Path traversal protection
      await assert.rejects(
        () =>
          planArchitecture({
            repoPath: tmp,
            action: "scaffold",
            packages: [{ path: "../escaped-pkg", name: "@acme/escaped" }],
          }),
        /outside repository root/,
      );

      // 6. Top Guardrail: ~/.chomp/context.json was never created or modified
      const globalAfter = snapshotGlobalContextFile();
      assert.deepEqual(globalAfter, globalBefore);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("auto-discovers Kiro .kiro/specs/<slug>/requirements.md, branches feat/<slug> from plan/<slug> via action 'start', diffs Plan vs Reality, and preserves @spec across graduation", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "chomp-plan-kiro-"));
    const env = cleanGitEnv();

    try {
      initTempGitRepo(tmp);

      // Write a Kiro-style EARS requirements spec document
      const specRel = ".kiro/specs/core-formula-engine/requirements.md";
      mkdirSync(join(tmp, ".kiro/specs/core-formula-engine"), { recursive: true });
      writeFileSync(
        join(tmp, specRel),
        [
          "# Requirements Document",
          "",
          "## Requirement 1: Formula Parsing and Evaluation",
          "1. WHEN a user enters a formula THEN the Formula Engine SHALL parse and evaluate it.",
          "",
        ].join("\n"),
        "utf8",
      );

      // 1. Scaffold plan on `plan/core-formula-engine` via `slug`
      const planRes = await planArchitecture({
        repoPath: tmp,
        action: "scaffold",
        slug: "core-formula-engine",
        packages: [
          {
            path: "packages/formula-engine",
            name: "@acme/formula-engine",
            summary: "Evaluates spreadsheet formulas and dependency DAGs",
          },
        ],
        contracts: [
          {
            packagePath: "packages/formula-engine",
            filePath: "src/index.ts",
            symbolName: "evaluateFormula",
            kind: "function",
            summary: "Parses and evaluates a cell formula string",
            params: [{ name: "expression", type: "string" }],
            returnType: "number",
          },
        ],
      });

      assert.equal(planRes.activeBranch, "plan/core-formula-engine");
      assert.equal(planRes.specPath, specRel);
      assert.equal(planRes.plannedPackages[0]?.planSpecPath, specRel);
      assert.equal(planRes.plannedContracts[0]?.planSpecPath, specRel);

      // Commit the frozen blueprint on `plan/core-formula-engine`
      execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore", env });
      execFileSync("git", ["commit", "-m", "plan: core formula engine blueprint"], {
        cwd: tmp,
        stdio: "ignore",
        env,
      });

      // 2. Start implementation (`feat/core-formula-engine` branched from `plan/core-formula-engine`)
      const startRes = await planArchitecture({
        repoPath: tmp,
        action: "start",
      });
      assert.equal(startRes.activeBranch, "feat/core-formula-engine");
      assert.equal(startRes.planBranch, "plan/core-formula-engine");
      assert.equal(startRes.implementationBranch, "feat/core-formula-engine");
      assert.equal(startRes.specPath, specRel);

      // 3. Implement `evaluateFormula` and graduate it
      writeFileSync(
        join(tmp, "packages/formula-engine/src/index.ts"),
        [
          "/**",
          " * @chomp-planned Parses and evaluates a cell formula string",
          ` * @spec ${specRel}`,
          " */",
          "export function evaluateFormula(expression: string): number {",
          "  const trimmed = expression.replace(/^=/, '').trim();",
          "  return Number(trimmed) || 0;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const gradRes = await planArchitecture({
        repoPath: tmp,
        action: "graduate",
      });
      assert.equal(gradRes.summary.plannedContractCount, 0);
      assert.equal(gradRes.summary.plannedPackageCount, 0);

      // Verify `@chomp-planned` was stripped while `@spec` and `package.json#chomp.spec` remain intact
      const graduatedSrc = readFileSync(
        join(tmp, "packages/formula-engine/src/index.ts"),
        "utf8",
      );
      assert.doesNotMatch(graduatedSrc, /@chomp-planned/);
      assert.match(graduatedSrc, /@spec \.kiro\/specs\/core-formula-engine\/requirements\.md/);

      const graduatedPkg = JSON.parse(
        readFileSync(join(tmp, "packages/formula-engine/package.json"), "utf8"),
      );
      assert.equal(graduatedPkg.chomp?.planned, undefined);
      assert.equal(graduatedPkg.chomp?.spec, specRel);

      execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore", env });
      execFileSync("git", ["commit", "-m", "feat: implement evaluateFormula"], {
        cwd: tmp,
        stdio: "ignore",
        env,
      });

      // 4. Compare Plan (`plan/core-formula-engine`) vs Reality (`feat/core-formula-engine`)
      const planVsReality = await computeGitRefDeltaWithShims(tmp, {
        baseRef: "plan/core-formula-engine",
        targetRef: "feat/core-formula-engine",
      });
      assert.equal(planVsReality.gateStatus, "PASS");
      assert.equal(planVsReality.baseRef, "plan/core-formula-engine");
      assert.equal(planVsReality.targetRef, "feat/core-formula-engine");
      const evalEntry = Object.values(planVsReality.nodes).find((d) =>
        (d.target?.name ?? d.base?.name ?? "").includes("evaluateFormula"),
      );
      assert.ok(evalEntry);
      assert.equal(evalEntry.base?.metadata?.planned, true);
      assert.equal(evalEntry.target?.metadata?.planned, undefined);
      assert.equal(evalEntry.target?.metadata?.planSpecPath, specRel);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles Kiroween planning regressions: non-empty package protection, plan/* branch scoping, planned design-system warnings/refusals, and detached @chomp-planned graduation", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "chomp-plan-kiroween-"));
    const env = cleanGitEnv();

    try {
      initTempGitRepo(tmp);

      // Seed an EXISTING non-empty frontend package (`packages/ui`) with CSS tokens + shared Button atom
      mkdirSync(join(tmp, "packages/ui/src"), { recursive: true });
      writeFileSync(
        join(tmp, "packages/ui/package.json"),
        JSON.stringify(
          {
            name: "@rv/ui",
            version: "0.1.0",
            dependencies: { react: "^19.0.0" },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      writeFileSync(
        join(tmp, "packages/ui/src/styles.css"),
        ":root { --surface-0: #111318; --text-primary: #f5f7fa; }\n",
        "utf8",
      );
      writeFileSync(
        join(tmp, "packages/ui/src/Button.tsx"),
        [
          'import * as React from "react";',
          "export function Button(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {",
          '  return <button className="rv-btn" {...props} />;',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(tmp, "packages/ui/src/index.ts"),
        'export { Button } from "./Button.js";\n',
        "utf8",
      );
      writeFileSync(
        join(tmp, "pnpm-workspace.yaml"),
        'packages:\n  - "packages/*"\n  - "apps/*"\n',
        "utf8",
      );
      const specRel = ".kiro/specs/specimen-palette/requirements.md";
      mkdirSync(join(tmp, ".kiro/specs/specimen-palette"), { recursive: true });
      writeFileSync(join(tmp, specRel), "# Specimen Palette Spec\n", "utf8");

      execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore", env });
      execFileSync("git", ["commit", "-m", "chore: seed existing @rv/ui package"], {
        cwd: tmp,
        stdio: "ignore",
        env,
      });

      // Bug 2: Scaffold onto existing non-empty `packages/ui` AND brand-new greenfield frontend `apps/studio`
      const scaffoldRes = await planArchitecture({
        repoPath: tmp,
        action: "scaffold",
        slug: "specimen-palette",
        packages: [
          {
            path: "packages/ui",
            name: "@rv/ui",
            summary: "Shared UI primitives",
          },
          {
            path: "apps/studio",
            name: "@rv/studio",
            summary: "Greenfield specimen studio app",
            workspaceDependencies: ["@rv/ui"],
          },
        ],
        contracts: [
          {
            packagePath: "packages/ui",
            filePath: "src/TraitPill.tsx",
            symbolName: "TraitPill",
            kind: "component",
            summary: "Displays a color trait badge",
          },
          {
            packagePath: "apps/studio",
            filePath: "src/App.tsx",
            symbolName: "StudioApp",
            kind: "component",
            summary: "Main studio shell",
          },
        ],
      });

      assert.equal(scaffoldRes.activeBranch, "plan/specimen-palette");
      const uiPkgJson = JSON.parse(
        readFileSync(join(tmp, "packages/ui/package.json"), "utf8"),
      );
      const studioPkgJson = JSON.parse(
        readFileSync(join(tmp, "apps/studio/package.json"), "utf8"),
      );
      assert.equal(
        uiPkgJson.chomp?.planned,
        undefined,
        "Existing non-empty @rv/ui must NEVER be stamped with chomp.planned: true",
      );
      assert.equal(uiPkgJson.chomp?.spec, specRel);
      assert.equal(
        studioPkgJson.chomp?.planned,
        true,
        "Brand-new greenfield @rv/studio package gets chomp.planned: true on plan/* branch",
      );

      // Add react dependency to greenfield `apps/studio` so it is a planned frontend package,
      // and verify Bug 1: @rv/ui is still scanned (no dirname('packages/foo') sibling wipeout) AND configWarning names skipped @rv/studio!
      studioPkgJson.dependencies = { ...studioPkgJson.dependencies, react: "^19.0.0" };
      writeFileSync(
        join(tmp, "apps/studio/package.json"),
        JSON.stringify(studioPkgJson, null, 2) + "\n",
        "utf8",
      );
      const planGraph = analyzeTarget(tmp);
      const dsOnPlan = await auditDesignSystem({
        repoPath: tmp,
        graph: planGraph,
        persistOverlays: false,
        autoPinCleanBaseline: false,
      });
      assert.equal(dsOnPlan.summary.cssFilesScanned, 1, "Existing @rv/ui styles.css is still scanned");
      assert.match(dsOnPlan.configWarning ?? "", /@rv\/studio/);

      // Bug 1b: If ALL frontend packages are planned (0 scanned files), setBaseline: true refuses to pin an empty baseline
      // and diffDesignSystem returns NO_BASELINE instead of a false-positive PASS.
      const onlyStudioAudit = await auditDesignSystem({
        repoPath: tmp,
        graph: planGraph,
        persistOverlays: false,
        setBaseline: true,
        baselinePath: ".chomp/test-empty-baseline.json",
        configOverrides: { scope: { packages: ["@rv/studio"] } } as any,
      });
      assert.equal(onlyStudioAudit.baseline.refused, true);
      assert.equal(onlyStudioAudit.baseline.written, false);
      assert.match(onlyStudioAudit.configWarning ?? "", /@rv\/studio/);

      // Even if a pre-existing baseline file exists, diffDesignSystem returns NO_BASELINE when 0 files are scanned due to skipped planned packages
      const fakeBaselinePath = join(tmp, ".chomp/fake-baseline.json");
      writeFileSync(
        fakeBaselinePath,
        JSON.stringify({
          schemaVersion: 1,
          createdAt: new Date().toISOString(),
          pluginVersion: "2.1.0",
          mode: "extract",
          counts: {},
          failingContrast: [],
          totals: {},
        }),
        "utf8",
      );
      const emptyPlannedDiff = await diffDesignSystem({
        repoPath: tmp,
        graph: planGraph,
        baselinePath: ".chomp/fake-baseline.json",
        configOverrides: { scope: { packages: ["@rv/studio"] } } as any,
      });
      assert.equal(emptyPlannedDiff.gateStatus, "NO_BASELINE");
      assert.match(emptyPlannedDiff.configWarning ?? "", /@rv\/studio/);

      execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore", env });
      execFileSync("git", ["commit", "-m", "plan: scaffold trait pill and studio"], {
        cwd: tmp,
        stdio: "ignore",
        env,
      });

      // Bug 3: Switch to `feat/specimen-palette` (`action: "start"`) — even BEFORE `graduate`,
      // `planned` state is strictly scoped to `plan/*` branches and automatically suppressed on `feat/*`!
      const startRes = await planArchitecture({
        repoPath: tmp,
        action: "start",
      });
      assert.equal(startRes.activeBranch, "feat/specimen-palette");

      const featGraphBeforeGrad = analyzeTarget(tmp);
      assert.equal(
        featGraphBeforeGrad.nodes.some((n) => n.metadata?.planned === true),
        false,
        "Non-plan branch feat/specimen-palette must never emit planned: true nodes",
      );
      const studioBoundaryOnFeat = featGraphBeforeGrad.nodes.find((n) =>
        n.name.includes("@rv/studio"),
      );
      assert.equal(studioBoundaryOnFeat?.metadata?.planned, undefined);
      assert.equal(
        studioBoundaryOnFeat?.metadata?.planSpecPath,
        specRel,
        "@spec / chomp.spec metadata persists across feat/* and main",
      );

      // Even when plan/specimen-palette and feat/specimen-palette point to the EXACT SAME commit SHA,
      // Branch Comparison preserves planned: true on plan/* and clears it on feat/*!
      const sameShaDiff = await computeGitRefDeltaWithShims(tmp, {
        baseRef: "plan/specimen-palette",
        targetRef: "feat/specimen-palette",
      });
      const studioInDiff = Object.values(sameShaDiff.nodes).find((d) =>
        (d.target?.name ?? d.base?.name ?? "").includes("StudioApp"),
      );
      assert.ok(studioInDiff);
      assert.equal(studioInDiff.base?.metadata?.planned, true);
      assert.equal(studioInDiff.target?.metadata?.planned, undefined);

      // Bug 6: Agent implements TraitPill.tsx and inserts `import` + `export interface TraitPillProps`
      // BETWEEN the scaffolded `@chomp-planned` JSDoc and `export function TraitPill` (detaching the JSDoc!)
      writeFileSync(
        join(tmp, "packages/ui/src/TraitPill.tsx"),
        [
          "/**",
          " * @chomp-planned Displays a color trait badge",
          ` * @spec ${specRel}`,
          " */",
          'import * as React from "react";',
          "",
          "export interface TraitPillProps {",
          "  label: string;",
          "}",
          "",
          "export function TraitPill({ label }: TraitPillProps): React.ReactElement {",
          '  return <span className="rv-pill">{label}</span>;',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const gradRes = await planArchitecture({
        repoPath: tmp,
        action: "graduate",
      });
      assert.ok(
        gradRes.graduated?.contractsGraduated.some((c) => c.symbolName === "TraitPill"),
        "TraitPill should graduate cleanly on feat/* even with detached @chomp-planned JSDoc",
      );

      const traitPillAfter = readFileSync(
        join(tmp, "packages/ui/src/TraitPill.tsx"),
        "utf8",
      );
      assert.doesNotMatch(
        traitPillAfter,
        /@chomp-planned/,
        "Detached @chomp-planned tag above inserted import/interface must be stripped",
      );
      assert.match(
        traitPillAfter,
        /@spec \.kiro\/specs\/specimen-palette\/requirements\.md/,
        "@spec link inside the detached comment must be preserved",
      );
      assert.match(traitPillAfter, /export interface TraitPillProps/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
