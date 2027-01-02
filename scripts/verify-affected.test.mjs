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
      "--head",
      "HEAD~1",
      "--committed-only",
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
      head: "HEAD~1",
      committedOnly: true,
      dryRun: true,
      json: true,
      full: true,
      help: false,
      maxWorkers: 3,
      workspaceConcurrency: 4,
    });

    const equalsParsed = parseCliArgs(["--base=main", "--head=abc1234"]);
    assert.equal(equalsParsed.base, "main");
    assert.equal(equalsParsed.head, "abc1234");
    assert.equal(equalsParsed.committedOnly, false);

    assert.throws(() => parseCliArgs(["--head"]), /Missing value for --head/);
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
      const { baseRef, headRef, committedOnly, changedFiles } = collectChangedFiles(dir, "main");
      assert.equal(baseRef, "main");
      assert.equal(headRef, "HEAD");
      assert.equal(committedOnly, false);
      assert.ok(changedFiles.includes("packages/b/src/index.ts"));
      assert.ok(changedFiles.includes("packages/b/src/staged.ts"));
      assert.ok(changedFiles.includes("packages/b/src/untracked.ts"));

      // --committed-only ignores staged, unstaged, and untracked files
      const committedRes = collectChangedFiles(dir, "main", {
        headRef: "HEAD",
        committedOnly: true,
      });
      assert.equal(committedRes.committedOnly, true);
      assert.deepEqual(committedRes.changedFiles, ["packages/b/src/index.ts"]);

      // Fail-closed when committedOnly refs do not exist
      assert.throws(
        () =>
          collectChangedFiles(dir, "nonexistent-base-ref", {
            headRef: "nonexistent-head-ref",
            committedOnly: true,
          }),
        /Failed to compute committed git diff/,
      );

      const plan = computeAffectedPlan({ workspaces, changedFiles });
      assert.deepEqual(plan.directlyAffected, ["@demo/b"]);
      assert.deepEqual(plan.affected, ["@demo/b", "@demo/c"]);
      assert.deepEqual(plan.buildOrder, ["@demo/a", "@demo/b", "@demo/c"]);
      assert.deepEqual(plan.skipped, ["@demo/a", "@demo/untouched"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("plans CI shards accurately on real monorepo workspaces across PR shapes", () => {
    const workspaces = discoverWorkspaces(REPO_ROOT);

    // 1. Web-only PR -> only verify-ubuntu-apps runs (@nous/web + web bundle budget)
    const webOnly = computeAffectedPlan({
      workspaces,
      changedFiles: ["apps/web/src/App.tsx", "apps/web/src/styles/stage-composer-craft3.css"],
    });
    assert.equal(webOnly.mode, "affected");
    assert.deepEqual(webOnly.affected, ["@nous/web"]);
    assert.equal(webOnly.ciShards.runBuild, true);
    assert.ok(webOnly.ciShards.buildOrder.includes("@nous/web"));
    // Implicit Playwright fixture build dep ensures apps/hub/dist exists without expanding test scope
    assert.ok(webOnly.ciShards.buildOrder.includes("@nous/hub"));
    assert.equal(webOnly.ciShards.buildOrder.includes("@nous/cli"), false);
    assert.equal(webOnly.ciShards.buildOrder.includes("@nous/node-agent"), false);
    assert.equal(webOnly.ciShards.packages.run, false);
    assert.equal(webOnly.ciShards.nodeAgent.run, false);
    assert.equal(webOnly.ciShards.apps.run, true);
    assert.deepEqual(webOnly.ciShards.apps.typecheckOrder, ["@nous/web"]);
    assert.deepEqual(webOnly.ciShards.apps.testOrder, ["@nous/web"]);
    assert.equal(webOnly.ciShards.apps.typecheckFilters, "--filter @nous/web");
    assert.equal(webOnly.ciShards.apps.testFilters, "--filter @nous/web");
    assert.equal(webOnly.ciShards.apps.runWebBundleBudget, true);

    // 2. Web + iOS PR -> identical fast @nous/web-only Linux TS plan (touchedIos detected; macOS Swift stays off on routine PRs)
    const webIos = computeAffectedPlan({
      workspaces,
      changedFiles: [
        "apps/web/src/components/ConversationStage.tsx",
        "apps/ios/NousApp/Views/SideChatSheetView.swift",
      ],
    });
    assert.equal(webIos.mode, "affected");
    assert.deepEqual(webIos.affected, ["@nous/web"]);
    assert.equal(webIos.touchedIos, true);
    assert.equal(webIos.touchedMacosCua, false);
    assert.equal(webIos.runMacosSwift, false);
    assert.equal(webIos.ciShards.touchedIos, true);
    assert.equal(webIos.ciShards.touchedMacosCua, false);
    assert.equal(webIos.ciShards.runMacosSwift, false);
    assert.equal(webIos.ciShards.packages.run, false);
    assert.equal(webIos.ciShards.nodeAgent.run, false);
    assert.equal(webIos.ciShards.apps.run, true);
    assert.equal(webIos.ciShards.apps.runWebBundleBudget, true);

    // 3. Pure iOS / native macOS Swift / docs / skills / native Rust PR -> empty TS plan, all 3 TS shards skipped (macOS Swift never auto-enabled on routine PRs)
    for (const { files, touchedIos, touchedMacosCua, runMacosSwift } of [
      {
        files: ["apps/ios/NousApp/Views/SideChatSheetView.swift"],
        touchedIos: true,
        touchedMacosCua: false,
        runMacosSwift: false,
      },
      {
        files: ["native/nous-cua-macos/Sources/NousCuaMacos/main.swift"],
        touchedIos: false,
        touchedMacosCua: true,
        runMacosSwift: false,
      },
      {
        files: ["README.md", "docs/architecture.md"],
        touchedIos: false,
        touchedMacosCua: false,
        runMacosSwift: false,
      },
      {
        files: ["skills/nous/SKILL.md"],
        touchedIos: false,
        touchedMacosCua: false,
        runMacosSwift: false,
      },
      {
        files: ["native/nous-cua-linux/src/main.rs"],
        touchedIos: false,
        touchedMacosCua: false,
        runMacosSwift: false,
      },
    ]) {
      const emptyPlan = computeAffectedPlan({
        workspaces,
        changedFiles: files,
      });
      assert.equal(emptyPlan.mode, "affected");
      assert.deepEqual(emptyPlan.buildOrder, []);
      assert.deepEqual(emptyPlan.typecheckOrder, []);
      assert.deepEqual(emptyPlan.testOrder, []);
      assert.equal(emptyPlan.ciShards.runBuild, false);
      assert.equal(emptyPlan.ciShards.buildFilters, "");
      assert.equal(emptyPlan.ciShards.packages.run, false);
      assert.equal(emptyPlan.ciShards.apps.run, false);
      assert.equal(emptyPlan.ciShards.apps.runWebBundleBudget, false);
      assert.equal(emptyPlan.ciShards.nodeAgent.run, false);
      assert.equal(emptyPlan.touchedIos, touchedIos);
      assert.equal(emptyPlan.touchedMacosCua, touchedMacosCua);
      assert.equal(emptyPlan.runMacosSwift, runMacosSwift);
      assert.equal(emptyPlan.ciShards.touchedIos, touchedIos);
      assert.equal(emptyPlan.ciShards.touchedMacosCua, touchedMacosCua);
      assert.equal(emptyPlan.ciShards.runMacosSwift, runMacosSwift);
    }

    // 3b. Shared native/nous-cua-core/** changes trigger core + Linux + Windows CUA Rust lanes
    const cuaCorePlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["native/nous-cua-core/src/stdio.rs"],
    });
    assert.equal(cuaCorePlan.mode, "affected");
    assert.equal(cuaCorePlan.touchedCuaCore, true);
    assert.equal(cuaCorePlan.runCuaCoreRust, true);
    assert.equal(cuaCorePlan.runLinuxCuaRust, true);
    assert.equal(cuaCorePlan.runWinCuaRust, true);
    assert.equal(cuaCorePlan.runMacosSwift, false);
    assert.equal(cuaCorePlan.ciShards.touchedCuaCore, true);
    assert.equal(cuaCorePlan.ciShards.runCuaCoreRust, true);
    assert.equal(cuaCorePlan.ciShards.runLinuxCuaRust, true);
    assert.equal(cuaCorePlan.ciShards.runWinCuaRust, true);
    assert.equal(cuaCorePlan.ciShards.runBuild, false);

    // 4. Shared layer PR (packages/protocol) -> reverse closure activates all 3 shards
    const sharedPlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["packages/protocol/src/federation.ts"],
    });
    assert.equal(sharedPlan.mode, "affected");
    assert.equal(sharedPlan.ciShards.runBuild, true);
    assert.equal(sharedPlan.ciShards.packages.run, true);
    assert.equal(sharedPlan.ciShards.apps.run, true);
    assert.equal(sharedPlan.ciShards.nodeAgent.run, true);
    assert.ok(sharedPlan.ciShards.packages.testOrder.includes("@nous/protocol"));
    assert.ok(sharedPlan.ciShards.packages.testOrder.includes("@nous/cli"));
    assert.equal(sharedPlan.ciShards.packages.testOrder.includes("@nous/hub"), false);
    assert.equal(sharedPlan.ciShards.packages.testOrder.includes("@nous/node-agent"), false);
    assert.deepEqual(sharedPlan.ciShards.apps.testOrder, ["@nous/hub", "@nous/web"]);
    assert.equal(sharedPlan.ciShards.apps.runWebBundleBudget, true);
    assert.deepEqual(sharedPlan.ciShards.nodeAgent.testOrder, ["@nous/node-agent"]);

    // 5. .github/workflows/ci.yml triggers full fallback across all 3 shards + script tests
    const ciWorkflowPlan = computeAffectedPlan({
      workspaces,
      changedFiles: [".github/workflows/ci.yml"],
    });
    assert.equal(ciWorkflowPlan.mode, "full");
    assert.equal(ciWorkflowPlan.fullFallback, true);
    assert.deepEqual(ciWorkflowPlan.fullFallbackReasons, [".github/workflows/ci.yml"]);
    assert.equal(ciWorkflowPlan.ciShards.runBuild, true);
    assert.equal(ciWorkflowPlan.ciShards.packages.run, true);
    assert.equal(ciWorkflowPlan.ciShards.apps.run, true);
    assert.equal(ciWorkflowPlan.ciShards.apps.runWebBundleBudget, true);
    assert.equal(ciWorkflowPlan.ciShards.nodeAgent.run, true);
    assert.deepEqual(ciWorkflowPlan.ciShards.apps.testOrder, ["@nous/hub", "@nous/web"]);
    assert.deepEqual(ciWorkflowPlan.ciShards.nodeAgent.testOrder, ["@nous/node-agent"]);
    assert.deepEqual(ciWorkflowPlan.scriptTests, [
      "scripts/run-workspace-tests-collect-all.test.mjs",
      "scripts/verify-affected.test.mjs",
    ]);

    // 6. Script triggers: verify-affected, check-web-bundle-budget, cli-conformance
    const verifyScriptPlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["scripts/verify-affected.mjs"],
    });
    assert.equal(verifyScriptPlan.mode, "affected");
    assert.equal(verifyScriptPlan.ciShards.runBuild, false);
    assert.equal(verifyScriptPlan.ciShards.packages.run, true);
    assert.deepEqual(verifyScriptPlan.ciShards.packages.scriptTests, [
      "scripts/verify-affected.test.mjs",
    ]);
    assert.equal(verifyScriptPlan.ciShards.apps.run, false);
    assert.equal(verifyScriptPlan.ciShards.nodeAgent.run, false);

    const budgetScriptPlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["scripts/check-web-bundle-budget.mjs"],
    });
    assert.equal(budgetScriptPlan.mode, "affected");
    assert.deepEqual(budgetScriptPlan.directlyAffected, ["@nous/web"]);
    assert.equal(budgetScriptPlan.ciShards.runBuild, true);
    assert.equal(budgetScriptPlan.ciShards.apps.run, true);
    assert.equal(budgetScriptPlan.ciShards.apps.runWebBundleBudget, true);
    assert.equal(budgetScriptPlan.ciShards.packages.run, false);
    assert.equal(budgetScriptPlan.ciShards.nodeAgent.run, false);

    for (const cliConfFile of [
      "scripts/cli-conformance.mjs",
      "scripts/cli-conformance-lib.mjs",
      "scripts/cli-conformance.test.mjs",
    ]) {
      const cliConfPlan = computeAffectedPlan({
        workspaces,
        changedFiles: [cliConfFile],
      });
      assert.equal(cliConfPlan.mode, "affected");
      assert.deepEqual(cliConfPlan.directlyAffected, ["@nous/cli"]);
      assert.deepEqual(cliConfPlan.scriptTests, ["scripts/cli-conformance.test.mjs"]);
      assert.equal(cliConfPlan.ciShards.runBuild, true);
      assert.ok(cliConfPlan.ciShards.buildOrder.includes("@nous/cli"));
      assert.ok(cliConfPlan.ciShards.buildOrder.includes("@nous/hub"));
      assert.ok(cliConfPlan.ciShards.buildOrder.includes("@nous/node-agent"));
      assert.equal(cliConfPlan.ciShards.packages.run, true);
      assert.deepEqual(cliConfPlan.ciShards.packages.testOrder, ["@nous/cli"]);
      assert.equal(cliConfPlan.ciShards.apps.run, false);
      assert.equal(cliConfPlan.ciShards.nodeAgent.run, false);
    }

    // 7. spikes/** changes trigger @nous/provider-acp, @nous/node-agent, @nous/node-runtimes
    const spikesPlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["spikes/src/acp-proto.ts"],
    });
    assert.equal(spikesPlan.mode, "affected");
    assert.ok(spikesPlan.directlyAffected.includes("@nous/provider-acp"));
    assert.ok(spikesPlan.directlyAffected.includes("@nous/node-agent"));
    assert.ok(spikesPlan.directlyAffected.includes("@nous/node-runtimes"));
    assert.ok(spikesPlan.buildOrder.includes("@nous/provider-pi-acp"));
    assert.equal(spikesPlan.ciShards.runBuild, true);
    assert.equal(spikesPlan.ciShards.packages.run, true);
    assert.equal(spikesPlan.ciShards.nodeAgent.run, true);

    // 8. Implicit build dependency on @nous/provider-pi-acp for its runtime consumers
    for (const [changedFile, expectedConsumer] of [
      ["packages/provider-acp/src/types.ts", "@nous/provider-acp"],
      ["packages/node-runtimes/src/index.ts", "@nous/node-runtimes"],
      ["apps/node-agent/src/index.ts", "@nous/node-agent"],
      ["apps/cli/src/index.ts", "@nous/cli"],
    ]) {
      const piDepPlan = computeAffectedPlan({
        workspaces,
        changedFiles: [changedFile],
      });
      assert.ok(
        piDepPlan.affected.includes(expectedConsumer),
        `expected ${expectedConsumer} in affected for ${changedFile}`,
      );
      assert.ok(
        piDepPlan.buildOrder.includes("@nous/provider-pi-acp"),
        `expected @nous/provider-pi-acp in buildOrder for ${changedFile}`,
      );
    }

    // 9. ACP permission / sessions route paths trigger scripts/cli-conformance.test.mjs
    //    and ensure its dynamically imported dist artifacts are in buildOrder
    for (const confTriggerFile of [
      "apps/node-agent/src/acp-permission-policy.ts",
      "packages/provider-acp/src/acp-adapter.ts",
      "packages/provider-acp/src/launchers.ts",
      "apps/hub/src/routes/sessions.ts",
    ]) {
      const plan = computeAffectedPlan({
        workspaces,
        changedFiles: [confTriggerFile],
      });
      assert.equal(plan.mode, "affected");
      assert.ok(
        plan.scriptTests.includes("scripts/cli-conformance.test.mjs"),
        `expected scripts/cli-conformance.test.mjs for ${confTriggerFile}`,
      );
      assert.equal(plan.ciShards.packages.run, true);
      for (const reqPkg of [
        "@nous/hub",
        "@nous/node-agent",
        "@nous/provider-acp",
        "@nous/node-runtimes",
        "@nous/protocol",
        "@nous/provider-pi-acp",
      ]) {
        assert.ok(
          plan.buildOrder.includes(reqPkg),
          `expected ${reqPkg} in buildOrder when ${confTriggerFile} triggers cli-conformance.test.mjs`,
        );
      }
    }
    // Verify apps/node-agent/src/acp-permission-policy.ts builds @nous/hub for cli-conformance.test.mjs
    // without pulling @nous/hub into testOrder or triggering the apps shard
    const nodePermPlan = computeAffectedPlan({
      workspaces,
      changedFiles: ["apps/node-agent/src/acp-permission-policy.ts"],
    });
    assert.equal(nodePermPlan.ciShards.apps.run, false);
    assert.equal(nodePermPlan.testOrder.includes("@nous/hub"), false);
    assert.equal(nodePermPlan.buildOrder.includes("@nous/hub"), true);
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
    assert.equal(typeof parsed.ciShards, "object");
    assert.equal(typeof parsed.ciShards.runBuild, "boolean");
    assert.equal(typeof parsed.ciShards.runMacosSwift, "boolean");
    assert.equal(typeof parsed.ciShards.touchedIos, "boolean");
    assert.equal(typeof parsed.ciShards.touchedMacosCua, "boolean");
    assert.equal(typeof parsed.ciShards.packages.run, "boolean");
    assert.equal(typeof parsed.ciShards.apps.run, "boolean");
    assert.equal(typeof parsed.ciShards.nodeAgent.run, "boolean");
  });
});
