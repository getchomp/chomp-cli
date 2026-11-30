import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { analyzeTarget } from "@getchomp/core";
import { createSQLiteStorage } from "@getchomp/db";
import {
  CHOMP_PORTS_LAYER,
  CHOMP_PORTS_SOURCE,
  filterExecArgvForChild,
  runPortHydrationInChildProcess,
} from "./portHydrator.js";

const PORT_VALVES_FIXTURE = resolve(
  fileURLToPath(
    new URL("../../../../fixtures/test-repos/port-valves", import.meta.url),
  ),
);

test("filterExecArgvForChild preserves loader flags and strips test/eval/inspect flags", () => {
  const filtered = filterExecArgvForChild([
    "--require",
    "/path/to/preflight.cjs",
    "--import",
    "file:///path/to/loader.mjs",
    "--test",
    "--test-name-pattern=foo",
    "--eval",
    "console.log(1)",
    "--inspect-brk=9229",
    "--no-warnings",
    "--max-old-space-size=4096",
  ]);
  assert.deepEqual(filtered, [
    "--require",
    "/path/to/preflight.cjs",
    "--import",
    "file:///path/to/loader.mjs",
    "--no-warnings",
    "--max-old-space-size=4096",
  ]);
});

test("runPortHydrationInChildProcess hydrates L1_PORTS off the main thread without stalling the event loop", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "chomp-port-worker-test-"));
  const dbPath = join(tempDir, "graph.db");

  try {
    const repoId = "port_valves";
    const rawGraph = analyzeTarget(PORT_VALVES_FIXTURE, "1.1.0");
    const storage = createSQLiteStorage(dbPath);
    await storage.saveRepresentationGraph(
      { id: repoId, name: "port-valves", path: PORT_VALVES_FIXTURE },
      rawGraph,
    );
    await storage.close();

    const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
    loopMonitor.enable();

    // Sample timer responsiveness on the main event loop while the child compiles TypeScript
    let ticks = 0;
    const tickTimer = setInterval(() => {
      ticks++;
    }, 20);

    const handle = runPortHydrationInChildProcess({
      dbPath,
      repoPath: PORT_VALVES_FIXTURE,
      cacheDir: false,
      timeoutMs: 30_000,
    });
    const result = await handle.promise;

    clearInterval(tickTimer);
    loopMonitor.disable();

    assert.ok(result, "Expected non-null HydratePortValvesResult from child worker");
    assert.ok(
      result.hydratedCount >= 4,
      `Expected >=4 hydrated contracts, got ${result.hydratedCount}`,
    );
    assert.ok(
      result.diagnosticCount >= 1,
      `Expected >=1 boundary port diagnostic, got ${result.diagnosticCount}`,
    );

    const maxLagMs = loopMonitor.max / 1e6;
    assert.ok(
      maxLagMs < 150,
      `Expected main-thread event-loop max stall <150ms during child hydration, got ${maxLagMs.toFixed(1)}ms`,
    );
    assert.ok(ticks >= 1, `Expected main-thread timers to keep firing during child hydration (ticks=${ticks})`);

    // Verify L1_PORTS overlays were persisted cleanly to SQLite across process boundary
    const verifyStorage = createSQLiteStorage(dbPath);
    try {
      const overlays = await verifyStorage.getEntityOverlays(repoId, {
        layer: CHOMP_PORTS_LAYER,
        source: CHOMP_PORTS_SOURCE,
      });
      assert.equal(overlays.length, result.hydratedCount);
    } finally {
      await verifyStorage.close();
    }

    // Verify cancellation resolves promptly with null
    const cancelStart = Date.now();
    const cancelHandle = runPortHydrationInChildProcess({
      dbPath,
      repoPath: PORT_VALVES_FIXTURE,
      force: true,
      cacheDir: false,
    });
    cancelHandle.cancel();
    const cancelledResult = await cancelHandle.promise;
    assert.equal(cancelledResult, null);
    assert.ok(
      Date.now() - cancelStart < 1000,
      "Expected cancel() to settle immediately",
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
