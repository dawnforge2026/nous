#!/usr/bin/env node
import {
  formatScorecardText,
  formatUsage,
  parseCliArgs,
  runConformanceSuite,
} from "./cli-conformance-lib.mjs";

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${formatUsage()}\n`);
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    process.stdout.write(`${formatUsage()}\n`);
    return;
  }

  const scorecard = await runConformanceSuite({
    providers: args.providers,
    suite: args.suite,
    models: args.models,
    efforts: args.efforts,
    providerConfigsPath: args.providerConfigsPath,
    workRoot: args.workRoot,
    exportWireDir: args.exportWireDir,
    sandbox: args.sandbox,
    sandboxAllowedDomains: args.sandboxAllowedDomains,
    timeoutMs: args.timeoutMs,
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatScorecardText(scorecard)}\n`);
  }

  process.exitCode = scorecard.summary.failed === 0 ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(
    `cli-conformance fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exitCode = 1;
});
