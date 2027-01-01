import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractFailingSuites,
  formatSummaryTable,
  parseCliArgs,
  runWorkspaceTestsCollectAll,
  selectTestWorkspaces,
} from "./run-workspace-tests-collect-all.mjs";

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
      name: "@test/types-only",
      dir: "packages/types-only",
      absDir: "/repo/packages/types-only",
      internalDeps: ["@test/protocol"],
      scripts: { build: true, typecheck: true, test: false },
    },
    {
      name: "@test/web",
      dir: "apps/web",
      absDir: "/repo/apps/web",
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
  ];
}

describe("run-workspace-tests-collect-all", () => {
  it("parses CLI flags and validates bad inputs", () => {
    const parsed = parseCliArgs([
      "--max-workers",
      "3",
      "--filter",
      "@nous/web",
      "--filter=@nous/hub",
      "--skip",
      "@nous/cli",
      "--dry-run",
      "--json",
    ]);
    assert.equal(parsed.maxWorkers, 3);
    assert.deepEqual(parsed.filters, ["@nous/web", "@nous/hub"]);
    assert.deepEqual(parsed.skips, ["@nous/cli"]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.json, true);

    assert.throws(() => parseCliArgs(["--max-workers", "0"]), /positive integer/);
    assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown argument/);
  });

  it("selects testable workspaces in topological order and supports filter/skip", () => {
    const workspaces = makeSyntheticWorkspaces();
    const all = selectTestWorkspaces(workspaces);
    const names = all.map((w) => w.name);

    assert.equal(names.includes("@test/types-only"), false);
    assert.ok(names.indexOf("@test/protocol") < names.indexOf("@test/core"));
    assert.ok(names.indexOf("@test/core") < names.indexOf("@test/hub"));
    assert.ok(names.indexOf("@test/protocol") < names.indexOf("@test/web"));

    const filtered = selectTestWorkspaces(workspaces, {
      filters: ["@test/hub", "@test/protocol"],
    });
    assert.deepEqual(
      filtered.map((w) => w.name),
      ["@test/protocol", "@test/hub"],
    );

    const skipped = selectTestWorkspaces(workspaces, { skips: ["@test/web"] });
    assert.equal(skipped.some((w) => w.name === "@test/web"), false);

    assert.throws(
      () => selectTestWorkspaces(workspaces, { filters: ["@test/nonexistent"] }),
      /Unknown workspace filter/,
    );
  });

  it("never stops on the first failing workspace, collects all failures, and renders summary table", async () => {
    const workspaces = selectTestWorkspaces(makeSyntheticWorkspaces());
    /** @type {string[]} */
    const executed = [];

    const summary = await runWorkspaceTestsCollectAll({
      workspaces,
      cwd: "/repo",
      maxWorkers: 2,
      quiet: true,
      runOne: async (ws) => {
        executed.push(ws.name);
        if (ws.name === "@test/core") {
          return {
            exitCode: 1,
            signal: null,
            durationMs: 1420,
            output: [
              "\u001b[31mFAIL\u001b[0m  src/engine.test.ts > Engine > handles crash",
              " ❯ src/storage.test.ts (5 tests | 1 failed) 820ms",
            ].join("\n"),
            errorMessage: null,
          };
        }
        if (ws.name === "@test/web") {
          return {
            exitCode: 1,
            signal: null,
            durationMs: 2850,
            output: "FAIL src/sidechat-selection-and-cross-cli-playwright.test.ts > clicks pill\n",
            errorMessage: null,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          durationMs: 510,
          output: "Test Files  4 passed (4)\n",
          errorMessage: null,
        };
      },
    });

    // ALL workspaces ran to completion despite @test/core failing early
    assert.deepEqual(
      executed,
      workspaces.map((w) => w.name),
    );
    assert.equal(summary.ok, false);
    assert.equal(summary.passedCount, 2);
    assert.equal(summary.failedCount, 2);

    const coreResult = summary.results.find((r) => r.name === "@test/core");
    assert.ok(coreResult);
    assert.equal(coreResult.passed, false);
    assert.deepEqual(coreResult.failedSuites, ["src/engine.test.ts", "src/storage.test.ts"]);

    const webResult = summary.results.find((r) => r.name === "@test/web");
    assert.ok(webResult);
    assert.deepEqual(webResult.failedSuites, [
      "src/sidechat-selection-and-cross-cli-playwright.test.ts",
    ]);

    const table = formatSummaryTable(summary.results, 5290);
    assert.ok(table.includes("Cross-OS Workspace Test Collect-All Summary"));
    assert.ok(table.includes("@test/core"));
    assert.ok(table.includes("src/engine.test.ts, src/storage.test.ts"));
    assert.ok(table.includes("@test/web"));
    assert.ok(table.includes("Total: 2/4 passed, 2 failed"));
    assert.ok(table.includes("pnpm --filter @test/core test"));
    assert.ok(table.includes("pnpm --filter @test/web test"));
  });

  it("returns ok=true when all workspaces pass", async () => {
    const workspaces = selectTestWorkspaces(makeSyntheticWorkspaces());
    const summary = await runWorkspaceTestsCollectAll({
      workspaces,
      cwd: "/repo",
      maxWorkers: 2,
      quiet: true,
      runOne: async () => ({
        exitCode: 0,
        signal: null,
        durationMs: 120,
        output: "PASS",
        errorMessage: null,
      }),
    });
    assert.equal(summary.ok, true);
    assert.equal(summary.passedCount, workspaces.length);
    assert.equal(summary.failedCount, 0);
  });

  it("extractFailingSuites parses Vitest and node:test output cleanly without duplicates", () => {
    const suites = extractFailingSuites(
      [
        "FAIL src/a.test.ts > suite 1",
        "FAIL src/a.test.ts > suite 2",
        "❯ src/b.spec.tsx (3 tests | 1 failed)",
        "not ok 1 - scripts/foo.test.mjs",
      ].join("\n"),
    );
    assert.deepEqual(suites, ["src/a.test.ts", "src/b.spec.tsx", "scripts/foo.test.mjs"]);
  });

  it("executes --dry-run --json against the real monorepo in valid topological order", () => {
    const raw = execFileSync(
      process.execPath,
      [join(REPO_ROOT, "scripts/run-workspace-tests-collect-all.mjs"), "--dry-run", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    const parsed = JSON.parse(raw);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.maxWorkers, 2);
    assert.ok(Array.isArray(parsed.workspaces));
    assert.ok(parsed.workspaces.length >= 10);
    const names = parsed.workspaces.map((w) => w.name);
    assert.ok(names.indexOf("@nous/protocol") < names.indexOf("@nous/core-engine"));
    assert.ok(names.indexOf("@nous/core-engine") < names.indexOf("@nous/hub"));
    assert.ok(names.indexOf("@nous/protocol") < names.indexOf("@nous/web"));
  });
});
