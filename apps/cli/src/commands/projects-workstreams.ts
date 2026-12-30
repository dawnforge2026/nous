import { readFileSync } from "node:fs";
import { CliError, parseBoundedIntOption, printOut, splitCsv, type CliContext } from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";

export function registerProjectWorkstreamCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const projectsCmd = program.command("projects").description("Manage registered Git projects and one-click worktree sessions");
  projectsCmd.command("list").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/projects"), g.json);
  });
  projectsCmd
    .command("add")
    .alias("create")
    .requiredOption("--name <name>", "Project display name")
    .requiredOption("--node <nodeId>", "Node hosting the repository")
    .requiredOption("--repo <absPath>", "Absolute Git repository path on target node")
    .option("--branch <branch>", "Default base branch", "main")
    .option("--bot <botId>", "Default Bot ID for this project")
    .option(
      "--worktree-pool-root <dir>",
      "Optional pre-warmed Git worktree pool root directory on target node",
    )
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawPoolRoot =
        typeof opts.worktreePoolRoot === "string" ? opts.worktreePoolRoot.trim() : "";
      printOut(
        await hubApi("/api/v1/projects", {
          method: "POST",
          body: JSON.stringify({
            name: opts.name,
            nodeId: opts.node,
            repoPath: normalizeRemotePathInput(opts.repo),
            defaultBranch: opts.branch,
            ...(opts.bot ? { defaultBotId: opts.bot } : {}),
            ...(rawPoolRoot ? { worktreePoolRoot: normalizeRemotePathInput(rawPoolRoot) } : {}),
          }),
        }),
        g.json,
      );
    });
  projectsCmd
    .command("update <projectId>")
    .option("--name <name>")
    .option("--branch <branch>")
    .option("--bot <botId>")
    .option(
      "--worktree-pool-root <dir>",
      "Pre-warmed Git worktree pool root directory on target node (or `clear` to unset)",
    )
    .action(async (projectId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const worktreePoolRootPatch =
        opts.worktreePoolRoot !== undefined
          ? opts.worktreePoolRoot === "" || opts.worktreePoolRoot === "clear"
            ? { worktreePoolRoot: null }
            : { worktreePoolRoot: normalizeRemotePathInput(String(opts.worktreePoolRoot)) }
          : {};
      printOut(
        await hubApi(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            ...(opts.name ? { name: opts.name } : {}),
            ...(opts.branch ? { defaultBranch: opts.branch } : {}),
            ...(opts.bot !== undefined ? { defaultBotId: opts.bot || null } : {}),
            ...worktreePoolRootPatch,
          }),
        }),
        g.json,
      );
    });
  projectsCmd.command("delete <projectId>").action(async (projectId: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi(`/api/v1/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" }), g.json);
  });
  projectsCmd
    .command("session <projectId>")
    .option("--mode <mode>", "new_worktree|main_checkout|existing_worktree", "new_worktree")
    .option("--bot <botId>", "Bot ID override")
    .option("--branch <branch>", "Branch name for new worktree")
    .option("--base <ref>", "Base branch/ref")
    .option("--worktree <dir>", "Existing or custom target worktree path")
    .option("--title <title>", "Human-readable session title")
    .option("--workstream <workstreamId>", "Optional Workstream ID to bind this session to")
    .option("--stage <tag>", "Optional stage tag within the Workstream")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .action(async (projectId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/projects/${encodeURIComponent(projectId)}/sessions`, {
          method: "POST",
          body: JSON.stringify({
            mode: opts.mode,
            ...(opts.bot ? { botId: opts.bot } : {}),
            ...(opts.branch ? { branch: opts.branch } : {}),
            ...(opts.base ? { baseRef: opts.base } : {}),
            ...(opts.worktree ? { worktreePath: normalizeRemotePathInput(opts.worktree) } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.workstream ? { workstreamId: opts.workstream } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
            source: "cli",
          }),
        }),
        g.json,
      );
    });
  const workstreamsCmd = program
    .command("workstreams")
    .alias("workstream")
    .description("Manage multi-Bot workstreams, shared briefs, on-demand docs, staged sessions, and cold archiving");
  workstreamsCmd
    .command("blueprints")
    .description("List built-in workstream blueprints/playbooks with default briefs and starter docs")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/workstreams/blueprints"), g.json);
    });
  workstreamsCmd
    .command("list")
    .description("List workstreams with active session, doc, and worktree counts")
    .option("--status <status>", "Filter by active|archived|all")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      printOut(await hubApi(`/api/v1/workstreams${qs}`), g.json);
    });
  workstreamsCmd
    .command("create")
    .description("Create a new workstream")
    .requiredOption("--title <title>", "Workstream title")
    .option("--blueprint <id>", "Optional built-in blueprint ID (e.g. feature-delivery, bug-investigation, rfc-architecture, release-train)")
    .option("--phase <phase>", "Workstream lifecycle phase: planning|in_progress|verifying|ready_to_archive")
    .option("--coordinator <botId>", "Optional coordinator Bot ID (enforces single-writer briefMd)")
    .option("--brief <md>", "Optional initial shared contract markdown (<= 8 KiB)")
    .option("--brief-file <path>", "Optional local file path to read initial brief markdown")
    .option("--tags <csv>", "Optional comma-separated tags")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const body: Record<string, unknown> = { title: opts.title };
      if (opts.blueprint !== undefined) {
        body.blueprintId = String(opts.blueprint);
      }
      if (opts.phase !== undefined) {
        body.phase = String(opts.phase);
      }
      if (opts.coordinator !== undefined) {
        body.coordinatorBotId =
          opts.coordinator === "clear" || opts.coordinator === "" ? null : opts.coordinator;
      }
      if (typeof opts.briefFile === "string") {
        body.briefMd = readFileSync(opts.briefFile, "utf-8");
      } else if (opts.brief !== undefined) {
        body.briefMd = String(opts.brief);
      }
      if (opts.tags !== undefined) {
        body.tags = splitCsv(opts.tags) ?? [];
      }
      printOut(
        await hubApi("/api/v1/workstreams", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("get <workstreamId>")
    .description("Inspect a workstream, its docs index, sessions, and tracked worktrees")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}`), g.json);
    });
  workstreamsCmd
    .command("trace <workstreamId>")
    .description("Inspect aggregated multi-Bot collaboration topology, FinOps token quadrants, and anomalies for a workstream")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/trace`),
        g.json,
      );
    });
  workstreamsCmd
    .command("update <workstreamId>")
    .description("Update workstream title, phase, coordinator Bot, shared brief, or tags")
    .option("--title <title>", "New workstream title")
    .option("--phase <phase>", "Workstream lifecycle phase: planning|in_progress|verifying|ready_to_archive")
    .option("--coordinator <botId>", "Coordinator Bot ID (or `clear` to unset)")
    .option("--brief <md>", "Updated shared contract markdown (<= 8 KiB)")
    .option("--brief-file <path>", "Read updated brief markdown from a local file")
    .option("--tags <csv>", "Comma-separated tags (empty string clears)")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title;
      if (opts.phase !== undefined) patch.phase = String(opts.phase);
      if (opts.coordinator !== undefined) {
        patch.coordinatorBotId =
          opts.coordinator === "clear" || opts.coordinator === "" ? null : opts.coordinator;
      }
      if (typeof opts.briefFile === "string") {
        patch.briefMd = readFileSync(opts.briefFile, "utf-8");
      } else if (opts.brief !== undefined) {
        patch.briefMd = String(opts.brief);
      }
      if (opts.tags !== undefined) {
        patch.tags = splitCsv(opts.tags) ?? [];
      }
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("bind <workstreamId> <sessionId>")
    .description("Bind an existing session (and optionally its full rootSessionId subtree) to an active workstream")
    .option("--include-subtree", "Also bind the session's entire delegation/rollover subtree", false)
    .action(async (workstreamId: string, sessionId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions/bind`, {
          method: "POST",
          body: JSON.stringify({
            sessionId,
            includeSubtree: Boolean(opts.includeSubtree),
          }),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("delete <workstreamId>")
    .description("Delete a workstream record (detaches sessions/worktrees without removing files on disk)")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}`, { method: "DELETE" }),
        g.json,
      );
    });
  workstreamsCmd
    .command("search <query>")
    .description("Search active/archived workstreams (titles, briefs, docs, closure summaries) via FTS5")
    .option("--status <status>", "Filter by active|archived|all")
    .option("--limit <n>", "Max hits to return")
    .action(async (query: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const params = new URLSearchParams({ q: query });
      if (opts.status) params.set("status", String(opts.status));
      if (opts.limit !== undefined) {
        params.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 200)));
      }
      printOut(await hubApi(`/api/v1/workstreams/search?${params.toString()}`), g.json);
    });
  workstreamsCmd
    .command("session <workstreamId>")
    .description("Create a staged session bound to a workstream (optionally provisioning or reusing a project worktree)")
    .option("--bot <botId>", "Target Bot ID (defaults to workstream coordinator or project default Bot)")
    .option("--title <title>", "Human-readable session title")
    .option("--stage <tag>", "Stage tag (e.g. research, dev, bugfix, review)")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .option("--project <projectId>", "Optional Project ID for worktree provisioning")
    .option("--mode <mode>", "Worktree mode: new_worktree|existing_worktree|main_checkout")
    .option("--branch <branch>", "Branch name for new_worktree")
    .option("--base-ref <ref>", "Base branch/ref for new_worktree")
    .option("--worktree-path <path>", "Existing or custom target worktree path")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/sessions`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.bot ? { botId: opts.bot } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
            ...(opts.project ? { projectId: opts.project } : {}),
            ...(opts.mode ? { mode: opts.mode } : {}),
            ...(opts.branch ? { branch: opts.branch } : {}),
            ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
            ...(opts.worktreePath ? { worktreePath: normalizeRemotePathInput(opts.worktreePath) } : {}),
            source: "cli",
          }),
        }),
        g.json,
      );
    });
  const workstreamDocCmd = workstreamsCmd
    .command("doc")
    .alias("docs")
    .description("Manage on-demand workstream documents (<= 64 KiB each)");
  workstreamDocCmd
    .command("list <workstreamId>")
    .description("List on-demand documents in a workstream")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs`), g.json);
    });
  workstreamDocCmd
    .command("read <workstreamId> <slug>")
    .description("Read an on-demand workstream document by slug")
    .action(async (workstreamId: string, slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
        ),
        g.json,
      );
    });
  workstreamDocCmd
    .command("write <workstreamId> <slug>")
    .description("Create or update an on-demand workstream document")
    .requiredOption("--title <title>", "Document title")
    .option("--content <md>", "Inline markdown content (<= 64 KiB)")
    .option("--file <path>", "Read markdown content from a local file")
    .option("--allow-empty", "Explicitly allow writing an empty document when neither --content nor --file is passed", false)
    .action(async (workstreamId: string, slug: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      if (opts.file === undefined && opts.content === undefined && !opts.allowEmpty) {
        throw new CliError(
          "Either --content <md> or --file <path> is required (or pass --allow-empty to intentionally write an empty document).",
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const contentMd =
        typeof opts.file === "string" ? readFileSync(opts.file, "utf-8") : String(opts.content ?? "");
      printOut(
        await hubApi(
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              title: opts.title,
              contentMd,
            }),
          },
        ),
        g.json,
      );
    });
  workstreamDocCmd
    .command("delete <workstreamId> <slug>")
    .description("Delete an on-demand workstream document")
    .action(async (workstreamId: string, slug: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/docs/${encodeURIComponent(slug)}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });
  workstreamsCmd
    .command("generate-closure <workstreamId>")
    .description("Synthesize structured closure summary and candidate reusable Skill drafts for a workstream")
    .option("--mode <mode>", "deterministic|bot", "deterministic")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/generate-closure-summary`, {
          method: "POST",
          body: JSON.stringify({ mode: opts.mode }),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("archive-preview <workstreamId>")
    .description("Preview closure summary and live Git worktree health before archiving")
    .action(async (workstreamId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/archive-preview`),
        g.json,
      );
    });
  workstreamsCmd
    .command("archive <workstreamId>")
    .description("Freeze brief, archive sessions, index closure summary, and safely reclaim selected worktrees")
    .option("--summary <md>", "Custom closure summary markdown (<= 8 KiB)")
    .option("--summary-file <path>", "Read closure summary markdown from a local file")
    .option("--keep-sessions", "Keep workstream sessions unarchived instead of archiving them", false)
    .option("--cancel-running", "Cancel any currently running sessions in this workstream", false)
    .option("--remove-worktrees <csv>", "Comma-separated worktree IDs to remove")
    .option("--force-worktrees <csv>", "Comma-separated worktree IDs explicitly confirmed for forced removal even if dirty/unmerged")
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const body: Record<string, unknown> = {
        closeSessions: !opts.keepSessions,
        cancelRunningSessions: Boolean(opts.cancelRunning),
      };
      if (typeof opts.summaryFile === "string") {
        body.closureSummary = readFileSync(opts.summaryFile, "utf-8");
      } else if (opts.summary !== undefined) {
        body.closureSummary = String(opts.summary);
      }
      const removeWorktreeIds = splitCsv(opts.removeWorktrees);
      if (removeWorktreeIds && removeWorktreeIds.length > 0) {
        body.removeWorktreeIds = removeWorktreeIds;
      }
      const forceWorktreeIds = splitCsv(opts.forceWorktrees);
      if (forceWorktreeIds && forceWorktreeIds.length > 0) {
        body.forceWorktreeIds = forceWorktreeIds;
      }
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/archive`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  workstreamsCmd
    .command("reopen <workstreamId>")
    .description("Reopen an archived workstream (optionally restoring archived sessions)")
    .option("--restore-sessions", "Also unarchive sessions belonging to this workstream", false)
    .action(async (workstreamId: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/workstreams/${encodeURIComponent(workstreamId)}/reopen`, {
          method: "POST",
          body: JSON.stringify({ restoreSessions: Boolean(opts.restoreSessions) }),
        }),
        g.json,
      );
    });
}
