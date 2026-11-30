import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { getGitInfo, getGitInfoAsync, getGitInfoFromFs } from "../utils/git.js";
import {
  clearWorkingTreeFingerprintCache,
  computeWorkingTreeFingerprint,
  computeWorkingTreeFingerprintAsync,
} from "./layoutCache.js";

function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "ignore", "ignore"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Chomp Test",
      GIT_AUTHOR_EMAIL: "test@getchomp.dev",
      GIT_COMMITTER_NAME: "Chomp Test",
      GIT_COMMITTER_EMAIL: "test@getchomp.dev",
    },
  });
}

test("computeWorkingTreeFingerprintAsync and getGitInfoAsync match sync outputs without blocking", async () => {
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "chomp-layout-cache-test-")));

  try {
    mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    writeFileSync(join(repoDir, "index.ts"), "export const x = 1;\n", "utf8");
    runGit(repoDir, ["add", "index.ts"]);
    runGit(repoDir, ["commit", "-m", "initial commit"]);

    const syncFpClean = computeWorkingTreeFingerprint(repoDir);
    clearWorkingTreeFingerprintCache(repoDir);

    const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
    loopMonitor.enable();

    const [asyncFp1, asyncFp2, asyncGit] = await Promise.all([
      computeWorkingTreeFingerprintAsync(repoDir, { ttlMs: 2000 }),
      computeWorkingTreeFingerprintAsync(repoDir, { ttlMs: 2000 }),
      getGitInfoAsync(repoDir, { ttlMs: 2000 }),
    ]);

    loopMonitor.disable();

    assert.equal(asyncFp1, syncFpClean);
    assert.equal(asyncFp2, syncFpClean);
    assert.ok(
      loopMonitor.max / 1e6 < 150,
      `Expected low event-loop stall during async git calls, got ${(loopMonitor.max / 1e6).toFixed(1)}ms`,
    );

    const syncGit = getGitInfo(repoDir);
    const fsGit = getGitInfoFromFs(repoDir);
    assert.equal(asyncGit.branchName, "main");
    assert.equal(asyncGit.commitSha, syncGit.commitSha);
    assert.equal(asyncGit.commitMessage, "initial commit");
    assert.equal(fsGit.branchName, "main");
    assert.equal(fsGit.commitSha, syncGit.commitSha);

    // Dirtying a file changes the fingerprint once TTL cache is invalidated
    writeFileSync(join(repoDir, "index.ts"), "export const x = 2;\n", "utf8");
    clearWorkingTreeFingerprintCache(repoDir);
    const syncFpDirty = computeWorkingTreeFingerprint(repoDir);
    const asyncFpDirty = await computeWorkingTreeFingerprintAsync(repoDir, { ttlMs: 0 });
    assert.equal(asyncFpDirty, syncFpDirty);
    assert.notEqual(asyncFpDirty, syncFpClean);
  } finally {
    clearWorkingTreeFingerprintCache(repoDir);
    rmSync(repoDir, { recursive: true, force: true });
  }
});
