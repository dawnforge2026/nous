import { readFileSync } from "node:fs";
import { printOut, type CliContext } from "../cli-helpers.js";

export function registerKnowledgeCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  program
    .command("search <query>")
    .description("Search bilingual Chinese + code history via FTS5 trigram")
    .option("--bot <botId>", "Filter hits to sessions owned by a specific Bot")
    .option("--workstream <workstreamId>", "Filter hits to sessions belonging to a specific Workstream")
    .option("--no-archived", "Exclude archived sessions from search results")
    .option("--limit <n>", "Max hits to return")
    .action(async (query: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams({ q: query });
      if (opts.bot) params.set("botId", opts.bot);
      if (opts.workstream) params.set("workstreamId", opts.workstream);
      if (opts.archived === false) params.set("includeArchived", "false");
      if (opts.limit !== undefined) params.set("limit", String(Number(opts.limit)));
      printOut(await hubApi(`/api/v1/search?${params.toString()}`), g.json);
    });
  const knowledgeCmd = program.command("knowledge").description("Inspect three-layer knowledge registry");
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
    .option("--message <commitMsg>", "Optional Git commit message")
    .option("--confirm-global", "Explicitly confirm editing a global knowledge file", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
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
      if (opts.limit !== undefined) params.set("limit", String(Number(opts.limit)));
      else params.set("limit", "20");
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
    .option("--stale-days <n>", "Mark invariants older than N days as stale (default 90)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams();
      if (opts.staleDays !== undefined) params.set("staleDays", String(Number(opts.staleDays)));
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
        ...(opts.maxDrafts !== undefined ? { maxDrafts: Number(opts.maxDrafts) } : {}),
      };
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId)}/distill-trajectory`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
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
