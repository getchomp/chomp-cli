/**
 * @fileoverview Isolated child-process entrypoint for Speed 2 Port Valve hydration
 * (`[PAT-VIS-14]`, `[PAT-DB-03]`).
 *
 * Running TypeScript's `ts.createIncrementalProgram()` + `getSemanticDiagnostics()`
 * inside a short-lived forked child process keeps the `chomp ui` main event loop
 * completely responsive (HTTP polling, SSE `/api/status`, raw-mode hotkeys & `Ctrl+C`),
 * isolates `better-sqlite3` safely across OS process boundaries in WAL mode, and ensures
 * TypeScript's compiler heap is reclaimed by the OS immediately upon completion.
 */

import { existsSync } from 'node:fs';
import { createSQLiteStorage } from '@getchomp/db';
import {
  hydrateRepositoryPortValves,
  type HydratePortValvesResult,
} from './portHydrator.js';

export interface PortHydratorWorkerRequest {
  dbPath: string;
  repoPath?: string;
  force?: boolean;
  cacheDir?: string | false;
}

export interface PortHydratorWorkerResponse {
  ok: boolean;
  result?: HydratePortValvesResult | null;
  error?: string;
}

function sendResponseAndExit(payload: PortHydratorWorkerResponse, exitCode = 0): void {
  if (typeof process.send === 'function') {
    process.send(payload, () => {
      process.exit(exitCode);
    });
    // Fallback in case IPC callback does not fire on an already-closed channel
    setTimeout(() => process.exit(exitCode), 250).unref();
  } else {
    process.exit(exitCode);
  }
}

async function handleRequest(req: PortHydratorWorkerRequest): Promise<void> {
  if (!req?.dbPath || !existsSync(req.dbPath)) {
    sendResponseAndExit({ ok: true, result: null }, 0);
    return;
  }

  const storage = createSQLiteStorage(req.dbPath);
  try {
    const repos = await storage.listRepositories();
    if (repos.length === 0) {
      sendResponseAndExit({ ok: true, result: null }, 0);
      return;
    }
    const repo = repos[0];
    const graph = await storage.getRepresentationGraph(repo.id);
    if (!graph) {
      sendResponseAndExit({ ok: true, result: null }, 0);
      return;
    }
    const effectiveRepoPath = repo.path || req.repoPath;
    if (!effectiveRepoPath) {
      sendResponseAndExit({ ok: true, result: null }, 0);
      return;
    }
    const result = await hydrateRepositoryPortValves({
      repoPath: effectiveRepoPath,
      repoId: repo.id,
      storage,
      graph,
      force: Boolean(req.force),
      ...(req.cacheDir !== undefined ? { cacheDir: req.cacheDir } : {}),
    });
    await storage.close();
    sendResponseAndExit({ ok: true, result }, 0);
  } catch (err: any) {
    try {
      await storage.close();
    } catch {
      // Ignore close errors during failure teardown
    }
    sendResponseAndExit(
      { ok: false, error: err?.message ? String(err.message) : String(err) },
      1,
    );
  }
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('disconnect', () => process.exit(0));

process.once('message', (msg: PortHydratorWorkerRequest) => {
  void handleRequest(msg);
});
