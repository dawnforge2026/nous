import { readFileSync } from "node:fs";
import { parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

function parseCsvListOption(raw: unknown): string[] | undefined {
  if (typeof raw !== "string") return undefined;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function registerMemoryCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const memoryCmd = program
    .command("memory")
    .description("Manage Bounded State Memory cards, consolidations, promotions, and GC");

  memoryCmd
    .command("list")
    .description("List bounded memory cards and per-scope quota usage")
    .option("--scope <scope>", "Scope filter: global|project|bot|all", "all")
    .option("--category <category>", "Category filter: preference|env|map|pitfall")
    .option("--bot <botId>", "Filter by Bot ID or slug (for bot scope)")
    .option("--project <projectId>", "Filter by Project ID or slug (for project scope)")
    .option("--include-expired", "Include expired memory cards", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.scope) qs.set("scope", String(opts.scope).trim());
      if (opts.category) qs.set("category", String(opts.category).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.includeExpired) qs.set("includeExpired", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/memory${suffix}`), g.json);
    });

  memoryCmd
    .command("get")
    .description("Read a single bounded memory card by scope, category, and key")
    .requiredOption("--scope <scope>", "Card scope: global|project|bot")
    .requiredOption("--category <category>", "Card category: preference|env|map|pitfall")
    .requiredOption("--key <key>", "Card key slug")
    .option("--bot <botId>", "Bot ID or slug (required when --scope bot)")
    .option("--project <projectId>", "Project ID or slug (required when --scope project)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({
        scope: String(opts.scope).trim(),
        category: String(opts.category).trim(),
        key: String(opts.key).trim(),
      });
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      printOut(await hubApi(`/api/v1/knowledge/memory/card?${qs.toString()}`), g.json);
    });

  memoryCmd
    .command("set")
    .alias("upsert")
    .description("Create or update a bounded memory card")
    .requiredOption("--scope <scope>", "Card scope: global|project|bot")
    .requiredOption("--category <category>", "Card category: preference|env|map|pitfall")
    .requiredOption("--key <key>", "Card key slug")
    .requiredOption("--summary <text>", "Concise one-line card summary")
    .option("--content <md>", "Inline markdown content")
    .option("--file <path>", "Read markdown content from a local file")
    .option("--bot <botId>", "Bot ID or slug (required when --scope bot)")
    .option("--project <projectId>", "Project ID or slug (required when --scope project)")
    .option("--ttl-days <n>", "Optional TTL in days (1..3650)")
    .option(
      "--path-globs <csv>",
      "Optional comma-separated safe relative path globs (e.g. apps/hub/**,packages/protocol/**)",
    )
    .option(
      "--stage-tags <csv>",
      "Optional comma-separated stage tags (e.g. dev,qa,review)",
    )
    .option("--source-session <sessionId>", "Optional source session ID for audit attribution")
    .option("--message <commitMsg>", "Optional Git commit message")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      let content: string;
      if (typeof opts.file === "string") {
        content = readFileSync(opts.file, "utf-8");
      } else if (typeof opts.content === "string") {
        content = opts.content;
      } else {
        throw new Error("Either --content <md> or --file <path> is required.");
      }
      if (!content.trim()) {
        throw new Error("Memory card content cannot be empty.");
      }
      const ttlDays =
        opts.ttlDays !== undefined
          ? parseBoundedIntOption(String(opts.ttlDays), "--ttl-days", 1, 3650)
          : undefined;
      const pathGlobs = parseCsvListOption(opts.pathGlobs);
      const stageTags = parseCsvListOption(opts.stageTags);
      printOut(
        await hubApi("/api/v1/knowledge/memory/card", {
          method: "PUT",
          body: JSON.stringify({
            scope: String(opts.scope).trim(),
            category: String(opts.category).trim(),
            key: String(opts.key).trim(),
            summary: String(opts.summary).trim(),
            content,
            ...(opts.bot ? { botId: String(opts.bot).trim() } : {}),
            ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
            ...(ttlDays !== undefined ? { ttlDays } : {}),
            ...(pathGlobs !== undefined ? { pathGlobs } : {}),
            ...(stageTags !== undefined ? { stageTags } : {}),
            ...(opts.sourceSession ? { sourceSession: String(opts.sourceSession).trim() } : {}),
            ...(opts.message ? { commitMessage: String(opts.message).trim() } : {}),
          }),
        }),
        g.json,
      );
    });

  memoryCmd
    .command("delete")
    .description("Delete a bounded memory card")
    .requiredOption("--scope <scope>", "Card scope: global|project|bot")
    .requiredOption("--category <category>", "Card category: preference|env|map|pitfall")
    .requiredOption("--key <key>", "Card key slug")
    .option("--bot <botId>", "Bot ID or slug (required when --scope bot)")
    .option("--project <projectId>", "Project ID or slug (required when --scope project)")
    .option("--reason <text>", "Optional deletion reason")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({
        scope: String(opts.scope).trim(),
        category: String(opts.category).trim(),
        key: String(opts.key).trim(),
      });
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.reason) qs.set("reason", String(opts.reason).trim());
      printOut(
        await hubApi(`/api/v1/knowledge/memory/card?${qs.toString()}`, { method: "DELETE" }),
        g.json,
      );
    });

  memoryCmd
    .command("promote")
    .description("Promote a bounded memory card into a proposed Skill or Invariant knowledge draft")
    .option("--from-scope <scope>", "Source card scope: global|project|bot")
    .option("--scope <scope>", "Alias for --from-scope: global|project|bot")
    .requiredOption("--category <category>", "Card category: preference|env|map|pitfall")
    .requiredOption("--key <key>", "Card key slug")
    .option("--to-scope <scope>", "Optional target scope hint (global|project|bot)")
    .option("--target-kind <kind>", "Draft target kind: skill|invariant (defaults to invariant for pitfall, else skill)")
    .option("--title <text>", "Optional custom draft title")
    .option("--bot <botId>", "Bot ID or slug (required when source scope is bot)")
    .option("--project <projectId>", "Project ID or slug (required when source scope is project)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const scope = String(opts.fromScope ?? opts.scope ?? "").trim();
      if (!scope) {
        throw new Error("--from-scope <global|project|bot> (or --scope) is required.");
      }
      const category = String(opts.category).trim();
      const targetKind = String(
        opts.targetKind ?? (category === "pitfall" ? "invariant" : "skill"),
      ).trim();
      printOut(
        await hubApi("/api/v1/knowledge/memory/promote", {
          method: "POST",
          body: JSON.stringify({
            scope,
            category,
            key: String(opts.key).trim(),
            targetKind,
            ...(opts.title ? { title: String(opts.title).trim() } : {}),
            ...(opts.bot ? { botId: String(opts.bot).trim() } : {}),
            ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
          }),
        }),
        g.json,
      );
    });

  memoryCmd
    .command("consolidations")
    .description("List recent memory consolidation audit runs")
    .option("--limit <n>", "Maximum consolidation rows to return (1..200)", "30")
    .option("--session <sessionId>", "Filter consolidation runs by session ID")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const limit = parseBoundedIntOption(String(opts.limit ?? "30"), "--limit", 1, 200);
      const qs = new URLSearchParams({ limit: String(limit) });
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      printOut(await hubApi(`/api/v1/knowledge/memory/consolidations?${qs.toString()}`), g.json);
    });

  memoryCmd
    .command("consolidate")
    .description("Manually trigger bounded memory consolidation for a session")
    .requiredOption("--session <sessionId>", "Session ID to consolidate")
    .option("--reason <text>", "Optional trigger reason", "manual")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi("/api/v1/knowledge/memory/consolidate", {
          method: "POST",
          body: JSON.stringify({
            sessionId: String(opts.session).trim(),
            ...(opts.reason ? { reason: String(opts.reason).trim() } : {}),
          }),
        }),
        g.json,
      );
    });

  memoryCmd
    .command("gc")
    .description("Run garbage collection on expired/stale bounded memory cards")
    .option("--dry-run", "Preview GC actions without modifying files", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi("/api/v1/knowledge/memory/gc", {
          method: "POST",
          body: JSON.stringify({ dryRun: Boolean(opts.dryRun) }),
        }),
        g.json,
      );
    });
}
