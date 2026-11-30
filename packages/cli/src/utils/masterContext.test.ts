import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CORE_EXTRACTOR_VERSION } from "@getchomp/core";
import { renderChompBanner } from "./branding.js";
import { runUninstall } from "../commands/uninstall.js";
import {
  getGitRepoIdentity,
  isLinkedGitWorktree,
  sharesGitRepository,
} from "./git.js";
import {
  clearRemovedChompTarget,
  getCanonicalChompMasterRoot,
  installGlobalChompShims,
  isChompMasterMonorepo,
  readMasterContext,
  resolveDefaultCliTarget,
  resolveGlobalChompBinary,
  setActiveChompTarget,
} from "./masterContext.js";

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

function initMinimalGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  runGit(dir, ["add", "README.md"]);
  runGit(dir, ["commit", "-m", "initial"]);
}

test("worktree identity, global shim protection, and tether target precedence", () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "chomp-worktree-test-")));
  const prevMasterRoot = process.env.CHOMP_MASTER_ROOT;
  const prevGlobalCtx = process.env.CHOMP_GLOBAL_CONTEXT_PATH;
  const prevAllowWtShim = process.env.CHOMP_ALLOW_WORKTREE_SHIM;

  try {
    const primaryMaster = join(sandbox, "chomp-main");
    const worktreeDir = join(sandbox, "chomp-wt-feature");
    const otherLocalRepo = join(sandbox, "other-local-app");
    const tetheredExternal = join(sandbox, "tethered-express");
    const nonRepoDir = join(sandbox, "outside-any-repo");
    const binDir = join(sandbox, "bin");
    const globalCtxPath = join(sandbox, "home-chomp", "context.json");

    initMinimalGitRepo(primaryMaster);
    mkdirSync(join(primaryMaster, "packages/cli/src"), { recursive: true });
    writeFileSync(join(primaryMaster, "packages/cli/src/index.ts"), "// cli entry\n", "utf8");
    runGit(primaryMaster, ["add", "."]);
    runGit(primaryMaster, ["commit", "-m", "add cli entry"]);
    runGit(primaryMaster, ["worktree", "add", "-b", "feature-x", worktreeDir]);

    initMinimalGitRepo(otherLocalRepo);
    initMinimalGitRepo(tetheredExternal);
    mkdirSync(nonRepoDir, { recursive: true });

    // 1. Git identity distinguishes primary checkout vs linked worktree and shares commonDir
    const primaryId = getGitRepoIdentity(primaryMaster);
    const worktreeId = getGitRepoIdentity(worktreeDir);
    assert.ok(primaryId, "Expected identity for primary checkout");
    assert.ok(worktreeId, "Expected identity for linked worktree");
    assert.equal(primaryId.isLinkedWorktree, false);
    assert.equal(worktreeId.isLinkedWorktree, true);
    assert.equal(primaryId.commonDir, worktreeId.commonDir);
    assert.equal(worktreeId.primaryRepoRoot, primaryMaster);
    assert.equal(isLinkedGitWorktree(primaryMaster), false);
    assert.equal(isLinkedGitWorktree(worktreeDir), true);
    assert.equal(sharesGitRepository(primaryMaster, worktreeDir), true);
    assert.equal(sharesGitRepository(primaryMaster, otherLocalRepo), false);

    // 2. Canonical master root & global shims resolve linked worktree back to primary checkout
    delete process.env.CHOMP_ALLOW_WORKTREE_SHIM;
    process.env.CHOMP_MASTER_ROOT = worktreeDir;
    process.env.CHOMP_GLOBAL_CONTEXT_PATH = globalCtxPath;

    assert.equal(getCanonicalChompMasterRoot(worktreeDir), primaryMaster);
    const shimRes = installGlobalChompShims(binDir);
    assert.equal(shimRes.targetMasterRoot, primaryMaster);
    const shimContent = readFileSync(shimRes.chompShimPath, "utf8");
    assert.ok(
      shimContent.includes(`CHOMP_MASTER_ROOT="${primaryMaster}"`),
      `Expected shim to target primary checkout, got:\n${shimContent}`,
    );
    assert.ok(
      !shimContent.includes(worktreeDir),
      "Global shim must never point at ephemeral linked worktree",
    );

    // 2b. If a linked worktree cannot map to a primary CLI checkout, do not overwrite an existing shim
    const unresolvableMain = join(sandbox, "no-cli-main");
    const unresolvableWt = join(sandbox, "no-cli-wt");
    initMinimalGitRepo(unresolvableMain);
    runGit(unresolvableMain, ["worktree", "add", "-b", "wt-branch", unresolvableWt]);
    process.env.CHOMP_MASTER_ROOT = unresolvableWt;
    const skippedRes = installGlobalChompShims(binDir);
    assert.equal(skippedRes.skippedWorktreeOverwrite, true);
    assert.equal(readFileSync(shimRes.chompShimPath, "utf8"), shimContent);

    // Restore master root to primaryMaster for target resolution tests
    process.env.CHOMP_MASTER_ROOT = primaryMaster;

    // 3. Passive setActiveChompTarget on a linked worktree must NOT mutate global context
    setActiveChompTarget(primaryMaster);
    assert.equal(readMasterContext()?.activeRepoPath, primaryMaster);
    setActiveChompTarget(worktreeDir);
    assert.equal(
      readMasterContext()?.activeRepoPath,
      primaryMaster,
      "Passive setActiveChompTarget from linked worktree must leave global context untouched",
    );

    // 4. Even if global context explicitly points at a linked worktree, running `chomp ui`
    //    from primary checkout `main` must stay on `main` (never open the worktree!)
    setActiveChompTarget(worktreeDir, { allowWorktree: true });
    assert.equal(readMasterContext()?.activeRepoPath, worktreeDir);

    const fromMain = resolveDefaultCliTarget(undefined, primaryMaster, true);
    assert.equal(fromMain.targetPath, primaryMaster);
    assert.equal(fromMain.mode, "local");

    const fromWorktree = resolveDefaultCliTarget(undefined, worktreeDir, true);
    assert.equal(fromWorktree.targetPath, worktreeDir);
    assert.equal(fromWorktree.mode, "worktree");

    // 5. Running `chomp ui` inside a different initialized local repo stays on that local repo
    const fromOtherLocal = resolveDefaultCliTarget(undefined, otherLocalRepo, true);
    assert.equal(fromOtherLocal.targetPath, otherLocalRepo);
    assert.equal(fromOtherLocal.mode, "local");

    // 6. Master Tether (`[PAT-CLI-14]`): when tethered to an external repo (e.g. `express`),
    //    running bare `chomp ui` from the primary master repo or outside any repo follows the tether
    setActiveChompTarget(tetheredExternal);
    const tetheredFromMaster = resolveDefaultCliTarget(undefined, primaryMaster, true);
    assert.equal(tetheredFromMaster.targetPath, tetheredExternal);
    assert.equal(tetheredFromMaster.mode, "tethered");

    const tetheredFromOutside = resolveDefaultCliTarget(undefined, nonRepoDir, true);
    assert.equal(tetheredFromOutside.targetPath, tetheredExternal);
    assert.equal(tetheredFromOutside.mode, "tethered");

    // Linked worktree STILL stays on itself even when an external repo is tethered
    const fromWorktreeWithTether = resolveDefaultCliTarget(undefined, worktreeDir, true);
    assert.equal(fromWorktreeWithTether.targetPath, worktreeDir);
    assert.equal(fromWorktreeWithTether.mode, "worktree");

    // Explicit `chomp` / `master` argument resolves to primary master checkout even from a worktree
    process.env.CHOMP_MASTER_ROOT = worktreeDir;
    const explicitMaster = resolveDefaultCliTarget("chomp", worktreeDir, true);
    assert.equal(explicitMaster.targetPath, resolve(primaryMaster));
    assert.equal(explicitMaster.explicit, true);

    // 7. Published NPM mode (`!isChompMasterMonorepo`): never overwrites ~/.local/bin/chomp with a broken tsx shim,
    //    and resolveGlobalChompBinary ignores ephemeral `_npx` / `node_modules/.bin` paths while finding real global bins.
    const fakeNpmRoot = join(sandbox, "fake-npm-global", "lib", "node_modules");
    mkdirSync(fakeNpmRoot, { recursive: true });
    assert.equal(isChompMasterMonorepo(primaryMaster), true);
    assert.equal(isChompMasterMonorepo(fakeNpmRoot), false);

    const npmBinDir = join(sandbox, "npm-global-bin");
    const npxCacheBinDir = join(sandbox, "_npx", "abc123", "node_modules", ".bin");
    mkdirSync(npmBinDir, { recursive: true });
    mkdirSync(npxCacheBinDir, { recursive: true });
    const fakeGlobalChomp = join(npmBinDir, "chomp");
    const fakeNpxChomp = join(npxCacheBinDir, "chomp");
    writeFileSync(fakeGlobalChomp, "#!/usr/bin/env node\n", "utf8");
    writeFileSync(fakeNpxChomp, "#!/usr/bin/env node\n", "utf8");

    const isolatedHome = join(sandbox, "isolated-home");
    mkdirSync(isolatedHome, { recursive: true });
    assert.equal(
      resolveGlobalChompBinary({ PATH: `${npxCacheBinDir}:${npmBinDir}` }, isolatedHome),
      fakeGlobalChomp,
    );
    assert.equal(
      resolveGlobalChompBinary({ PATH: npxCacheBinDir }, isolatedHome),
      null,
    );

    const emptyShimDir = join(sandbox, "empty-shim-dir");
    process.env.CHOMP_MASTER_ROOT = fakeNpmRoot;
    installGlobalChompShims(emptyShimDir);
    assert.equal(
      isChompMasterMonorepo(fakeNpmRoot),
      false,
      "Published NPM layout must not write monorepo tsx shims",
    );

    // 8. Banner version matches CORE_EXTRACTOR_VERSION, and NPM-mode uninstall deletes empty .gitignore
    //    and clears global context without persisting _npx/.../node_modules paths.
    assert.ok(renderChompBanner().includes(`v${CORE_EXTRACTOR_VERSION}`));

    const ejectCtxPath = join(sandbox, "standalone-npm-context.json");
    process.env.CHOMP_GLOBAL_CONTEXT_PATH = ejectCtxPath;

    const ejectRepo = join(sandbox, "eject-repo");
    mkdirSync(join(ejectRepo, ".chomp"), { recursive: true });
    writeFileSync(
      join(ejectRepo, ".gitignore"),
      "# --- BEGIN CHOMP IGNORE ---\n.chomp/\n# --- END CHOMP IGNORE ---\n",
      "utf8",
    );
    setActiveChompTarget(ejectRepo, { allowWorktree: true });
    assert.equal(readMasterContext()?.activeRepoPath, resolve(ejectRepo));

    runUninstall(ejectRepo, { quiet: true });
    assert.equal(existsSync(join(ejectRepo, ".gitignore")), false);
    assert.equal(readMasterContext(), null);
    assert.deepEqual(clearRemovedChompTarget(ejectRepo), {
      switchedTo: null,
      cleared: false,
    });
  } finally {
    if (prevMasterRoot === undefined) delete process.env.CHOMP_MASTER_ROOT;
    else process.env.CHOMP_MASTER_ROOT = prevMasterRoot;

    if (prevGlobalCtx === undefined) delete process.env.CHOMP_GLOBAL_CONTEXT_PATH;
    else process.env.CHOMP_GLOBAL_CONTEXT_PATH = prevGlobalCtx;

    if (prevAllowWtShim === undefined) delete process.env.CHOMP_ALLOW_WORKTREE_SHIM;
    else process.env.CHOMP_ALLOW_WORKTREE_SHIM = prevAllowWtShim;

    rmSync(sandbox, { recursive: true, force: true });
  }
});
