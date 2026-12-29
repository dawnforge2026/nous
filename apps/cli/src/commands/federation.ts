import { parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

export function registerFederationCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const fedCmd = program
    .command("federation")
    .description("Inspect unidirectional Cross-Hub Federation peers, DLP gates, and external delegations");

  fedCmd
    .command("peers")
    .description("List sanitized configured federation peers and DLP gate status")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/federation/peers"), g.json);
    });

  fedCmd
    .command("delegations")
    .description("List sanitized cross-Hub external delegation records")
    .option("--status <status>", "Filter by active|pending|running|completed|failed|cancelled|all")
    .option("--limit <n>", "Max records to return (1-200)", "50")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.status) params.set("status", String(opts.status));
      if (opts.limit !== undefined) {
        params.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 200)));
      }
      const qs = params.toString() ? `?${params.toString()}` : "";
      printOut(await hubApi(`/api/v1/federation/delegations${qs}`), g.json);
    });

  fedCmd
    .command("overview")
    .description("Inspect combined federation peers, summary counters, and recent delegations")
    .option("--limit <n>", "Max recent delegations to include (1-200)", "50")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.limit !== undefined) {
        params.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 200)));
      }
      const qs = params.toString() ? `?${params.toString()}` : "";
      printOut(await hubApi(`/api/v1/federation/overview${qs}`), g.json);
    });
}
