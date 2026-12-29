#!/usr/bin/env node
import {
  formatBrowserBenchmarkMarkdown,
  runBrowserBenchmark,
} from "../dist/browser-bench.js";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const roundsFlagIdx = argv.indexOf("--rounds");
const rounds =
  roundsFlagIdx >= 0 && argv[roundsFlagIdx + 1]
    ? Number.parseInt(argv[roundsFlagIdx + 1], 10)
    : undefined;

const report = await runBrowserBenchmark({
  ...(Number.isFinite(rounds) ? { rounds } : {}),
});

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${formatBrowserBenchmarkMarkdown(report)}\n`);
}
