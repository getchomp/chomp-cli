import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runExport } from "../../commands/export.js";
import {
  loadStoriesManifestFromRepo,
  saveStoriesManifestToRepo,
} from "./storiesRoutes.js";

describe("Guided Flows storiesRoutes & chomp export static snapshot inclusion", () => {
  it("defaults writes to .chomp/stories.json and merges optional chomp.stories.json with local precedence", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chomp-stories-cli-"));
    try {
      saveStoriesManifestToRepo(
        tempDir,
        {
          schemaVersion: 1,
          repositoryUrl: "https://github.com/acme/repo",
          featuredFlowId: "core-flow",
          flows: [
            {
              id: "core-flow",
              title: "Committed Core Flow",
              summary: "Secondary committed flow.",
              steps: [{ nodeId: "node-a" }],
            },
            {
              id: "repo-only",
              title: "Committed Team Flow",
              summary: "Preserved alongside local flows.",
              steps: [{ nodeId: "node-c" }],
            },
          ],
        },
        "repo",
      );

      // Omitting scope defaults to git-ignored .chomp/stories.json
      const saved = saveStoriesManifestToRepo(tempDir, {
        schemaVersion: 1,
        flows: [
          {
            id: "core-flow",
            title: "Local Override Core Flow",
            summary: "Local .chomp/stories.json takes precedence on duplicate ID.",
            steps: [{ nodeId: "node-z" }],
          },
          {
            id: "local-extra",
            title: "Local Extra Flow",
            summary: "Stored in .chomp/stories.json by default.",
            steps: [{ nodeId: "node-b" }],
          },
        ],
      });
      assert.equal(saved.flows.length, 2);
      assert.ok(existsSync(join(tempDir, ".chomp", "stories.json")));
      const localOnDisk = JSON.parse(
        readFileSync(join(tempDir, ".chomp", "stories.json"), "utf-8"),
      );
      assert.equal(localOnDisk.flows[0].title, "Local Override Core Flow");

      const merged = loadStoriesManifestFromRepo(tempDir);
      assert.ok(merged);
      assert.equal(merged.repositoryUrl, "https://github.com/acme/repo");
      assert.equal(merged.featuredFlowId, "core-flow");
      assert.equal(merged.flows.length, 3);
      assert.equal(merged.flows[0].title, "Local Override Core Flow");
      assert.equal(merged.flows[1].id, "local-extra");
      assert.equal(merged.flows[2].id, "repo-only");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("bundles .chomp/stories.json and repositoryUrl into chomp export snapshot artifacts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chomp-export-stories-"));
    const repoDir = join(tempDir, "sample-repo");
    const outDir = join(tempDir, "dist-export");
    try {
      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(
        join(repoDir, "package.json"),
        JSON.stringify({ name: "sample-repo", version: "1.0.0" }, null, 2),
        "utf-8",
      );
      writeFileSync(
        join(repoDir, "src", "index.ts"),
        `export function startApp() { return runTask(); }\nexport function runTask() { return "ok"; }\n`,
        "utf-8",
      );
      saveStoriesManifestToRepo(repoDir, {
        schemaVersion: 1,
        repositoryUrl: "https://github.com/acme/sample-repo",
        featuredFlowId: "boot-sequence",
        flows: [
          {
            id: "boot-sequence",
            title: "App Boot Sequence",
            summary: "Walks from startApp to runTask.",
            steps: [
              {
                id: "start",
                selector: {
                  symbolName: "startApp",
                  filePath: "src/index.ts",
                },
                narrative: "Application entry point.",
              },
              {
                id: "task",
                selector: {
                  symbolName: "runTask",
                  filePath: "src/index.ts",
                },
                narrative: "Executes core task.",
              },
            ],
          },
        ],
      });
      assert.ok(existsSync(join(repoDir, ".chomp", "stories.json")));
      assert.equal(existsSync(join(repoDir, "chomp.stories.json")), false);

      const exported = await runExport(repoDir, {
        out: outDir,
        quiet: true,
      });

      assert.ok(existsSync(exported.snapshotJsonPath));
      assert.ok(existsSync(exported.snapshotJsPath));
      assert.ok(existsSync(join(outDir, "api", "stories.json")));

      const snapJson = JSON.parse(readFileSync(exported.snapshotJsonPath, "utf-8"));
      assert.equal(snapJson.repositoryUrl, "https://github.com/acme/sample-repo");
      assert.equal(snapJson.stories?.featuredFlowId, "boot-sequence");
      assert.equal(snapJson.stories?.flows?.length, 1);
      assert.equal(snapJson.stories?.flows?.[0]?.id, "boot-sequence");

      const storiesApiJson = JSON.parse(
        readFileSync(join(outDir, "api", "stories.json"), "utf-8"),
      );
      assert.equal(storiesApiJson.flows.length, 1);
      assert.equal(storiesApiJson.repositoryUrl, "https://github.com/acme/sample-repo");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
