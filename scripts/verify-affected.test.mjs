import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildWorkspaceGraph,
  collectChangedFiles,
  computeAffectedPlan,
  discoverWorkspaces,
  parseCliArgs,
} from "./verify-affected.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function makeSyntheticWorkspaces() {
  return [
    {
      name: "@test/protocol",
      dir: "packages/protocol",
      absDir: "/repo/packages/protocol",
      internalDeps: [],
      scripts: { build: true, typecheck: true, test: true },
    },
    {
      name: "@test/core",
      dir: "packages/core",
      absDir: "/repo/packages/core",
      internalDeps: ["@test/protocol"],
      scripts: { build: true, typecheck: true, test: true },
    },
    {
      name: "@test/channel",
      dir: "packages/channel",
      absDir: "/repo/packages/channel",
      internalDeps: ["@test/protocol"],
      scripts: { build: true, typecheck: true, test: true },
    },
    {
      name: "@test/hub",
      dir: "apps/hub",
      absDir: "/repo/apps/hub",
      internalDeps: ["@test/core", "@test/protocol"],
      scripts: { build: true, typecheck: true, test: true },
    },
    {
      name: "@test/web",
      dir: "apps/web",
      absDir: "/repo/apps/web",
      internalDeps: ["@test/protocol"],
      scripts: { build: true, typecheck: true, test: true },
    },
    {
      name: "@test/desktop",
      dir: "apps/desktop",
      absDir: "/repo/apps/desktop",
      internalDeps: [],
      scripts: { build: false, typecheck: false, test: true },
    },
  ];
}

