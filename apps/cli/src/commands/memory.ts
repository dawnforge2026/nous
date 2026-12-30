import { readFileSync } from "node:fs";
import { parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

function parseCsvListOption(raw: unknown): string[] | undefined {
  if (typeof raw !== "string") return undefined;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function collectRepeatableOption(value: string, previous: string[] = []): string[] {
  const trimmed = value.trim();
  return trimmed ? [...previous, trimmed] : previous;
}

function parseFlexibleCategoryKey(opts: {
  scope?: unknown;
  category?: unknown;
  key?: unknown;
  pack?: unknown;
}): { scope: string; category: string; key: string; packId?: string } {
  let scope = typeof opts.scope === "string" ? opts.scope.trim() : "";
  let category = typeof opts.category === "string" ? opts.category.trim() : "";
  let key = typeof opts.key === "string" ? opts.key.trim() : "";
  let packId = typeof opts.pack === "string" && opts.pack.trim() ? opts.pack.trim() : undefined;

  const packFull = /^pack:([a-z0-9][a-z0-9_-]{0,63}):(preference|env|map|pitfall|decision)\/(.+)$/.exec(key);
  if (packFull) {
    scope = scope || "pack";
    packId = packId || packFull[1]!;
    category = category || packFull[2]!;
    key = packFull[3]!;
  } else {
    const scopeFull = /^(global|project|pack|bot):(preference|env|map|pitfall|decision)\/(.+)$/.exec(key);
    if (scopeFull) {
      scope = scope || scopeFull[1]!;
      category = category || scopeFull[2]!;
      key = scopeFull[3]!;
    } else {
      const catKey = /^(preference|env|map|pitfall|decision)\/(.+)$/.exec(key);
      if (catKey && !category) {
        category = catKey[1]!;
        key = catKey[2]!;
      }
    }
  }

  if (!scope) {
    throw new Error("--scope <global|project|pack|bot> is required.");
  }
  if (!category) {
    throw new Error("--category <preference|env|map|pitfall|decision> (or --key <category>/<key>) is required.");
  }
  if (!key) {
    throw new Error("--key <key> is required.");
  }
  return { scope, category, key, ...(packId ? { packId } : {}) };
}

export function registerMemoryCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const memoryCmd = program
    .command("memory")
    .description("Manage Bounded State Memory cards, consolidations, promotions, and GC");

  memoryCmd
    .command("list")
    .description("List bounded memory cards and per-scope quota usage")
    .option("--scope <scope>", "Scope filter: global|project|pack|bot|all", "all")
    .option("--category <category>", "Category filter: preference|env|map|pitfall|decision")
    .option("--bot <botId>", "Filter by Bot ID or slug (for bot scope)")
    .option("--project <projectId>", "Filter by Project ID or slug (for project scope)")
    .option("--pack <packId>", "Filter by Skill Pack slug (for pack scope)")
    .option("--include-expired", "Include expired memory cards", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.scope) qs.set("scope", String(opts.scope).trim());
      if (opts.category) qs.set("category", String(opts.category).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.pack) qs.set("packId", String(opts.pack).trim());
      if (opts.includeExpired) qs.set("includeExpired", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/memory${suffix}`), g.json);
    });

  memoryCmd
    .command("get")
    .description("Read a single bounded memory card by scope, category, and key (also supports category/key or scope:category/key)")
    .option("--scope <scope>", "Card scope: global|project|pack|bot")
    .option("--category <category>", "Card category: preference|env|map|pitfall|decision")
    .requiredOption("--key <key>", "Card key slug (or category/key, or scope:category/key)")
    .option("--bot <botId>", "Bot ID or slug (required when --scope bot)")
    .option("--project <projectId>", "Project ID or slug (required when --scope project)")
    .option("--pack <packId>", "Skill Pack slug (required when --scope pack)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const ref = parseFlexibleCategoryKey(opts);
      const qs = new URLSearchParams({
        scope: ref.scope,
        category: ref.category,
        key: ref.key,
      });
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (ref.packId) qs.set("packId", ref.packId);
      printOut(await hubApi(`/api/v1/knowledge/memory/card?${qs.toString()}`), g.json);
    });

  memoryCmd
    .command("set")
    .alias("upsert")
    .description("Create or update a bounded memory card")
    .option("--scope <scope>", "Card scope: global|project|pack|bot")
    .option("--category <category>", "Card category: preference|env|map|pitfall|decision")
    .requiredOption("--key <key>", "Card key slug (or category/key, or scope:category/key)")
    .requiredOption("--summary <text>", "Concise one-line card summary")
    .option("--content <md>", "Inline markdown content")
    .option("--file <path>", "Read markdown content from a local file")
    .option("--bot <botId>", "Bot ID or slug (required when --scope bot)")
    .option("--project <projectId>", "Project ID or slug (required when --scope project)")
    .option("--pack <packId>", "Skill Pack slug (required when --scope pack)")
    .option("--ttl-days <n>", "Optional TTL in days (1..3650)")
    .option("--pinned", "Pin this high-priority card so it is never evicted from L4 index")
    .option(
      "--trigger-keyword <keyword>",
      "Repeatable trigger keyword for per-turn JIT recall",
      collectRepeatableOption,
      [],
    )
    .option(
      "--trigger-error-regex <regex>",
      "Repeatable safe error regex for reactive pitfall interception",
      collectRepeatableOption,
      [],
    )
    .option(
      "--path-globs <csv>",
      "Optional comma-separated safe relative path globs (e.g. apps/hub/**,packages/protocol/**)",
    )
    .option(
      "--stage-tags <csv>",
      "Optional comma-separated stage tags (e.g. dev,qa,review)",
    )
    .option("--confidence <n>", "Optional confidence score in [0, 1] (default 0.85)")
    .option(
      "--entity <slug>",
      "Repeatable canonical entity slug for 1-hop entity graph recall",
      collectRepeatableOption,
      [],
    )
    .option(
      "--supersedes <ref>",
      "Repeatable superseded memory card key/ref",
      collectRepeatableOption,
      [],
    )
    .option("--source-session <sessionId>", "Optional source session ID for audit attribution")
    .option("--message <commitMsg>", "Optional Git commit message")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const ref = parseFlexibleCategoryKey(opts);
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
      let confidence: number | undefined;
      if (opts.confidence !== undefined) {
        const parsedConf = Number(opts.confidence);
        if (!Number.isFinite(parsedConf) || parsedConf < 0 || parsedConf > 1) {
          throw new Error(`Invalid --confidence "${String(opts.confidence)}": expected number in [0, 1].`);
        }
        confidence = parsedConf;
      }
      const entities = Array.isArray(opts.entity)
        ? (opts.entity as string[]).filter((s) => s.length > 0)
        : [];
      const supersedes = Array.isArray(opts.supersedes)
        ? (opts.supersedes as string[]).filter((s) => s.length > 0)
        : [];
      const triggerKeywords = Array.isArray(opts.triggerKeyword)
        ? (opts.triggerKeyword as string[]).filter((s) => s.length > 0)
        : [];
      const triggerErrorRegex = Array.isArray(opts.triggerErrorRegex)
        ? (opts.triggerErrorRegex as string[]).filter((s) => s.length > 0)
        : [];
      const triggers =
        triggerKeywords.length > 0 || triggerErrorRegex.length > 0
          ? {
              ...(triggerKeywords.length > 0 ? { keywords: triggerKeywords } : {}),
              ...(triggerErrorRegex.length > 0 ? { errorRegex: triggerErrorRegex } : {}),
            }
          : undefined;
      printOut(
        await hubApi("/api/v1/knowledge/memory/card", {
          method: "PUT",
          body: JSON.stringify({
            scope: ref.scope,
            category: ref.category,
            key: ref.key,
            summary: String(opts.summary).trim(),
            content,
            ...(opts.bot ? { botId: String(opts.bot).trim() } : {}),
            ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
            ...(ref.packId ? { packId: ref.packId } : {}),
            ...(ttlDays !== undefined ? { ttlDays } : {}),
            ...(opts.pinned === true ? { pinned: true } : {}),
            ...(triggers !== undefined ? { triggers } : {}),
            ...(pathGlobs !== undefined ? { pathGlobs } : {}),
            ...(stageTags !== undefined ? { stageTags } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
            ...(entities.length > 0 ? { entities } : {}),
            ...(supersedes.length > 0 ? { supersedes } : {}),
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
    .option("--scope <scope>", "Card scope: global|project|pack|bot")
    .option("--category <category>", "Card category: preference|env|map|pitfall|decision")
    .requiredOption("--key <key>", "Card key slug (or category/key, or scope:category/key)")
    .option("--bot <botId>", "Bot ID or slug (required when --scope bot)")
    .option("--project <projectId>", "Project ID or slug (required when --scope project)")
    .option("--pack <packId>", "Skill Pack slug (required when --scope pack)")
    .option("--reason <text>", "Optional deletion reason")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const ref = parseFlexibleCategoryKey(opts);
      const qs = new URLSearchParams({
        scope: ref.scope,
        category: ref.category,
        key: ref.key,
      });
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (ref.packId) qs.set("packId", ref.packId);
      if (opts.reason) qs.set("reason", String(opts.reason).trim());
      printOut(
        await hubApi(`/api/v1/knowledge/memory/card?${qs.toString()}`, { method: "DELETE" }),
        g.json,
      );
    });

  memoryCmd
    .command("promote")
    .description("Promote a bounded memory card into a proposed Skill or Invariant knowledge draft")
    .option("--from-scope <scope>", "Source card scope: global|project|pack|bot")
    .option("--scope <scope>", "Alias for --from-scope: global|project|pack|bot")
    .option("--category <category>", "Card category: preference|env|map|pitfall|decision")
    .requiredOption("--key <key>", "Card key slug (or category/key, or scope:category/key)")
    .option("--to-scope <scope>", "Optional target scope hint (global|project|pack|bot)")
    .option("--target-kind <kind>", "Draft target kind: skill|invariant (defaults to invariant for pitfall, else skill)")
    .option("--title <text>", "Optional custom draft title")
    .option("--bot <botId>", "Bot ID or slug (required when source scope is bot)")
    .option("--project <projectId>", "Project ID or slug (required when source scope is project)")
    .option("--pack <packId>", "Skill Pack slug (required when source scope is pack)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const ref = parseFlexibleCategoryKey({
        scope: opts.fromScope ?? opts.scope,
        category: opts.category,
        key: opts.key,
        pack: opts.pack,
      });
      const targetKind = String(
        opts.targetKind ?? (ref.category === "pitfall" ? "invariant" : "skill"),
      ).trim();
      printOut(
        await hubApi("/api/v1/knowledge/memory/promote", {
          method: "POST",
          body: JSON.stringify({
            scope: ref.scope,
            category: ref.category,
            key: ref.key,
            targetKind,
            ...(opts.title ? { title: String(opts.title).trim() } : {}),
            ...(opts.bot ? { botId: String(opts.bot).trim() } : {}),
            ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
            ...(ref.packId ? { packId: ref.packId } : {}),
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
