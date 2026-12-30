import { readFileSync } from "node:fs";
import type { PromptTemplate, PromptTemplateRenderResult, PromptTemplateVariable } from "@nous/protocol";
import { CliError, parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

const CLI_TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g;

function renderPromptTemplateLocal(
  template: Pick<PromptTemplate, "body" | "variables">,
  values: Record<string, string | undefined>,
): PromptTemplateRenderResult {
  const byName = new Map<string, PromptTemplateVariable>(
    template.variables.map((v) => [v.name, v]),
  );
  const missingRequired: string[] = [];
  for (const v of template.variables) {
    if (!v.required) continue;
    const provided = values[v.name];
    const hasProvided = typeof provided === "string" && provided.trim().length > 0;
    const hasDefault = typeof v.defaultValue === "string" && v.defaultValue.trim().length > 0;
    if (!hasProvided && !hasDefault) missingRequired.push(v.name);
  }
  const rendered = template.body.replace(
    CLI_TEMPLATE_PLACEHOLDER_RE,
    (fullMatch, rawName: string) => {
      const name = rawName.trim();
      const provided = values[name];
      if (typeof provided === "string" && provided.length > 0) return provided;
      const meta = byName.get(name);
      if (meta && meta.defaultValue !== undefined) return meta.defaultValue;
      return fullMatch;
    },
  );
  return { rendered, missingRequired };
}

function collectRepeatedOption(val: string, prev: string[]): string[] {
  return [...prev, val];
}

function parseVariableSpec(raw: string): PromptTemplateVariable {
  const parts = raw.split(":");
  const name = (parts[0] ?? "").trim();
  if (!name) {
    throw new Error(`Invalid --var specification "${raw}": variable name is required`);
  }
  const hasRequiredFlag = parts.length >= 3 && parts[parts.length - 1]?.trim().toLowerCase() === "required";
  const defaultValueParts = hasRequiredFlag ? parts.slice(1, -1) : parts.slice(1);
  const defaultValue = defaultValueParts.length > 0 ? defaultValueParts.join(":") : undefined;
  return {
    name,
    ...(defaultValue !== undefined && defaultValue !== "" ? { defaultValue } : {}),
    ...(hasRequiredFlag ? { required: true } : {}),
  };
}

function parseKeyValueVars(entries: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of entries) {
    const eqIdx = raw.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid --var "${raw}": expected key=value format`);
    }
    const key = raw.slice(0, eqIdx).trim();
    const val = raw.slice(eqIdx + 1);
    if (!key) {
      throw new Error(`Invalid --var "${raw}": variable name cannot be empty`);
    }
    out[key] = val;
  }
  return out;
}

export function registerKnowledgeCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const knowledgeCmd = program.command("knowledge").description("Inspect three-layer knowledge registry");
  knowledgeCmd
    .command("search <query>")
    .description("Search the Knowledge index (skills, invariants, memory, and docs)")
    .option("--bot <botId>", "Scope knowledge search to a specific Bot")
    .option("--project <projectId>", "Scope knowledge search to a specific Project")
    .option("--limit <n>", "Max hits to return (1..100)")
    .action(async (query: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const params = new URLSearchParams({ q: query });
      if (opts.bot) params.set("botId", String(opts.bot).trim());
      if (opts.project) params.set("projectId", String(opts.project).trim());
      if (opts.limit !== undefined) {
        params.set("limit", String(parseBoundedIntOption(String(opts.limit), "--limit", 1, 100)));
      }
      printOut(await hubApi(`/api/v1/knowledge/search?${params.toString()}`), g.json);
    });
  knowledgeCmd
    .command("context")
    .option("--bot <botId>", "Compile per-Bot isolated SOUL/INVARIANTS/skills context")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.bot ? `?botId=${encodeURIComponent(opts.bot)}` : "";
      printOut(await hubApi(`/api/v1/knowledge/context${qs}`), g.json);
    });
  knowledgeCmd
    .command("skill <name>")
    .option("--bot <botId>", "Resolve skill in the context of a specific Bot")
    .option("--ref <refPath>", "Read an on-demand reference file inside the skill (e.g. references/guide.md)")
    .action(async (name: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.bot) params.set("botId", opts.bot);
      if (opts.ref) params.set("reference", opts.ref);
      const qs = params.toString() ? `?${params.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/skills/${encodeURIComponent(name)}${qs}`), g.json);
    });
  knowledgeCmd
    .command("tree")
    .option("--bot <botId>", "List editable knowledge tree for a specific Bot (or global when omitted)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const path = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/tree`
        : "/api/v1/knowledge/tree";
      printOut(await hubApi(path), g.json);
    });
  knowledgeCmd
    .command("read")
    .option("--bot <botId>", "Read knowledge file scoped to a specific Bot")
    .requiredOption("--path <relPath>", "Relative markdown path (e.g. SOUL.md, bots/<slug>/SOUL.md, global/INVARIANTS.md)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const base = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/file`
        : "/api/v1/knowledge/file";
      printOut(await hubApi(`${base}?path=${encodeURIComponent(opts.path)}`), g.json);
    });
  knowledgeCmd
    .command("write")
    .option("--bot <botId>", "Write knowledge file scoped to a specific Bot")
    .requiredOption("--path <relPath>", "Relative markdown path")
    .option("--content <markdown>", "Inline markdown content")
    .option("--file <absPath>", "Read markdown content from a local file")
    .option("--allow-empty", "Explicitly allow writing an empty file when neither --content nor --file is passed", false)
    .option("--message <commitMsg>", "Optional Git commit message")
    .option("--confirm-global", "Explicitly confirm editing a global knowledge file", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      if (opts.file === undefined && opts.content === undefined && !opts.allowEmpty) {
        throw new CliError(
          "Either --content <markdown> or --file <absPath> is required (or pass --allow-empty to intentionally write an empty file).",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const content =
        typeof opts.file === "string" ? readFileSync(opts.file, "utf-8") : String(opts.content ?? "");
      const base = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/file`
        : "/api/v1/knowledge/file";
      printOut(
        await hubApi(base, {
          method: "PUT",
          body: JSON.stringify({
            path: opts.path,
            content,
            ...(opts.message ? { commitMessage: opts.message } : {}),
            ...(opts.confirmGlobal ? { confirmGlobal: true } : {}),
          }),
        }),
        g.json,
      );
    });
  knowledgeCmd
    .command("delete")
    .option("--bot <botId>", "Delete skill file scoped to a specific Bot")
    .requiredOption("--path <relPath>", "Relative markdown path under skills/")
    .option("--confirm-global", "Explicitly confirm deleting a global skill file", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const base = opts.bot
        ? `/api/v1/bots/${encodeURIComponent(opts.bot)}/knowledge/file`
        : "/api/v1/knowledge/file";
      const qs = new URLSearchParams({
        path: opts.path,
        ...(opts.confirmGlobal ? { confirmGlobal: "true" } : {}),
      }).toString();
      printOut(await hubApi(`${base}?${qs}`, { method: "DELETE" }), g.json);
    });
  knowledgeCmd
    .command("history")
    .description("List Git commit history for the Knowledge repository")
    .option("--limit <n>", "Maximum number of commits to return (default 20)")
    .option("--path <relPath>", "Optional relative path filter inside the Knowledge repo")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.limit !== undefined) {
        params.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 500)));
      } else {
        params.set("limit", "20");
      }
      if (opts.path) params.set("path", String(opts.path));
      printOut(await hubApi(`/api/v1/knowledge/history?${params.toString()}`), g.json);
    });
  knowledgeCmd
    .command("diff <sha>")
    .description("Show redacted unified diff for a Knowledge Git commit")
    .action(async (sha: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/knowledge/commits/${encodeURIComponent(sha)}`), g.json);
    });
  knowledgeCmd
    .command("revert [commitOid]")
    .description("Safely revert a Knowledge Git commit via non-destructive git revert")
    .option("--sha <sha>", "Commit SHA to revert")
    .action(async (commitOid: string | undefined, opts: { sha?: string }) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const targetSha = (opts.sha ?? commitOid ?? "").trim();
      if (!targetSha) {
        throw new Error("Missing commit SHA: pass --sha <sha> or positional <commitOid>");
      }
      printOut(
        await hubApi("/api/v1/knowledge/revert", {
          method: "POST",
          body: JSON.stringify({ sha: targetSha, commitOid: targetSha }),
        }),
        g.json,
      );
    });
  knowledgeCmd
    .command("doctor")
    .description("Diagnose malformed skills, shadowed skills, and stale invariants across Knowledge layers")
    .option("--bot <botId>", "Optional Bot ID or name to inspect")
    .option("--stale-days <n>", "Mark invariants older than N days as stale (default 90)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.bot) params.set("botId", String(opts.bot).trim());
      if (opts.staleDays !== undefined) {
        params.set("staleDays", String(parseBoundedIntOption(opts.staleDays, "--stale-days", 1, 3650)));
      }
      const qs = params.toString() ? `?${params.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/diagnostics${qs}`), g.json);
    });
  knowledgeCmd
    .command("verify-invariant")
    .description("Refresh verified_at date for an invariant and commit to the Knowledge Git repo")
    .requiredOption("--scope <scope>", 'Scope ("global" or "bot:<slug>")')
    .requiredOption("--id <invariantId>", "Invariant ID to mark verified")
    .option("--date <YYYY-MM-DD>", "Optional explicit verification date (defaults to today)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/knowledge/invariants/verify", {
          method: "POST",
          body: JSON.stringify({
            scope: String(opts.scope),
            invariantId: String(opts.id),
            ...(opts.date ? { date: String(opts.date) } : {}),
          }),
        }),
        g.json,
      );
    });
  knowledgeCmd
    .command("distill-trajectory <sessionId>")
    .description("Distill verified error-recovery trajectories from a session into proposed Skill drafts")
    .option("--anomaly-id <id>", "Optional linked AgentOps anomaly ID")
    .option("--max-drafts <n>", "Max draft proposals to generate (1..10)")
    .action(async (sessionId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const body: Record<string, unknown> = {
        ...(opts.anomalyId ? { anomalyId: String(opts.anomalyId) } : {}),
        ...(opts.maxDrafts !== undefined
          ? { maxDrafts: parseBoundedIntOption(opts.maxDrafts, "--max-drafts", 1, 10) }
          : {}),
      };
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId)}/distill-trajectory`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });

  // Volatile Live State Boards (`nous knowledge state-board list|get|set|delete`)
  const stateBoardCmd = knowledgeCmd
    .command("state-board")
    .description("Manage volatile TTL-bounded Live State Boards (zero Git churn)");

  stateBoardCmd
    .command("list")
    .description("List volatile Live State Boards")
    .option("--scope <scope>", "Scope filter: global|project|pack|bot|all", "all")
    .option("--scope-id <id>", "Explicit scopeId filter")
    .option("--bot <botId>", "Filter by Bot ID or slug (for bot scope)")
    .option("--project <projectId>", "Filter by Project ID or slug (for project scope)")
    .option("--pack <packId>", "Filter by Skill Pack slug (for pack scope)")
    .option("--include-expired", "Include expired state boards", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.scope) qs.set("scope", String(opts.scope).trim());
      if (opts.scopeId) qs.set("scopeId", String(opts.scopeId).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.pack) qs.set("packId", String(opts.pack).trim());
      if (opts.includeExpired) qs.set("includeExpired", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/state-boards${suffix}`), g.json);
    });

  stateBoardCmd
    .command("get")
    .description("Read a single Live State Board by scope and key")
    .requiredOption("--scope <scope>", "Board scope: global|project|pack|bot")
    .requiredOption("--key <key>", "Board key slug")
    .option("--scope-id <id>", "Explicit scopeId")
    .option("--bot <botId>", "Bot ID or slug (for bot scope)")
    .option("--project <projectId>", "Project ID or slug (for project scope)")
    .option("--pack <packId>", "Skill Pack slug (for pack scope)")
    .option("--include-expired", "Include expired board if still present", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({
        scope: String(opts.scope).trim(),
        key: String(opts.key).trim(),
      });
      if (opts.scopeId) qs.set("scopeId", String(opts.scopeId).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.pack) qs.set("packId", String(opts.pack).trim());
      if (opts.includeExpired) qs.set("includeExpired", "true");
      printOut(await hubApi(`/api/v1/knowledge/state-boards/board?${qs.toString()}`), g.json);
    });

  stateBoardCmd
    .command("set")
    .alias("upsert")
    .description("Create or update a volatile TTL-bounded Live State Board")
    .requiredOption("--scope <scope>", "Board scope: global|project|pack|bot")
    .requiredOption("--key <key>", "Board key slug")
    .requiredOption("--summary <text>", "Concise one-line board summary (<= 160 chars)")
    .option("--content <md>", "Inline markdown content (<= 4096 bytes)")
    .option("--file <path>", "Read markdown content from a local file")
    .option("--scope-id <id>", "Explicit scopeId")
    .option("--bot <botId>", "Bot ID or slug (for bot scope)")
    .option("--project <projectId>", "Project ID or slug (for project scope)")
    .option("--pack <packId>", "Skill Pack slug (for pack scope)")
    .option("--ttl-days <n>", "Optional TTL in days (1..365, default 14)")
    .option("--source-session <sessionId>", "Optional source session ID")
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
      const ttlDays =
        opts.ttlDays !== undefined
          ? parseBoundedIntOption(String(opts.ttlDays), "--ttl-days", 1, 365)
          : undefined;
      printOut(
        await hubApi("/api/v1/knowledge/state-boards/board", {
          method: "PUT",
          body: JSON.stringify({
            scope: String(opts.scope).trim(),
            key: String(opts.key).trim(),
            summary: String(opts.summary).trim(),
            content,
            ...(opts.scopeId ? { scopeId: String(opts.scopeId).trim() } : {}),
            ...(opts.bot ? { botId: String(opts.bot).trim() } : {}),
            ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
            ...(opts.pack ? { packId: String(opts.pack).trim() } : {}),
            ...(ttlDays !== undefined ? { ttlDays } : {}),
            ...(opts.sourceSession ? { sourceSession: String(opts.sourceSession).trim() } : {}),
          }),
        }),
        g.json,
      );
    });

  stateBoardCmd
    .command("delete")
    .description("Delete a volatile Live State Board")
    .requiredOption("--scope <scope>", "Board scope: global|project|pack|bot")
    .requiredOption("--key <key>", "Board key slug")
    .option("--scope-id <id>", "Explicit scopeId")
    .option("--bot <botId>", "Bot ID or slug (for bot scope)")
    .option("--project <projectId>", "Project ID or slug (for project scope)")
    .option("--pack <packId>", "Skill Pack slug (for pack scope)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams({
        scope: String(opts.scope).trim(),
        key: String(opts.key).trim(),
      });
      if (opts.scopeId) qs.set("scopeId", String(opts.scopeId).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      if (opts.pack) qs.set("packId", String(opts.pack).trim());
      printOut(
        await hubApi(`/api/v1/knowledge/state-boards/board?${qs.toString()}`, { method: "DELETE" }),
        g.json,
      );
    });

  // Captured Skill Seeds (`nous knowledge seeds list`)
  const seedsCmd = knowledgeCmd
    .command("seeds")
    .description("Inspect post-turn captured Skill Seeds queued for crystallization");

  seedsCmd
    .command("list")
    .description("List captured Skill Seeds")
    .option("--status <status>", "Status filter: open|clustered|synthesized|dismissed|all", "all")
    .option("--bot <botId>", "Filter by Bot ID")
    .option("--project <projectId>", "Filter by Project ID")
    .option("--limit <n>", "Max seeds to return (1..200)", "50")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const limit = parseBoundedIntOption(String(opts.limit ?? "50"), "--limit", 1, 200);
      const qs = new URLSearchParams({ limit: String(limit) });
      if (opts.status) qs.set("status", String(opts.status).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.project) qs.set("projectId", String(opts.project).trim());
      printOut(await hubApi(`/api/v1/knowledge/seeds?${qs.toString()}`), g.json);
    });

  // Honest 0-100 Knowledge Health Score (`nous knowledge health`)
  knowledgeCmd
    .command("health")
    .description("Compute the honest 0-100 Knowledge Health Score, grade, KPIs, and warnings")
    .option("--stale-days <n>", "Mark invariants older than N days as stale (default 90)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const params = new URLSearchParams();
      if (opts.staleDays !== undefined) {
        params.set(
          "staleDays",
          String(parseBoundedIntOption(String(opts.staleDays), "--stale-days", 1, 3650)),
        );
      }
      const qs = params.toString() ? `?${params.toString()}` : "";
      printOut(await hubApi(`/api/v1/knowledge/health${qs}`), g.json);
    });

  // Nightly Sleep Reflection & Skill Crystallizer (`nous knowledge reflection run|list`)
  const reflectionCmd = knowledgeCmd
    .command("reflection")
    .description("Run or inspect cross-session Sleep Reflection & 6-Gate Skill Crystallizer runs");

  reflectionCmd
    .command("run")
    .description("Trigger a Sleep Reflection clustering, synthesis, and 6-gate eval run")
    .option("--dry-run", "Preview mined clusters and gate checks without persisting drafts or patches", false)
    .option("--lookback-days <n>", "Lookback window in days (1..30)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {
        dryRun: Boolean(opts.dryRun),
      };
      if (opts.lookbackDays !== undefined) {
        body.lookbackDays = parseBoundedIntOption(
          String(opts.lookbackDays),
          "--lookback-days",
          1,
          30,
        );
      }
      printOut(
        await hubApi("/api/v1/knowledge/reflection/run", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });

  reflectionCmd
    .command("list")
    .description("List recent Sleep Reflection runs and configuration")
    .option("--limit <n>", "Max runs to return (1..200)", "20")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const limit = parseBoundedIntOption(String(opts.limit ?? "20"), "--limit", 1, 200);
      printOut(await hubApi(`/api/v1/knowledge/reflection/runs?limit=${limit}`), g.json);
    });

  // Git-Backed Prompt Templates (`nous templates list|show|create|delete|render`)
  const templatesCmd = program
    .command("templates")
    .description("Manage Git-backed slash prompt templates with variables");

  templatesCmd
    .command("list")
    .description("List built-in, global, and per-bot prompt templates")
    .option("--bot <botId>", "Include per-bot template overrides for a specific Bot")
    .option("--category <category>", "Filter by category (engineering|review|ops|planning|custom)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.bot) params.set("botId", String(opts.bot));
      if (opts.category) params.set("category", String(opts.category));
      const qs = params.toString() ? `?${params.toString()}` : "";
      const res = (await hubApi(`/api/v1/knowledge/templates${qs}`)) as {
        templates: PromptTemplate[];
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.templates?.length) {
        console.log("No prompt templates found.");
        return;
      }
      for (const tpl of res.templates) {
        const varList = tpl.variables.length
          ? ` [${tpl.variables.map((v) => `{{${v.name}}}`).join(", ")}]`
          : "";
        console.log(
          `/${tpl.name} (${tpl.source} · ${tpl.category}) — ${tpl.title}${varList}`,
        );
        if (tpl.description) {
          console.log(`  ${tpl.description}`);
        }
      }
    });

  templatesCmd
    .command("show <slug>")
    .description("Show a prompt template definition and body")
    .option("--bot <botId>", "Resolve template in the context of a specific Bot")
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.bot ? `?botId=${encodeURIComponent(String(opts.bot))}` : "";
      const res = (await hubApi(`/api/v1/knowledge/templates/${encodeURIComponent(slug)}${qs}`)) as {
        template: PromptTemplate;
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      const t = res.template;
      console.log(`/${t.name} — ${t.title} [${t.source} · ${t.category}]`);
      if (t.description) console.log(t.description);
      if (t.variables.length > 0) {
        console.log(
          `Variables: ${t.variables
            .map(
              (v) =>
                `${v.name}${v.required ? "*" : ""}${v.defaultValue !== undefined ? `=${JSON.stringify(v.defaultValue)}` : ""}`,
            )
            .join(", ")}`,
        );
      }
      console.log("---");
      console.log(t.body);
    });

  templatesCmd
    .command("create")
    .description("Create or update a Git-backed prompt template")
    .requiredOption("--name <slug>", "Template slug (lowercase ASCII, digits, - or _)")
    .requiredOption("--title <title>", "Human-readable template title")
    .option("--description <desc>", "Short description", "")
    .option("--category <cat>", "Category: engineering|review|ops|planning|custom", "custom")
    .option("--scope <scope>", "Storage scope: global|bot", "global")
    .option("--bot <botId>", "Target Bot ID or name (required when --scope bot)")
    .option("--default-bot <slug>", "Optional default bot slug hint")
    .option("--body <text>", "Template prompt body (supports {{variable}} placeholders)")
    .option("--file <absPath>", "Read template prompt body from a local file")
    .option(
      "--var <spec>",
      "Optional variable spec (name[:defaultValue][:required]); repeatable",
      collectRepeatedOption,
      [],
    )
    .option("--message <commitMsg>", "Optional Git commit message")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const bodyText =
        typeof opts.file === "string"
          ? readFileSync(opts.file, "utf-8")
          : String(opts.body ?? "");
      if (!bodyText.trim()) {
        throw new Error("Either --body <text> or --file <absPath> must be provided.");
      }
      const variables = Array.isArray(opts.var) && opts.var.length > 0
        ? (opts.var as string[]).map(parseVariableSpec)
        : undefined;
      const res = await hubApi("/api/v1/knowledge/templates", {
        method: "POST",
        body: JSON.stringify({
          name: String(opts.name),
          title: String(opts.title),
          description: String(opts.description ?? ""),
          category: String(opts.category ?? "custom"),
          scope: String(opts.scope ?? "global"),
          ...(opts.bot ? { botId: String(opts.bot) } : {}),
          ...(opts.defaultBot ? { defaultBotSlug: String(opts.defaultBot) } : {}),
          ...(variables ? { variables } : {}),
          ...(opts.message ? { commitMessage: String(opts.message) } : {}),
          body: bodyText,
        }),
      });
      if (g.json) {
        printOut(res, true);
        return;
      }
      const saved = res as { template: PromptTemplate; path: string; commitOid: string };
      console.log(`Saved /${saved.template.name} -> ${saved.path} (${saved.commitOid.slice(0, 7)})`);
    });

  templatesCmd
    .command("delete <slug>")
    .description("Delete a custom Git-backed prompt template (built-in templates are read-only)")
    .option("--scope <scope>", "Storage scope: global|bot", "global")
    .option("--bot <botId>", "Target Bot ID or name (required when --scope bot)")
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams({ scope: String(opts.scope ?? "global") });
      if (opts.bot) params.set("botId", String(opts.bot));
      const res = await hubApi(
        `/api/v1/knowledge/templates/${encodeURIComponent(slug)}?${params.toString()}`,
        { method: "DELETE" },
      );
      if (g.json) {
        printOut(res, true);
        return;
      }
      const deleted = res as { slug: string; path: string; commitOid: string };
      console.log(`Deleted /${deleted.slug} (${deleted.path}, ${deleted.commitOid.slice(0, 7)})`);
    });

  templatesCmd
    .command("render <slug>")
    .description("Render a prompt template with --var key=value substitutions")
    .option("--bot <botId>", "Resolve template in the context of a specific Bot")
    .option("--var <key=value>", "Variable value (repeatable)", collectRepeatedOption, [])
    .action(async (slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.bot ? `?botId=${encodeURIComponent(String(opts.bot))}` : "";
      const res = (await hubApi(`/api/v1/knowledge/templates/${encodeURIComponent(slug)}${qs}`)) as {
        template: PromptTemplate;
      };
      const values = parseKeyValueVars(Array.isArray(opts.var) ? (opts.var as string[]) : []);
      const renderedResult = renderPromptTemplateLocal(res.template, values);
      if (g.json) {
        printOut(
          {
            slug: res.template.name,
            title: res.template.title,
            source: res.template.source,
            ...renderedResult,
          },
          true,
        );
        return;
      }
      if (renderedResult.missingRequired.length > 0) {
        console.error(
          `Warning: missing required variables: ${renderedResult.missingRequired.join(", ")}`,
        );
      }
      console.log(renderedResult.rendered);
    });
}

export function registerDraftsCommand(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const draftsCmd = program.command("drafts").description("Review and promote self-distilled knowledge drafts");
  draftsCmd
    .command("list")
    .option("--status <status>", "Filter by proposed|approved|rejected|applied")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      printOut(await hubApi(`/api/v1/drafts${qs}`), g.json);
    });
  draftsCmd
    .command("approve <draftId>")
    .option("--scope <scope>", "Target scope for skill/invariant drafts: bot|global (defaults to bot-private)")
    .option("--remove-invariants <ids...>", "Optional old invariant IDs to prune when promoting an invariant")
    .action(async (draftId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
          method: "POST",
          body: JSON.stringify({
            approve: true,
            ...(opts.scope ? { scope: opts.scope } : {}),
            ...(opts.removeInvariants ? { removeInvariantIds: opts.removeInvariants } : {}),
          }),
        }),
        g.json,
      );
    });
  draftsCmd.command("reject <draftId>").action(async (draftId: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(
      await hubApi(`/api/v1/drafts/${encodeURIComponent(draftId)}/review`, {
        method: "POST",
        body: JSON.stringify({ approve: false }),
      }),
      g.json,
    );
  });
}