describe("verify-affected graph & affected planning", () => {
  it("expands transitive reverse dependencies and upstream build closure in topological order", () => {
    const workspaces = makeSyntheticWorkspaces();
    const plan = computeAffectedPlan({
      workspaces,
      changedFiles: ["packages/core/src/state.ts"],
    });

    assert.equal(plan.mode, "affected");
    assert.equal(plan.fullFallback, false);
    assert.deepEqual(plan.directlyAffected, ["@test/core"]);
    // Reverse closure: @test/core -> @test/hub
    assert.deepEqual(plan.affected, ["@test/core", "@test/hub"]);
    // Upstream build closure includes @test/protocol BEFORE @test/core BEFORE @test/hub
    assert.deepEqual(plan.buildOrder, ["@test/protocol", "@test/core", "@test/hub"]);
    assert.deepEqual(plan.typecheckOrder, ["@test/core", "@test/hub"]);
    assert.deepEqual(plan.testOrder, ["@test/core", "@test/hub"]);
    // Untouched sibling/unrelated packages are skipped
    assert.deepEqual(plan.skipped, [
      "@test/desktop",
      "@test/protocol",
      "@test/channel",
      "@test/web",
    ]);
  });

  it("skips all untouched packages when a leaf app changes while building its upstream deps", () => {
    const workspaces = makeSyntheticWorkspaces();
    const plan = computeAffectedPlan({
      workspaces,
      changedFiles: ["apps\\web\\src\\App.tsx"], // Windows backslash normalization
    });

    assert.equal(plan.mode, "affected");
    assert.deepEqual(plan.directlyAffected, ["@test/web"]);
    assert.deepEqual(plan.affected, ["@test/web"]);
    assert.deepEqual(plan.buildOrder, ["@test/protocol", "@test/web"]);
    assert.deepEqual(plan.typecheckOrder, ["@test/web"]);
    assert.deepEqual(plan.testOrder, ["@test/web"]);
    assert.ok(plan.skipped.includes("@test/hub"));
    assert.ok(plan.skipped.includes("@test/core"));
    assert.ok(plan.skipped.includes("@test/channel"));
    assert.ok(plan.skipped.includes("@test/desktop"));
  });

  it("falls back to full workspace verification when root lockfile or workspace config changes", () => {
    const workspaces = makeSyntheticWorkspaces();

    for (const rootFile of [
      "pnpm-lock.yaml",
      "package.json",
      "pnpm-workspace.yaml",
      "tsconfig.json",
      "tsconfig.base.json",
    ]) {
      const plan = computeAffectedPlan({
        workspaces,
        changedFiles: [rootFile, "apps/web/src/main.tsx"],
      });

      assert.equal(plan.mode, "full", `expected full fallback for ${rootFile}`);
      assert.equal(plan.fullFallback, true);
      assert.deepEqual(plan.fullFallbackReasons, [rootFile]);
      assert.equal(plan.affected.length, workspaces.length);
      assert.deepEqual(plan.skipped, []);
      // @test/desktop has build:false/typecheck:false so it should only appear in testOrder
      assert.equal(plan.buildOrder.includes("@test/desktop"), false);
      assert.equal(plan.typecheckOrder.includes("@test/desktop"), false);
      assert.equal(plan.testOrder.includes("@test/desktop"), true);
    }
  });

  it("does not trigger full fallback for docs-only changes and honors --full explicitly", () => {
    const workspaces = makeSyntheticWorkspaces();

    const docsPlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["README.md", "docs/architecture.md"],
    });
    assert.equal(docsPlan.mode, "affected");
    assert.deepEqual(docsPlan.affected, []);
    assert.deepEqual(docsPlan.buildOrder, []);
    assert.deepEqual(docsPlan.testOrder, []);

    const forcedPlan = computeAffectedPlan({
      workspaces,
      changedFiles: [],
      forceFull: true,
    });
    assert.equal(forcedPlan.mode, "full");
    assert.equal(forcedPlan.affected.length, workspaces.length);
  });

  it("parses CLI flags cleanly", () => {
    const parsed = parseCliArgs([
      "--base",
      "origin/main",
      "--dry-run",
      "--json",
      "--full",
      "--max-workers",
      "3",
      "--workspace-concurrency",
      "4",
    ]);
    assert.deepEqual(parsed, {
      base: "origin/main",
      dryRun: true,
      json: true,
      full: true,
      help: false,
      maxWorkers: 3,
      workspaceConcurrency: 4,
    });

    assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown argument/);
  });

  it("collects committed, staged, unstaged, and untracked changes in a real git repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-verify-affected-"));
    try {
      const git = (...args) =>
        execFileSync("git", args, {
          cwd: dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test User");

      mkdirSync(join(dir, "packages/a/src"), { recursive: true });
      mkdirSync(join(dir, "packages/b/src"), { recursive: true });
      mkdirSync(join(dir, "apps/c/src"), { recursive: true });
      mkdirSync(join(dir, "apps/untouched/src"), { recursive: true });

      writeFileSync(
        join(dir, "packages/a/package.json"),
        JSON.stringify({
          name: "@demo/a",
          scripts: { build: "echo build", typecheck: "echo tc", test: "echo test" },
        }),
      );
      writeFileSync(
        join(dir, "packages/b/package.json"),
        JSON.stringify({
          name: "@demo/b",
          dependencies: { "@demo/a": "workspace:*" },
          scripts: { build: "echo build", typecheck: "echo tc", test: "echo test" },
        }),
      );
      writeFileSync(
        join(dir, "apps/c/package.json"),
        JSON.stringify({
          name: "@demo/c",
          dependencies: { "@demo/b": "workspace:*" },
          scripts: { build: "echo build", typecheck: "echo tc", test: "echo test" },
        }),
      );
      writeFileSync(
        join(dir, "apps/untouched/package.json"),
        JSON.stringify({
          name: "@demo/untouched",
          scripts: { build: "echo build", typecheck: "echo tc", test: "echo test" },
        }),
      );
      writeFileSync(join(dir, "packages/a/src/index.ts"), "export const a = 1;\n");
      writeFileSync(join(dir, "packages/b/src/index.ts"), "export const b = 2;\n");

      git("add", ".");
      git("commit", "-m", "chore: initial workspace");
      git("checkout", "-b", "feat/demo");

      // Committed change in packages/b
      writeFileSync(join(dir, "packages/b/src/index.ts"), "export const b = 3;\n");
      git("add", "packages/b/src/index.ts");
      git("commit", "-m", "feat: update b");

      // Staged change
      writeFileSync(join(dir, "packages/b/src/staged.ts"), "export const s = 1;\n");
      git("add", "packages/b/src/staged.ts");

      // Unstaged change
      writeFileSync(join(dir, "packages/b/src/index.ts"), "export const b = 4;\n");

      // Untracked file
      writeFileSync(join(dir, "packages/b/src/untracked.ts"), "export const u = 1;\n");

      const workspaces = discoverWorkspaces(dir);
      const { baseRef, changedFiles } = collectChangedFiles(dir, "main");
      assert.equal(baseRef, "main");
      assert.ok(changedFiles.includes("packages/b/src/index.ts"));
      assert.ok(changedFiles.includes("packages/b/src/staged.ts"));
      assert.ok(changedFiles.includes("packages/b/src/untracked.ts"));

      const plan = computeAffectedPlan({ workspaces, changedFiles });
      assert.deepEqual(plan.directlyAffected, ["@demo/b"]);
      assert.deepEqual(plan.affected, ["@demo/b", "@demo/c"]);
      assert.deepEqual(plan.buildOrder, ["@demo/a", "@demo/b", "@demo/c"]);
      assert.deepEqual(plan.skipped, ["@demo/a", "@demo/untouched"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("discovers the real monorepo DAG in valid topological order and executes --dry-run --json", () => {
    const workspaces = discoverWorkspaces(REPO_ROOT);
    const graph = buildWorkspaceGraph(workspaces);

    assert.ok(workspaces.length >= 15);
    assert.ok(graph.topoIndex.get("@nous/protocol") < graph.topoIndex.get("@nous/core-engine"));
    assert.ok(graph.topoIndex.get("@nous/core-engine") < graph.topoIndex.get("@nous/hub"));
    assert.ok(graph.topoIndex.get("@nous/protocol") < graph.topoIndex.get("@nous/web"));

    const rawOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, "scripts/verify-affected.mjs"), "--dry-run", "--json"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
      },
    );
    const parsed = JSON.parse(rawOut);
    assert.equal(parsed.dryRun, true);
    assert.ok(parsed.mode === "affected" || parsed.mode === "full");
    assert.ok(Array.isArray(parsed.buildOrder));
    assert.ok(Array.isArray(parsed.typecheckOrder));
    assert.ok(Array.isArray(parsed.testOrder));
    assert.ok(Array.isArray(parsed.commands));
  });
});
