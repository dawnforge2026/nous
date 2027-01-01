#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkspaceGraph, discoverWorkspaces } from "./verify-affected.mjs";

const MAX_CAPTURED_OUTPUT_CHARS = 256 * 1024;
const MAX_FAILED_SUITES_PER_WORKSPACE = 8;

/**
 * Parse CLI arguments for `run-workspace-tests-collect-all.mjs`.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const opts = {
    maxWorkers: 2,
    filters: /** @type {string[]} */ ([]),
    skips: /** @type {string[]} */ ([]),
    cwd: null,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--max-workers") {
      const raw = argv[++i] ?? "";
      const val = Number.parseInt(raw, 10);
      if (!Number.isFinite(val) || val < 1) {
        throw new Error("--max-workers must be a positive integer");
      }
      opts.maxWorkers = val;
    } else if (arg.startsWith("--max-workers=")) {
      const raw = arg.slice("--max-workers=".length);
      const val = Number.parseInt(raw, 10);
      if (!Number.isFinite(val) || val < 1) {
        throw new Error("--max-workers must be a positive integer");
      }
      opts.maxWorkers = val;
    } else if (arg === "--filter") {
      const val = (argv[++i] ?? "").trim();
      if (!val) throw new Error("--filter requires a package name");
      opts.filters.push(val);
    } else if (arg.startsWith("--filter=")) {
      const val = arg.slice("--filter=".length).trim();
      if (!val) throw new Error("--filter requires a package name");
      opts.filters.push(val);
    } else if (arg === "--skip") {
      const val = (argv[++i] ?? "").trim();
      if (!val) throw new Error("--skip requires a package name");
      opts.skips.push(val);
    } else if (arg.startsWith("--skip=")) {
      const val = arg.slice("--skip=".length).trim();
      if (!val) throw new Error("--skip requires a package name");
      opts.skips.push(val);
    } else if (arg === "--cwd") {
      const val = (argv[++i] ?? "").trim();
      if (!val) throw new Error("--cwd requires a directory path");
      opts.cwd = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

/**
 * Select testable workspace packages in deterministic topological order.
 * @param {ReturnType<typeof discoverWorkspaces>} workspaces
 * @param {{ filters?: string[]; skips?: string[] }} [opts]
 */
export function selectTestWorkspaces(workspaces, opts = {}) {
  const graph = buildWorkspaceGraph(workspaces);
  const filters = opts.filters ?? [];
  const skips = new Set(opts.skips ?? []);

  if (filters.length > 0) {
    const unknown = filters.filter((name) => !graph.byName.has(name));
    if (unknown.length > 0) {
      throw new Error(`Unknown workspace filter(s): ${unknown.join(", ")}`);
    }
  }

  const filterSet = filters.length > 0 ? new Set(filters) : null;
  /** @type {ReturnType<typeof discoverWorkspaces>} */
  const selected = [];

  for (const name of graph.topoOrder) {
    const ws = graph.byName.get(name);
    if (!ws || !ws.scripts.test) continue;
    if (filterSet && !filterSet.has(ws.name)) continue;
    if (skips.has(ws.name)) continue;
    selected.push(ws);
  }

  return selected;
}

/**
 * Strip ANSI escape sequences for clean log parsing.
 * @param {string} text
 */
function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/**
 * Extract failing test suite file names from Vitest / node:test output.
 * @param {string} output
 * @returns {string[]}
 */
export function extractFailingSuites(output) {
  if (!output) return [];
  const clean = stripAnsi(output);
  /** @type {string[]} */
  const found = [];
  const seen = new Set();

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Vitest summary lines: `FAIL  src/foo.test.ts > ...` or `❯ src/foo.test.ts (12 tests | 1 failed)`
    let match = /^FAIL\s+([^\s>]+(?:\.(?:test|spec)\.[cm]?[jt]sx?|\.[cm]?[jt]sx?))/.exec(line);
    if (!match) {
      match = /^[❯×✕]\s+([^\s(]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/.exec(line);
    }
    if (!match) {
      match = /^not ok\s+\d+\s+-\s+(.+)$/.exec(line);
    }
    if (match && match[1]) {
      const candidate = match[1].trim();
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        found.push(candidate);
        if (found.length >= MAX_FAILED_SUITES_PER_WORKSPACE) break;
      }
    }
  }

  return found;
}

/**
 * Format duration in milliseconds as concise seconds string.
 * @param {number} durationMs
 */
export function formatDurationSeconds(durationMs) {
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  return `${(safeMs / 1000).toFixed(1)}s`;
}

/**
 * Render a concise cross-platform summary table for all executed workspace suites.
 * @param {Array<{
 *   name: string;
 *   dir: string;
 *   passed: boolean;
 *   exitCode: number | null;
 *   signal: string | null;
 *   durationMs: number;
 *   failedSuites: string[];
 *   errorMessage?: string | null;
 * }>} results
 * @param {number} totalDurationMs
 */
export function formatSummaryTable(results, totalDurationMs) {
  const headers = ["Workspace", "Status", "Exit", "Duration", "Failed Suites"];
  const rows = results.map((r) => {
    const exitLabel = r.signal
      ? `SIG:${r.signal}`
      : r.exitCode === null
        ? "ERR"
        : String(r.exitCode);
    const suitesLabel = r.passed
      ? "-"
      : r.failedSuites.length > 0
        ? r.failedSuites.join(", ")
        : r.errorMessage || "(see log above)";
    return [
      r.name,
      r.passed ? "PASS" : "FAIL",
      exitLabel,
      formatDurationSeconds(r.durationMs),
      suitesLabel,
    ];
  });

  const widths = headers.map((h, colIdx) =>
    Math.max(h.length, ...rows.map((row) => (row[colIdx] ?? "").length)),
  );
  const padRow = (cols) =>
    "| " + cols.map((col, idx) => String(col).padEnd(widths[idx])).join(" | ") + " |";
  const sepRow = "|-" + widths.map((w) => "-".repeat(w)).join("-|-") + "-|";

  const passedCount = results.filter((r) => r.passed).length;
  const failedResults = results.filter((r) => !r.passed);

  const lines = [
    "",
    "=== Cross-OS Workspace Test Collect-All Summary ===",
    padRow(headers),
    sepRow,
    ...rows.map(padRow),
    "",
    `Total: ${passedCount}/${results.length} passed, ${failedResults.length} failed in ${formatDurationSeconds(totalDurationMs)}.`,
  ];

  if (failedResults.length > 0) {
    lines.push("");
    lines.push("Failed workspaces:");
    for (const f of failedResults) {
      const suiteSuffix =
        f.failedSuites.length > 0 ? ` — suites: ${f.failedSuites.join(", ")}` : "";
      lines.push(`  - ${f.name} (${f.dir}, exit=${f.exitCode ?? f.signal ?? "ERR"})${suiteSuffix}`);
      lines.push(`    Re-run: pnpm --filter ${f.name} test`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Append chunk to a bounded string buffer keeping the tail (where Vitest prints its failure summary).
 * @param {string} current
 * @param {string} chunk
 */
function appendBoundedTail(current, chunk) {
  const combined = current + chunk;
  if (combined.length <= MAX_CAPTURED_OUTPUT_CHARS) return combined;
  return combined.slice(combined.length - MAX_CAPTURED_OUTPUT_CHARS);
}

/**
 * Spawn `pnpm --filter <workspace> test --maxWorkers=<n>` cross-platform while streaming live output.
 * @param {{ name: string; dir: string }} ws
 * @param {{ cwd: string; maxWorkers: number; quiet?: boolean }} opts
 * @returns {Promise<{ exitCode: number | null; signal: string | null; durationMs: number; output: string; errorMessage?: string | null }>}
 */
export function runSingleWorkspaceTest(ws, opts) {
  const isWin = process.platform === "win32";
  const bin = isWin ? "pnpm.cmd" : "pnpm";
  const args = ["--filter", ws.name, "test", `--maxWorkers=${opts.maxWorkers}`];
  const env = { ...process.env };
  delete env.NOUS_API_TOKEN;
  delete env.NOUS_PROFILE;

  const startedAt = Date.now();

  return new Promise((resolveRun) => {
    let captured = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveRun({
        ...result,
        durationMs: Date.now() - startedAt,
        output: captured,
      });
    };

    let child;
    try {
      child = spawn(bin, args, {
        cwd: opts.cwd,
        env,
        shell: isWin,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({
        exitCode: 1,
        signal: null,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    child.stdout?.on("data", (buf) => {
      const text = buf.toString("utf8");
      captured = appendBoundedTail(captured, text);
      if (!opts.quiet) process.stdout.write(text);
    });

    child.stderr?.on("data", (buf) => {
      const text = buf.toString("utf8");
      captured = appendBoundedTail(captured, text);
      if (!opts.quiet) process.stderr.write(text);
    });

    child.on("error", (err) => {
      finish({
        exitCode: 1,
        signal: null,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });

    child.on("close", (code, signal) => {
      finish({
        exitCode: typeof code === "number" ? code : null,
        signal: signal ? String(signal) : null,
        errorMessage: null,
      });
    });
  });
}

/**
 * Run all selected workspace test suites to completion without fail-fast short-circuiting.
 * @param {{
 *   workspaces: Array<{ name: string; dir: string }>;
 *   cwd: string;
 *   maxWorkers: number;
 *   quiet?: boolean;
 *   onBeforeWorkspace?: (ws: { name: string; dir: string }, index: number, total: number) => void;
 *   runOne?: typeof runSingleWorkspaceTest;
 * }} params
 */
export async function runWorkspaceTestsCollectAll({
  workspaces,
  cwd,
  maxWorkers,
  quiet = false,
  onBeforeWorkspace,
  runOne = runSingleWorkspaceTest,
}) {
  const startedAt = Date.now();
  /** @type {Array<{
   *   name: string;
   *   dir: string;
   *   passed: boolean;
   *   exitCode: number | null;
   *   signal: string | null;
   *   durationMs: number;
   *   failedSuites: string[];
   *   errorMessage: string | null;
   * }>} */
  const results = [];

  for (let i = 0; i < workspaces.length; i++) {
    const ws = workspaces[i];
    onBeforeWorkspace?.(ws, i, workspaces.length);
    const run = await runOne(ws, { cwd, maxWorkers, quiet });
    const passed = run.exitCode === 0 && !run.signal && !run.errorMessage;
    const failedSuites = passed ? [] : extractFailingSuites(run.output ?? "");
    results.push({
      name: ws.name,
      dir: ws.dir,
      passed,
      exitCode: run.exitCode,
      signal: run.signal,
      durationMs: run.durationMs,
      failedSuites,
      errorMessage: run.errorMessage ?? null,
    });
  }

  const totalDurationMs = Date.now() - startedAt;
  const failedCount = results.filter((r) => !r.passed).length;
  return {
    ok: failedCount === 0,
    passedCount: results.length - failedCount,
    failedCount,
    totalDurationMs,
    results,
  };
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/run-workspace-tests-collect-all.mjs [options]",
      "",
      "Run test suites across all monorepo workspaces in topological order without",
      "stopping on the first failing workspace. Prints a full failure summary table",
      "and exits non-zero only after every workspace has completed.",
      "",
      "Options:",
      "  --max-workers <n>   Vitest --maxWorkers value (default: 2)",
      "  --filter <pkg>      Run only specified workspace package(s) (repeatable)",
      "  --skip <pkg>        Skip specified workspace package(s) (repeatable)",
      "  --cwd <dir>         Repository root directory (default: process.cwd())",
      "  --dry-run           Print planned workspaces without running tests",
      "  --json              Emit machine-readable JSON summary",
      "  -h, --help          Show this help message",
      "",
    ].join("\n"),
  );
}

/**
 * Main CLI entrypoint.
 * @param {string[]} [argv]
 * @param {string} [defaultCwd]
 */
export async function main(argv = process.argv.slice(2), defaultCwd = process.cwd()) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const repoRoot = opts.cwd ? resolve(opts.cwd) : defaultCwd;
  const allWorkspaces = discoverWorkspaces(repoRoot);
  const selected = selectTestWorkspaces(allWorkspaces, {
    filters: opts.filters,
    skips: opts.skips,
  });

  if (opts.dryRun) {
    const payload = {
      dryRun: true,
      maxWorkers: opts.maxWorkers,
      workspaces: selected.map((w) => ({
        name: w.name,
        dir: w.dir,
        cmd: `pnpm --filter ${w.name} test --maxWorkers=${opts.maxWorkers}`,
      })),
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[collect-all-tests] dry-run (${selected.length} workspaces, maxWorkers=${opts.maxWorkers}):\n` +
          selected.map((w, idx) => `  ${idx + 1}. ${w.name} (${w.dir})`).join("\n") +
          "\n",
      );
    }
    return 0;
  }

  const summary = await runWorkspaceTestsCollectAll({
    workspaces: selected,
    cwd: repoRoot,
    maxWorkers: opts.maxWorkers,
    quiet: opts.json,
    onBeforeWorkspace: (ws, index, total) => {
      if (!opts.json) {
        process.stdout.write(
          `\n[collect-all-tests] (${index + 1}/${total}) Running ${ws.name} (${ws.dir})...\n`,
        );
      }
    },
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(formatSummaryTable(summary.results, summary.totalDurationMs));
  }

  return summary.ok ? 0 : 1;
}

function isDirectExecution() {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isDirectExecution()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[collect-all-tests] ERROR: ${message}\n`);
      process.exitCode = 1;
    });
}
