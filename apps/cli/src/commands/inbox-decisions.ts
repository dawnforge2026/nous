import { parseOptionIds, printOut, type CliContext } from "../cli-helpers.js";

export function registerInboxDecisionCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const inboxCmd = program
    .command("inbox")
    .description("View unified Needs You inbox (pending decisions, L2 approvals, browser takeovers, terminal attention, knowledge drafts, offline nodes, failed jobs)")
    .option("--json", "Output machine-readable JSON", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/inbox"), Boolean(opts?.json || g.json));
    });
  inboxCmd
    .command("answer <decisionId>")
    .description("Answer a pending structured Decision Card from the inbox and resume the session")
    .option("--option <id>", "Selected option ID (repeatable or comma-separated)", (v, prev: string[]) => [...prev, v], [] as string[])
    .option("--text <text>", "Optional custom freeform text answer")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const selectedOptionIds = parseOptionIds(opts.option);
      const customText = typeof opts.text === "string" && opts.text.trim() ? opts.text.trim() : undefined;
      if (selectedOptionIds.length === 0 && !customText) {
        throw new Error("Provide at least one --option <id> or --text '<text>'");
      }
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/answer`, {
          method: "POST",
          body: JSON.stringify({
            ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
            ...(customText ? { customText } : {}),
            answeredBy: opts.by,
          }),
        }),
        g.json,
      );
    });
  inboxCmd
    .command("dismiss <decisionId>")
    .description("Dismiss a pending Decision Card without resuming the session")
    .option("--reason <text>", "Optional dismissal reason")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/dismiss`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.reason ? { reason: opts.reason } : {}),
            dismissedBy: opts.by,
          }),
        }),
        g.json,
      );
    });
  const decisionsCmd = program
    .command("decisions")
    .description("List, answer, or dismiss structured Decision Cards (nous_ask_decision)");
  decisionsCmd
    .command("list")
    .option("--status <status>", "pending|answered|dismissed|superseded|all", "pending")
    .option("--session <sessionId>", "Filter by session ID")
    .option("--bot <botId>", "Filter by bot ID")
    .option("--limit <n>", "Max results", "100")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.status) qs.set("status", String(opts.status));
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (opts.bot) qs.set("botId", String(opts.bot));
      if (opts.limit) qs.set("limit", String(opts.limit));
      printOut(await hubApi(`/api/v1/decisions?${qs.toString()}`), g.json);
    });
  decisionsCmd
    .command("answer <decisionId>")
    .description("Answer a pending Decision Card and automatically resume the target session")
    .option("--option <id>", "Selected option ID (repeatable or comma-separated)", (v, prev: string[]) => [...prev, v], [] as string[])
    .option("--text <text>", "Optional custom freeform text answer")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const selectedOptionIds = parseOptionIds(opts.option);
      const customText = typeof opts.text === "string" && opts.text.trim() ? opts.text.trim() : undefined;
      if (selectedOptionIds.length === 0 && !customText) {
        throw new Error("Provide at least one --option <id> or --text '<text>'");
      }
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/answer`, {
          method: "POST",
          body: JSON.stringify({
            ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
            ...(customText ? { customText } : {}),
            answeredBy: opts.by,
          }),
        }),
        g.json,
      );
    });
  decisionsCmd
    .command("dismiss <decisionId>")
    .description("Dismiss a pending Decision Card without resuming the session")
    .option("--reason <text>", "Optional dismissal reason")
    .option("--by <name>", "Responder identifier", "cli-owner")
    .action(async (decisionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/decisions/${encodeURIComponent(decisionId)}/dismiss`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.reason ? { reason: opts.reason } : {}),
            dismissedBy: opts.by,
          }),
        }),
        g.json,
      );
    });
}
