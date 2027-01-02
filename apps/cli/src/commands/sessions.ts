import { readFileSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import {
  EffortLevelSchema,
  ParentWakeupModeSchema,
  SessionPermissionModeSchema,
  type EffortLevel,
  type ParentWakeupMode,
  type SessionBroadcastResponse,
  type SessionPermissionMode,
} from "@nous/protocol";
import {
  CliError,
  parseBoundedIntOption,
  parseNonNegativeIntOption,
  printOut,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";
import { collectRepeatableOption, parseRaceTargetSpec } from "./races.js";

function resolveSessionIdArg(
  positional: string | undefined,
  flag: string | undefined,
  cmdLabel: string,
): string {
  const pos = positional?.trim() ?? "";
  const opt = flag?.trim() ?? "";
  if (pos && opt && pos !== opt) {
    throw new CliError(
      `Conflicting session IDs provided ("${pos}" vs "--session ${opt}"). Pass either positional <sessionId> or --session <sessionId>.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  const resolved = pos || opt;
  if (!resolved) {
    throw new CliError(
      `sessionId is required (pass \`nous session ${cmdLabel} <sessionId>\` or \`--session <sessionId>\`).`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return resolved;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function resolveSessionPromptInput(opts: {
  prompt?: string;
  promptFile?: string;
}): Promise<string> {
  if (opts.promptFile) {
    const content = readFileSync(opts.promptFile, "utf-8");
    if (!content.trim()) {
      throw new Error(`Prompt file "${opts.promptFile}" is empty.`);
    }
    return content;
  }
  if (opts.prompt === "-") {
    const content = await readStdinText();
    if (!content.trim()) {
      throw new Error("Stdin prompt (`--prompt -`) is empty.");
    }
    return content;
  }
  if (typeof opts.prompt === "string" && opts.prompt.length > 0) {
    return opts.prompt;
  }
  throw new CliError(
    "Either `--prompt <text>` (or `--prompt -` for stdin) or `--prompt-file <path>` is required.",
    { code: "CLI_USAGE_ERROR", exitCode: 2 },
  );
}

interface SessionEventRow {
  seq?: number;
  kind?: string;
  type?: string;
  turnIndex?: number;
  runId?: string;
  payload?: Record<string, unknown>;
}

function getEventKind(ev: SessionEventRow): string | undefined {
  return ev.kind ?? ev.type;
}

function isCancelledEvent(ev: SessionEventRow): boolean {
  const kind = getEventKind(ev);
  if (kind === "cancelled") return true;
  if (kind === "job_state" && ev.payload?.state === "cancelled") return true;
  return false;
}

function isTerminalTurnEvent(ev: SessionEventRow): "assistant_final" | "error" | "cancelled" | null {
  const kind = getEventKind(ev);
  if (kind === "assistant_final") return "assistant_final";
  if (kind === "error") return "error";
  if (isCancelledEvent(ev)) return "cancelled";
  return null;
}

function extractEventList(resp: unknown): SessionEventRow[] {
  if (Array.isArray(resp)) return resp as SessionEventRow[];
  if (resp && typeof resp === "object" && Array.isArray((resp as { events?: unknown }).events)) {
    return (resp as { events: SessionEventRow[] }).events;
  }
  return [];
}

function extractLiveText(resp: unknown): string | undefined {
  if (resp && typeof resp === "object" && typeof (resp as { liveText?: unknown }).liveText === "string") {
    return (resp as { liveText: string }).liveText;
  }
  return undefined;
}

function extractEventText(ev: SessionEventRow): string {
  const p = ev.payload ?? {};
  for (const key of ["finalText", "text", "delta", "message", "error", "reason"] as const) {
    if (typeof p[key] === "string" && p[key]) return p[key] as string;
  }
  return "";
}

function parsePermissionModeOption(
  raw: string,
  opts?: { allowClear?: boolean },
): SessionPermissionMode | null {
  const trimmed = String(raw).trim();
  if (
    opts?.allowClear &&
    (trimmed === "" || trimmed.toLowerCase() === "clear" || trimmed.toLowerCase() === "inherit")
  ) {
    return null;
  }
  const parsed = SessionPermissionModeSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --permission-mode "${raw}". Expected one of: ${SessionPermissionModeSchema.options.join(", ")}${opts?.allowClear ? ", inherit, clear" : ""}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

function parseParentWakeupModeOption(raw: string): ParentWakeupMode {
  const trimmed = String(raw).trim();
  const parsed = ParentWakeupModeSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new CliError(
      `Invalid --parent-wakeup-mode "${raw}". Expected one of: ${ParentWakeupModeSchema.options.join(", ")}.`,
      { code: "CLI_USAGE_ERROR", exitCode: 2 },
    );
  }
  return parsed.data;
}

export function registerSessionCommands(ctx: CliContext): void {
  const { program, hubApi, hubFetchRaw } = ctx;

  const sessCmd = program.command("session").alias("sessions").description("Manage sessions and turns");
  sessCmd
    .command("list")
    .description("List sessions with previews, pin, and archive state")
    .option("--archived", "Show only archived sessions")
    .option("--active", "Show only non-archived sessions")
    .option("--bot <botId>", "Filter sessions owned by a specific Bot ID or name")
    .option("--workstream <workstreamId>", "Filter sessions bound to a specific Workstream ID")
    .option("--include-sidechats", "Include unlisted contextual sidechat sessions", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.archived) qs.set("archived", "true");
      else if (opts.active) qs.set("archived", "false");
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.workstream) qs.set("workstreamId", String(opts.workstream).trim());
      if (opts.includeSidechats) qs.set("includeSidechats", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/sessions${suffix}`), g.json);
    });
  sessCmd
    .command("create")
    .requiredOption("--bot <botId>")
    .option("--node <nodeId>")
    .option("--provider <id>", "Optional ACP provider override (e.g. agy-acp, claude-acp, codex-acp, pi-acp)")
    .option("--model <id>", "Optional model override")
    .option("--effort <level>", "Optional effort override (off|minimal|low|medium|high|xhigh|max)")
    .option("--permission-mode <mode>", "Optional session permission mode override (full_access|auto_edit|ask|read_only)")
    .option("--entity <key>")
    .option("--title <title>", "Optional human-readable session title")
    .option("--worktree <id>", "Managed worktree ID to enable automatic per-turn checkpoints")
    .option("--workstream <workstreamId>", "Optional Workstream ID to bind this session to")
    .option("--stage <tag>", "Optional stage tag within the Workstream")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .option("--parent-wakeup-mode <mode>", "Parent wakeup policy for delegated child sessions (delegated_only|always|muted)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const permissionMode =
        opts.permissionMode !== undefined
          ? (parsePermissionModeOption(String(opts.permissionMode)) ?? undefined)
          : undefined;
      const parentWakeupMode =
        opts.parentWakeupMode !== undefined
          ? parseParentWakeupModeOption(String(opts.parentWakeupMode))
          : undefined;
      printOut(
        await hubApi("/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({
            botId: opts.bot,
            nodeId: opts.node,
            ...(opts.provider ? { provider: String(opts.provider).trim() } : {}),
            ...(opts.model ? { model: String(opts.model).trim() } : {}),
            ...(opts.effort ? { effort: String(opts.effort).trim() } : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
            entityKey: opts.entity,
            title: opts.title,
            worktreeId: opts.worktree,
            ...(opts.workstream ? { workstreamId: opts.workstream } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
            ...(parentWakeupMode !== undefined ? { parentWakeupMode } : {}),
          }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("get [sessionId]")
    .description("Inspect a single session including latestPlan, edgeKind, logicalLaneId, rolledOverTo, and peakContextTokens")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "get");
      printOut(await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}`), g.json);
    });
  sessCmd
    .command("hydrate [sessionId]")
    .description(
      "Fetch single-RTT session hydration bundle (session, events, rolloverChain, queuedTurns, nativeCapabilities, activeWakeups, races, pending approvals/decisions/takeovers)",
    )
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--tail <n>", "Return the last N events (1..2000; default 200 when --turns-limit is omitted)")
    .option("--turns-limit <n>", "Limit returned events to the last N turns (1..50)")
    .option("--max-events <n>", "Upper cap on returned events when --turns-limit is set (1..2000)")
    .option("--include-superseded", "Include rolled-back/superseded events", false)
    .option("--include-subagent-details", "Include granular internal subagent execution events", false)
    .action(
      async (
        sessionId: string | undefined,
        opts: {
          session?: string;
          tail?: string;
          turnsLimit?: string;
          maxEvents?: string;
          includeSuperseded?: boolean;
          includeSubagentDetails?: boolean;
        },
      ) => {
        const g = program.opts<{ json: boolean }>();
        const resolvedId = resolveSessionIdArg(sessionId, opts.session, "hydrate");
        const qs = new URLSearchParams();
        if (opts.tail !== undefined) {
          qs.set("tail", String(parseBoundedIntOption(opts.tail, "--tail", 1, 2000)));
        }
        if (opts.turnsLimit !== undefined) {
          qs.set("turnsLimit", String(parseBoundedIntOption(opts.turnsLimit, "--turns-limit", 1, 50)));
        }
        if (opts.maxEvents !== undefined) {
          qs.set("maxEvents", String(parseBoundedIntOption(opts.maxEvents, "--max-events", 1, 2000)));
        }
        if (opts.includeSuperseded) qs.set("includeSuperseded", "true");
        if (opts.includeSubagentDetails) qs.set("includeSubagentDetails", "true");
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        printOut(
          await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/hydrate${suffix}`),
          g.json,
        );
      },
    );
  sessCmd
    .command("rollover-chain [sessionId]")
    .description("Inspect ordered same-Bot rollover generations, continuity briefs, and token quadrants for a logical lane")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "rollover-chain");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/rollover-chain`),
        g.json,
      );
    });
  sessCmd
    .command("update [sessionId]")
    .description("Update metadata (title, archive, pin, workstream, stage, context-mode) on an existing session")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--title <title>", "New human-readable title (empty string clears)")
    .option("--archive", "Mark session as archived")
    .option("--unarchive", "Restore session from archive")
    .option("--pin", "Pin session to top")
    .option("--unpin", "Unpin session")
    .option("--workstream <workstreamId>", "Attach session to a workstream ID (or `clear` to detach)")
    .option("--include-subtree", "When changing --workstream, bind/unbind the entire rootSessionId subtree", false)
    .option("--stage <tag>", "Stage tag within the workstream (or `clear` to unset)")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .option("--parent-wakeup-mode <mode>", "Parent wakeup policy for delegated child sessions (delegated_only|always|muted)")
    .option("--permission-mode <mode>", "Session permission mode override (full_access|auto_edit|ask|read_only|inherit|clear)")
    .option("--tags <csv>", "Replace session tags with comma-separated list (empty string clears)")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "update");
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title === "" ? null : opts.title;
      if (opts.archive) patch.archived = true;
      if (opts.unarchive) patch.archived = false;
      if (opts.pin) patch.pinned = true;
      if (opts.unpin) patch.pinned = false;
      if (opts.permissionMode !== undefined) {
        patch.permissionMode = parsePermissionModeOption(String(opts.permissionMode), {
          allowClear: true,
        });
      }
      if (opts.tags !== undefined) {
        patch.tags = splitCsv(opts.tags) ?? [];
      }
      if (opts.workstream !== undefined) {
        patch.workstreamId = opts.workstream === "clear" || opts.workstream === "" ? null : opts.workstream;
        if (opts.includeSubtree) patch.includeSubtree = true;
      }
      if (opts.stage !== undefined) {
        patch.stageTag = opts.stage === "clear" || opts.stage === "" ? null : opts.stage;
      }
      if (opts.contextMode !== undefined) {
        patch.contextMode = opts.contextMode;
      }
      if (opts.parentWakeupMode !== undefined) {
        patch.parentWakeupMode = parseParentWakeupModeOption(String(opts.parentWakeupMode));
      }
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });
  sessCmd
    .command("delete [sessionId]")
    .description("Permanently delete a session and its events/child delegation sessions")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "delete");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}`, { method: "DELETE" }),
        g.json,
      );
    });
  sessCmd
    .command("clear-plan [sessionId]")
    .description("Dismiss and clear a lingering latestPlan checklist on a session (idempotent)")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "clear-plan");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/plan`, {
          method: "DELETE",
        }),
        g.json,
      );
    });
  sessCmd
    .command("broadcast")
    .description("Broadcast the same prompt concurrently to 2..6 Bots or heterogeneous CLI/Model lanes")
    .option("--bots <id1,id2,...>", "Comma-separated list of 2..6 unique Bot IDs or names (legacy mode)")
    .option(
      "--target <spec>",
      "Repeatable lane spec: <bot>[:<provider>[:<model>[:<effort>]]] (allows duplicate Bot for same-Bot model/CLI racing)",
      collectRepeatableOption,
      [],
    )
    .requiredOption("--prompt <text>", "Prompt text to send concurrently to all selected lanes")
    .option("--title <title>", "Optional shared base title for the created sessions")
    .option("--workstream <workstreamId>", "Optional Workstream ID to bind created sessions to")
    .option("--project <projectId>", "Optional Project ID to bind created sessions to")
    .option(
      "--isolation <mode>",
      "Workspace isolation mode: auto_isolated|cow_clone|new_worktree|shared_readonly",
    )
    .option("--base-ref <ref>", "Optional Git base ref for isolated lane worktrees")
    .option("--blind", "Enable Blind Mode (hide lane identities until revealed)", false)
    .option("--parent-session <sessionId>", "Optional parent session ID for inline Race Card & barrier wakeup")
    .option("--artifact <artifactIds...>", "Optional Hub Artifact IDs to attach to every broadcast turn")
    .option("--request-id <id>", "Optional Idempotency-Key header for safe retries")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawTargets: string[] = Array.isArray(opts.target) ? opts.target : [];
      const botIds = opts.bots ? (splitCsv(opts.bots) ?? []) : [];
      if (rawTargets.length === 0 && botIds.length === 0) {
        throw new Error("Either --target (2..6 times) or --bots <id1,id2,...> is required.");
      }
      if (rawTargets.length > 0 && (rawTargets.length < 2 || rawTargets.length > 6)) {
        throw new Error(`Invalid --target count: expected 2..6 lanes (got ${rawTargets.length}).`);
      }
      if (rawTargets.length === 0 && (botIds.length < 2 || botIds.length > 6)) {
        throw new Error(
          `Invalid --bots "${opts.bots}": expected 2..6 comma-separated unique Bot IDs (got ${botIds.length}).`,
        );
      }
      const prompt = String(opts.prompt ?? "").trim();
      if (!prompt) {
        throw new Error("--prompt must be a non-empty string.");
      }
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      const targets =
        rawTargets.length > 0
          ? rawTargets.map((spec, idx) => parseRaceTargetSpec(spec, idx))
          : undefined;
      const result = (await hubApi("/api/v1/sessions/broadcast", {
        method: "POST",
        headers: opts.requestId
          ? { "idempotency-key": String(opts.requestId), "x-caller-id": "cli" }
          : { "x-caller-id": "cli" },
        body: JSON.stringify({
          ...(targets ? { targets } : { botIds }),
          prompt,
          ...(opts.title ? { title: String(opts.title).trim() } : {}),
          ...(opts.workstream ? { workstreamId: String(opts.workstream).trim() } : {}),
          ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
          ...(opts.isolation ? { isolationMode: String(opts.isolation).trim() } : {}),
          ...(opts.baseRef ? { baseRef: String(opts.baseRef).trim() } : {}),
          ...(opts.blind ? { blindMode: true } : {}),
          ...(opts.parentSession ? { parentSessionId: String(opts.parentSession).trim() } : {}),
          ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
        }),
      })) as SessionBroadcastResponse;

      if (g.json) {
        printOut(result, true);
        return;
      }

      const lines = [
        `Broadcast ${result.broadcastId}${result.raceId ? ` (race=${result.raceId})` : ""}: created ${result.created.length} session(s), ${result.errors.length} error(s)`,
        ...result.created.map(
          (item) =>
            `  ✓ ${item.label ?? item.botName} (${item.botId}) -> session=${item.sessionId} run=${item.runId} status=${item.status}`,
        ),
        ...result.errors.map(
          (err) => `  ✗ ${err.botName ?? err.botId} (${err.botId}): ${err.error}`,
        ),
      ];
      printOut(lines.join("\n"), false);
    });
  sessCmd
    .command("send [sessionId]")
    .description("Submit a user turn to a session (optionally staging with --queue, blocking with --wait, or streaming with --stream)")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--cwd <dir>", "Optional working directory override (defaults to session worktree or bot homeDir)")
    .option("--prompt <text>", "Prompt text (pass `-` to read from stdin)")
    .option("--prompt-file <path>", "Read UTF-8 prompt text from a local file")
    .option("--queue", "Stage the prompt in the session follow-up queue instead of interrupting an active turn", false)
    .option("--request-id <id>", "Idempotency key")
    .option("--artifact <artifactIds...>", "Hub Artifact IDs to attach to this turn (e.g. images/files)")
    .option("--effort <level>", "Optional per-turn effort override (off|minimal|low|medium|high|xhigh|max)")
    .option("--fast", "Enable per-turn fast mode override (applies only to this turn)", false)
    .option("--permission-mode <mode>", "Optional per-turn permission mode override (full_access|auto_edit|ask|read_only)")
    .option("--acp-policy <policy>", "Legacy alias: per-turn ACP permission policy (auto_l1|strict_ask|bypass); prefer --permission-mode")
    .option(
      "--allow-new-root",
      "Rotate to a fresh root session when ROOT_TOKEN_BUDGET_EXCEEDED (preserves unconsumed child reports and IM bindings)",
      false,
    )
    .option("--wait", "Block until the turn reaches a terminal event (assistant_final|error|cancelled)", false)
    .option("--wait-timeout-sec <n>", "Timeout in seconds when using --wait or --stream (1..3600)", "300")
    .option("--stream", "Wait and stream incremental output until the turn reaches a terminal event", false)
    .option("--client-message-id <id>", "Optional client message deduplication ID echoed on the receipt and user_msg event (max 128 chars)")
    .option("--sandbox", "Enable OS sandbox for this turn")
    .option("--no-sandbox", "Disable OS sandbox for this turn")
    .action(async (sessionId: string | undefined, opts, cmd: Command) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedSessionId = resolveSessionIdArg(sessionId, opts.session, "send");
      const promptText = await resolveSessionPromptInput({
        prompt: opts.prompt,
        promptFile: opts.promptFile,
      });
      const encodedSessionId = encodeURIComponent(resolvedSessionId);
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;

      if (opts.queue) {
        const queuedResp = await hubApi(`/api/v1/sessions/${encodedSessionId}/queue`, {
          method: "POST",
          headers: { "x-caller-id": "cli" },
          body: JSON.stringify({
            userPrompt: promptText,
            ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          }),
        });
        printOut(queuedResp, g.json);
        return;
      }

      const shouldWait = Boolean(opts.wait || opts.stream);
      const waitTimeoutSec = shouldWait
        ? parseBoundedIntOption(String(opts.waitTimeoutSec ?? "300"), "--wait-timeout-sec", 1, 3600)
        : 300;

      let cursorSeq = 0;
      if (shouldWait) {
        try {
          const tailResp = await hubApi(`/api/v1/sessions/${encodedSessionId}/events?tail=1`);
          const tailEvents = extractEventList(tailResp);
          const lastSeq = tailEvents[tailEvents.length - 1]?.seq;
          if (typeof lastSeq === "number" && Number.isFinite(lastSeq)) {
            cursorSeq = lastSeq;
          }
        } catch {
          // Best-effort baseline seq lookup
        }
      }

      const explicitSandbox =
        cmd.getOptionValueSource("sandbox") === "cli" ? Boolean(opts.sandbox) : undefined;
      let validatedEffort: EffortLevel | undefined;
      if (opts.effort !== undefined) {
        const parsedEffort = EffortLevelSchema.safeParse(String(opts.effort).trim());
        if (!parsedEffort.success) {
          throw new CliError(
            `Invalid --effort "${String(opts.effort)}". Expected one of: ${EffortLevelSchema.options.join(", ")}.`,
            { code: "CLI_USAGE_ERROR", exitCode: 2 },
          );
        }
        validatedEffort = parsedEffort.data;
      }
      let validatedPermissionMode: SessionPermissionMode | undefined;
      if (opts.permissionMode !== undefined) {
        validatedPermissionMode = parsePermissionModeOption(String(opts.permissionMode)) ?? undefined;
      }
      const turnResp = (await hubApi(`/api/v1/sessions/${encodedSessionId}/turns`, {
        method: "POST",
        headers: opts.requestId
          ? { "idempotency-key": opts.requestId, "x-caller-id": "cli" }
          : { "x-caller-id": "cli" },
        body: JSON.stringify({
          userPrompt: promptText,
          ...(opts.clientMessageId ? { clientMessageId: String(opts.clientMessageId).trim() } : {}),
          ...(opts.cwd ? { cwd: normalizeRemotePathInput(String(opts.cwd)) } : {}),
          ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          ...(validatedEffort !== undefined ? { effort: validatedEffort } : {}),
          ...(opts.fast ? { fast: true } : {}),
          ...(validatedPermissionMode !== undefined ? { permissionMode: validatedPermissionMode } : {}),
          ...(opts.acpPolicy ? { acpPermissionPolicy: opts.acpPolicy } : {}),
          ...(opts.allowNewRoot ? { allowNewRootOnBudgetExceeded: true } : {}),
          ...(explicitSandbox !== undefined ? { useSandbox: explicitSandbox } : {}),
        }),
      })) as Record<string, unknown>;

      if (!shouldWait) {
        printOut(turnResp, g.json);
        return;
      }

      const targetRunId =
        typeof turnResp?.runId === "string" && turnResp.runId.trim()
          ? turnResp.runId.trim()
          : undefined;
      const targetSessionId =
        typeof turnResp?.sessionId === "string" && turnResp.sessionId.trim()
          ? turnResp.sessionId.trim()
          : resolvedSessionId;
      const targetTurnIndex =
        typeof turnResp?.turnIndex === "number" && Number.isFinite(turnResp.turnIndex)
          ? turnResp.turnIndex
          : undefined;

      // Reset cursorSeq when --allow-new-root or auto-rollover rotated onto a fresh session!
      if (targetSessionId !== resolvedSessionId) {
        cursorSeq = 0;
      }

      const pollSessionPath = `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/events`;
      const deadline = Date.now() + waitTimeoutSec * 1000;
      const seenEvents: SessionEventRow[] = [];
      let printedLiveText = "";

      while (Date.now() < deadline) {
        const resp = await hubApi(`${pollSessionPath}?afterSeq=${cursorSeq}&limit=100`);

        // Stream liveText diff (Hub keeps ephemeral deltas out of SQLite events[] per Rule 4)
        if (opts.stream && !g.json) {
          const liveText = extractLiveText(resp);
          if (liveText) {
            if (liveText.length > printedLiveText.length && liveText.startsWith(printedLiveText)) {
              const delta = liveText.slice(printedLiveText.length);
              if (delta) {
                process.stdout.write(delta);
                printedLiveText = liveText;
              }
            } else if (printedLiveText.length === 0) {
              process.stdout.write(liveText);
              printedLiveText = liveText;
            }
          }
        }

        const batch = extractEventList(resp);
        for (const ev of batch) {
          if (typeof ev.seq === "number" && ev.seq > cursorSeq) {
            cursorSeq = ev.seq;
          }
          if (targetRunId && ev.runId && ev.runId !== targetRunId) {
            continue;
          }
          if (
            targetTurnIndex !== undefined &&
            typeof ev.turnIndex === "number" &&
            ev.turnIndex < targetTurnIndex
          ) {
            continue;
          }
          seenEvents.push(ev);

          const terminalKind = isTerminalTurnEvent(ev);
          if (terminalKind) {
            if (opts.stream && !g.json) {
              if (terminalKind === "assistant_final") {
                const finalText = extractEventText(ev);
                if (finalText) {
                  if (printedLiveText.length === 0) {
                    process.stdout.write(`${finalText}\n`);
                  } else if (finalText.startsWith(printedLiveText)) {
                    const remaining = finalText.slice(printedLiveText.length);
                    process.stdout.write(`${remaining}\n`);
                  } else {
                    process.stdout.write("\n");
                  }
                } else if (printedLiveText.length > 0) {
                  process.stdout.write("\n");
                }
              } else {
                if (printedLiveText.length > 0) {
                  process.stdout.write("\n");
                }
                const detail = extractEventText(ev) || terminalKind;
                console.error(detail);
              }
            } else {
              printOut(
                g.json
                  ? { turn: turnResp, terminalEvent: ev, events: seenEvents }
                  : extractEventText(ev) || JSON.stringify(ev, null, 2),
                g.json,
              );
            }
            if (terminalKind === "error" || terminalKind === "cancelled") {
              process.exitCode = 1;
            }
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      throw new CliError(
        `Timed out waiting for session "${targetSessionId}" turn completion after ${waitTimeoutSec}s`,
        { code: "TURN_WAIT_TIMEOUT", exitCode: 1 },
      );
    });
  sessCmd
    .command("events [sessionId]")
    .description("List persisted events for a session (supports --tail, --after-seq, --before-seq)")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--limit <n>", "Max events to return")
    .option("--after-seq <n>", "Return events strictly after this seq cursor (for incremental polling)")
    .option("--before-seq <n>", "Return earlier events strictly before this seq cursor (backwards pagination)")
    .option("--tail <n>", "Return the latest N events in chronological order")
    .option("--include-superseded", "Include post-rollback superseded events")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "events");
      const qs = new URLSearchParams();
      if (opts.tail !== undefined) {
        qs.set("tail", String(parseBoundedIntOption(opts.tail, "--tail", 1, 2000)));
      }
      if (opts.afterSeq !== undefined) {
        qs.set("afterSeq", String(parseNonNegativeIntOption(opts.afterSeq, "--after-seq")));
      }
      if (opts.beforeSeq !== undefined) {
        qs.set("beforeSeq", String(parseNonNegativeIntOption(opts.beforeSeq, "--before-seq")));
      }
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 2000)));
      } else if (opts.tail === undefined) {
        qs.set("limit", "100");
      }
      if (opts.includeSuperseded) qs.set("includeSuperseded", "1");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/events?${qs.toString()}`),
        g.json,
      );
    });
  sessCmd
    .command("commands [sessionId]")
    .description("Inspect provider-native ACP slash commands, modes, extra config options, and goal state for a session")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "commands");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/native-capabilities`),
        g.json,
      );
    });
  sessCmd
    .command("mode <sessionId> <modeId>")
    .description("Switch the native ACP mode for a session (persisted and applied live when warm; L0 write modes blocked)")
    .action(async (sessionId: string, modeId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/mode`, {
          method: "POST",
          body: JSON.stringify({ modeId: modeId.trim() }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("config-option <sessionId> <configId> <value>")
    .description("Set a provider-specific native ACP config option for a session (persisted and applied live when warm)")
    .action(async (sessionId: string, configId: string, value: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/config-option`, {
          method: "POST",
          body: JSON.stringify({ configId: configId.trim(), value }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("compact [sessionId]")
    .description("Trigger a clean native ACP /compact turn on an idle session to compress context occupancy")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--cwd <dir>", "Optional working directory override")
    .option("--request-id <id>", "Optional Idempotency-Key header")
    .action(async (sessionId: string | undefined, opts: { session?: string; cwd?: string; requestId?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "compact");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/compact`, {
          method: "POST",
          headers: opts.requestId
            ? { "idempotency-key": opts.requestId, "x-caller-id": "cli:compact" }
            : { "x-caller-id": "cli:compact" },
          body: JSON.stringify({
            ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
          }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("switch-model [sessionId]")
    .description("Hot-switch the active provider, model, or effort on a session")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .requiredOption("--model <model>")
    .option("--provider <provider>")
    .option("--effort <effort>", "Effort override: off|minimal|low|medium|high|xhigh|max")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "switch-model");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/switch-model`, {
          method: "POST",
          body: JSON.stringify({ provider: opts.provider, model: opts.model, effort: opts.effort }),
        }),
        g.json,
      );
    });
  const queueCmd = sessCmd
    .command("queue")
    .description("Manage non-interrupting follow-up prompt queue for a session");
  queueCmd
    .command("list <sessionId>")
    .description("List queued follow-up prompts and pause state for a session")
    .action(async (sessionId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue`),
        g.json,
      );
    });
  queueCmd
    .command("add <sessionId>")
    .description("Enqueue a follow-up prompt (with optional artifacts/cwd) for a session")
    .option("--prompt <text>", "Prompt text (pass `-` to read from stdin)")
    .option("--prompt-file <path>", "Read UTF-8 prompt text from a local file")
    .option("--cwd <dir>", "Optional working directory for the queued turn")
    .option("--artifact <artifactIds...>", "Optional Hub Artifact IDs to attach")
    .action(async (sessionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const promptText = await resolveSessionPromptInput({
        prompt: opts.prompt,
        promptFile: opts.promptFile,
      });
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue`, {
          method: "POST",
          headers: { "x-caller-id": "cli" },
          body: JSON.stringify({
            userPrompt: promptText,
            ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          }),
        }),
        g.json,
      );
    });
  queueCmd
    .command("edit <sessionId> <itemId>")
    .description("Edit prompt text and/or reorder position (0-indexed) of a queued follow-up item")
    .option("--prompt <text>", "Updated prompt text")
    .option("--position <n>", "Updated 0-indexed queue position")
    .action(async (sessionId: string, itemId: string, opts: { prompt?: string; position?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {};
      if (opts.prompt !== undefined) body.userPrompt = opts.prompt;
      if (opts.position !== undefined) {
        body.position = parseNonNegativeIntOption(opts.position, "--position");
      }
      if (Object.keys(body).length === 0) {
        throw new Error("At least one of --prompt or --position is required.");
      }
      printOut(
        await hubApi(
          `/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue/${encodeURIComponent(itemId.trim())}`,
          {
            method: "PATCH",
            body: JSON.stringify(body),
          },
        ),
        g.json,
      );
    });
  queueCmd
    .command("remove <sessionId> <itemId>")
    .description("Remove a queued follow-up item by ID")
    .action(async (sessionId: string, itemId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(
          `/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue/${encodeURIComponent(itemId.trim())}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });
  queueCmd
    .command("clear <sessionId>")
    .description("Clear all queued follow-up items and reset queue pause state for a session")
    .action(async (sessionId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue`, {
          method: "DELETE",
        }),
        g.json,
      );
    });
  queueCmd
    .command("resume <sessionId>")
    .description("Resume a paused follow-up queue and immediately dispatch the next item if idle")
    .option("--cwd <dir>", "Optional working directory override when dispatching immediately")
    .action(async (sessionId: string, opts: { cwd?: string }) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue/resume`, {
          method: "POST",
          headers: { "x-caller-id": "cli:queue_resume" },
          body: JSON.stringify({
            ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
          }),
        }),
        g.json,
      );
    });
  queueCmd
    .command("promote <sessionId> <itemId>")
    .description("Atomically remove a queued follow-up item and inject it into the active run via live steer")
    .option("--strategy <strategy>", "Steer strategy: auto | interrupt | followup")
    .action(async (sessionId: string, itemId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const strategy = typeof opts.strategy === "string" ? opts.strategy.trim() : undefined;
      if (strategy && !["auto", "interrupt", "followup"].includes(strategy)) {
        throw new Error(`Invalid --strategy "${strategy}" (expected auto | interrupt | followup)`);
      }
      printOut(
        await hubApi(
          `/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/queue/${encodeURIComponent(itemId.trim())}/promote-steer`,
          {
            method: "POST",
            ...(strategy ? { body: JSON.stringify({ strategy }) } : {}),
          },
        ),
        g.json,
      );
    });

  sessCmd
    .command("steer [sessionId]")
    .description("Send live mid-turn steering instruction (and optional artifacts) to an in-flight session run")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--text <text>", "Steering instruction text")
    .option("--strategy <strategy>", "Steer strategy: auto | interrupt | followup", "auto")
    .option("--steer-id <steerId>", "Existing queued steerId to upgrade (e.g. with --strategy interrupt)")
    .option("--artifact <artifactIds...>", "Optional Hub Artifact IDs to attach")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "steer");
      const strategy = typeof opts.strategy === "string" ? opts.strategy.trim() : "auto";
      if (!["auto", "interrupt", "followup"].includes(strategy)) {
        throw new Error(`Invalid --strategy "${strategy}" (expected auto | interrupt | followup)`);
      }
      const steerId = typeof opts.steerId === "string" && opts.steerId.trim() ? opts.steerId.trim() : undefined;
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/steer`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.text ? { text: opts.text } : {}),
            ...(strategy !== "auto" ? { strategy } : {}),
            ...(steerId ? { steerId } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("cancel [sessionId]")
    .description("Cancel an active in-flight session run")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--reason <reason>", "Cancellation reason", "cli_cancelled")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "cancel");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/cancel`, {
          method: "POST",
          body: JSON.stringify({ reason: opts.reason }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("retry <sessionId>")
    .description("Retry the most recent user turn on an idle/failed session")
    .option("--cwd <dir>", "Optional working directory override")
    .option("--sandbox", "Enable OS sandbox for the retried turn")
    .option("--no-sandbox", "Disable OS sandbox for the retried turn")
    .action(async (sessionId: string, opts, cmd: Command) => {
      const g = program.opts<{ json: boolean }>();
      const explicitSandbox =
        cmd.getOptionValueSource("sandbox") === "cli" ? Boolean(opts.sandbox) : undefined;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/retry`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.cwd ? { cwd: normalizeRemotePathInput(String(opts.cwd)) } : {}),
            ...(explicitSandbox !== undefined ? { useSandbox: explicitSandbox } : {}),
          }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("subagents <sessionId>")
    .description("List subagent summaries for a session or inspect events for a specific subagent")
    .option("--subagent <subagentId>", "Inspect persisted events for a specific subagent ID")
    .option("--turn <n>", "Filter summaries by non-negative turn index")
    .option("--only-errors", "When --subagent is set, return only error events", false)
    .option("--tail <n>", "When --subagent is set, return latest N events")
    .option("--limit <n>", "When --subagent is set, max events to return")
    .option("--include-superseded", "When --subagent is set, include superseded events", false)
    .action(async (sessionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const encodedSid = encodeURIComponent(sessionId.trim());
      if (opts.subagent) {
        const qs = new URLSearchParams();
        if (opts.onlyErrors) qs.set("onlyErrors", "1");
        if (opts.tail !== undefined) {
          qs.set("tail", String(parseBoundedIntOption(String(opts.tail), "--tail", 1, 2000)));
        }
        if (opts.limit !== undefined) {
          qs.set("limit", String(parseBoundedIntOption(String(opts.limit), "--limit", 1, 2000)));
        }
        if (opts.includeSuperseded) qs.set("includeSuperseded", "1");
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        printOut(
          await hubApi(
            `/api/v1/sessions/${encodedSid}/subagents/${encodeURIComponent(String(opts.subagent).trim())}/events${suffix}`,
          ),
          g.json,
        );
        return;
      }
      const qs = new URLSearchParams();
      if (opts.turn !== undefined) {
        qs.set("turnIndex", String(parseNonNegativeIntOption(String(opts.turn), "--turn")));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/sessions/${encodedSid}/subagents${suffix}`), g.json);
    });
  sessCmd
    .command("fork [sessionId]")
    .description("Non-destructively fork a session (optionally at an earlier turn or with a CoW cloned worktree)")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--at-turn <n>", "Turn index to fork at (defaults to latest turn)")
    .option("--title <title>", "Optional custom title for the forked session")
    .option("--clone-worktree", "Clone the session's Git worktree using CoW into a new independent branch", false)
    .option("--branch <name>", "Branch name for the cloned worktree (implies --clone-worktree when combined)")
    .option("--target <path>", "Optional target path for the cloned worktree")
    .option("--no-uncommitted", "Exclude uncommitted working-tree changes when cloning the worktree")
    .option("--provider <provider>", "Optional provider override for the forked session")
    .option("--model <model>", "Optional model override for the forked session")
    .option("--effort <effort>", "Optional effort override for the forked session (low|medium|high|xhigh|max)")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "fork");
      const atTurn =
        opts.atTurn !== undefined ? parseNonNegativeIntOption(opts.atTurn, "--at-turn") : undefined;
      const body: Record<string, unknown> = {
        ...(atTurn !== undefined ? { atTurn } : {}),
        ...(opts.title ? { title: String(opts.title).trim() } : {}),
        ...(opts.cloneWorktree ? { cloneWorktree: true } : {}),
        ...(opts.branch ? { newBranch: String(opts.branch).trim() } : {}),
        ...(opts.target ? { targetWorktreePath: normalizeRemotePathInput(String(opts.target)) } : {}),
        ...(opts.uncommitted === false ? { includeUncommitted: false } : {}),
        ...(opts.provider ? { provider: String(opts.provider).trim() } : {}),
        ...(opts.model ? { model: String(opts.model).trim() } : {}),
        ...(opts.effort ? { effort: String(opts.effort).trim() } : {}),
      };
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/fork`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  sessCmd
    .command("fork-race [sessionId]")
    .description("Fork an existing session at turn N into 2..6 isolated race lanes")
    .option("--session <sessionId>", "Source session ID to fork from (alternative to positional <sessionId>)")
    .option("--at-turn <n>", "Turn index to fork at (defaults to latest turn)")
    .option(
      "--target <spec>",
      "Repeatable lane spec: <bot>[:<provider>[:<model>[:<effort>]]] (2..6 times)",
      collectRepeatableOption,
      [],
    )
    .option("--prompt <text>", "Optional initial prompt dispatched concurrently to forked lanes")
    .option("--title <title>", "Optional race title")
    .option("--isolation <mode>", "Workspace isolation mode: auto_isolated|cow_clone|new_worktree|shared_readonly")
    .option("--blind", "Enable Blind Mode until revealed", false)
    .option("--no-uncommitted", "Exclude uncommitted working-tree changes when cloning worktrees")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "fork-race");
      const rawTargets: string[] = Array.isArray(opts.target) ? opts.target : [];
      if (rawTargets.length < 2 || rawTargets.length > 6) {
        throw new CliError(`Expected 2..6 --target flags (got ${rawTargets.length}).`, {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const targets = rawTargets.map((spec, idx) => parseRaceTargetSpec(spec, idx));
      const atTurn =
        opts.atTurn !== undefined ? parseNonNegativeIntOption(opts.atTurn, "--at-turn") : undefined;
      const result = await hubApi(
        `/api/v1/sessions/${encodeURIComponent(resolvedId)}/fork-race`,
        {
          method: "POST",
          headers: { "x-caller-id": "cli" },
          body: JSON.stringify({
            targets,
            ...(atTurn !== undefined ? { atTurn } : {}),
            ...(opts.prompt ? { prompt: String(opts.prompt).trim() } : {}),
            ...(opts.title ? { title: String(opts.title).trim() } : {}),
            ...(opts.isolation ? { isolationMode: String(opts.isolation).trim() } : {}),
            ...(opts.blind ? { blindMode: true } : {}),
            ...(opts.uncommitted === false ? { includeUncommitted: false } : {}),
          }),
        },
      );
      printOut(result, g.json);
    });
  sessCmd
    .command("promote-to-room [sessionId]")
    .description("Promote an existing session into a multi-bot collaboration room (group or council)")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .option("--kind <kind>", "Room kind: group|council")
    .option("--title <title>", "Optional title for the created collaboration room")
    .option("--floor-policy <policy>", "Floor policy: directed|council|open")
    .option("--bots <csv>", "Comma-separated Bot IDs or names to invite into the room")
    .option("--objective <text>", "Initial room goal objective")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "promote-to-room");
      const kind = opts.kind !== undefined ? String(opts.kind).trim() : undefined;
      if (kind && kind !== "group" && kind !== "council") {
        throw new CliError(`Invalid --kind "${kind}". Expected one of: group, council.`, {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const floorPolicy =
        opts.floorPolicy !== undefined ? String(opts.floorPolicy).trim() : undefined;
      if (floorPolicy && !["directed", "council", "open"].includes(floorPolicy)) {
        throw new CliError(
          `Invalid --floor-policy "${floorPolicy}". Expected one of: directed, council, open.`,
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      const memberBots =
        opts.bots !== undefined ? (splitCsv(String(opts.bots)) ?? []) : undefined;
      const result = await hubApi(
        `/api/v1/sessions/${encodeURIComponent(resolvedId)}/promote-to-room`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(kind ? { kind } : {}),
            ...(opts.title ? { title: String(opts.title).trim() } : {}),
            ...(floorPolicy ? { floorPolicy } : {}),
            ...(memberBots && memberBots.length > 0 ? { memberBots } : {}),
            ...(opts.objective ? { objective: String(opts.objective).trim() } : {}),
          }),
        },
      );
      printOut(result, g.json);
    });
  sessCmd
    .command("export [sessionId]")
    .description(
      "Export a secret-redacted session transcript (Markdown, JSONL, Trace JSON bundle, or interactive HTML replay)",
    )
    .option("--session <sessionId>", "Session ID to export (alternative to positional <sessionId>)")
    .option("--format <format>", "Export format: markdown|jsonl|trace_bundle|html_report", "markdown")
    .option("--chain", "Include the full ordered rollover chain (default true)", true)
    .option("--no-chain", "Export only the single specified session without rollover chain")
    .option("--out <file>", "Write exported output to a local file instead of stdout")
    .action(async (sessionId: string | undefined, opts) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = resolveSessionIdArg(sessionId, opts.session, "export");
      const format = String(opts.format ?? "markdown").trim();
      const includeChain = opts.chain !== false;
      const qs = new URLSearchParams({
        format,
        includeRolloverChain: includeChain ? "true" : "false",
      });
      const res = await hubFetchRaw(
        `/api/v1/sessions/${encodeURIComponent(resolvedId)}/export?${qs.toString()}`,
      );
      const text = await res.text();
      if (opts.out) {
        const outPath = String(opts.out);
        writeFileSync(outPath, text, "utf-8");
        if (g.json) {
          printOut(
            {
              ok: true,
              sessionId: resolvedId,
              format,
              includeRolloverChain: includeChain,
              out: outPath,
              bytes: Buffer.byteLength(text, "utf-8"),
            },
            true,
          );
        } else {
          console.log(
            `Exported session ${resolvedId} (${format}) to ${outPath} (${Buffer.byteLength(text, "utf-8")} bytes)`,
          );
        }
        return;
      }
      if (g.json) {
        if (format === "trace_bundle") {
          printOut(JSON.parse(text), true);
        } else {
          printOut(
            { sessionId: resolvedId, format, includeRolloverChain: includeChain, content: text },
            true,
          );
        }
        return;
      }
      process.stdout.write(text);
    });
  sessCmd
    .command("tag <sessionId>")
    .description("Add, remove, or set normalized tags on a session")
    .option("--add <tag>", "Add a tag (repeatable or comma-separated)", collectRepeatableOption, [] as string[])
    .option("--remove <tag>", "Remove a tag (repeatable or comma-separated)", collectRepeatableOption, [] as string[])
    .option("--set <csv>", "Replace all tags with a comma-separated list (empty clears)")
    .action(
      async (
        sessionId: string,
        opts: { add?: string[]; remove?: string[]; set?: string },
      ) => {
        const g = program.opts<{ json: boolean }>();
        const sid = sessionId.trim();
        const addList = (opts.add ?? []).flatMap((v) => splitCsv(v) ?? []);
        const removeList = (opts.remove ?? []).flatMap((v) => splitCsv(v) ?? []);
        let nextTags: string[];

        if (opts.set !== undefined) {
          nextTags = splitCsv(opts.set) ?? [];
        } else {
          if (addList.length === 0 && removeList.length === 0) {
            throw new Error("Provide at least one of --add <tag>, --remove <tag>, or --set <csv>.");
          }
          const current = (await hubApi(`/api/v1/sessions/${encodeURIComponent(sid)}`)) as {
            session?: { tags?: string[] };
          };
          const removeSet = new Set(
            removeList.map((t) => t.trim().replace(/\s+/g, "-").toLowerCase()).filter(Boolean),
          );
          const merged = [
            ...(Array.isArray(current.session?.tags) ? current.session!.tags : []),
            ...addList,
          ];
          nextTags = merged.filter((t) => {
            const norm = t.trim().replace(/\s+/g, "-").toLowerCase();
            return norm.length > 0 && !removeSet.has(norm);
          });
        }

        const updated = (await hubApi(`/api/v1/sessions/${encodeURIComponent(sid)}`, {
          method: "PATCH",
          body: JSON.stringify({ tags: nextTags }),
        })) as { session?: { tags?: string[] } };
        printOut(
          {
            ...updated,
            tags: updated.session?.tags ?? nextTags,
          },
          g.json,
        );
      },
    );

  sessCmd
    .command("bulk")
    .description("Perform safe bulk operations on up to 100 sessions with partial-skip reporting")
    .requiredOption("--action <action>", "archive|unarchive|delete|add_tag|remove_tag")
    .requiredOption("--ids <csv>", "Comma-separated session IDs (1..100)")
    .option("--tag <tag>", "Tag name (required for add_tag / remove_tag)")
    .option("--cancel-pending-wakeups", "Cancel pending wakeups when archiving", false)
    .action(
      async (opts: {
        action: string;
        ids: string;
        tag?: string;
        cancelPendingWakeups?: boolean;
      }) => {
        const g = program.opts<{ json: boolean }>();
        const sessionIds = splitCsv(opts.ids) ?? [];
        if (sessionIds.length === 0) {
          throw new Error("--ids must contain at least one session ID");
        }
        const action = String(opts.action).trim();
        printOut(
          await hubApi("/api/v1/sessions/bulk", {
            method: "POST",
            body: JSON.stringify({
              sessionIds,
              action,
              ...(opts.tag ? { tag: String(opts.tag).trim() } : {}),
              ...(opts.cancelPendingWakeups ? { cancelPendingWakeups: true } : {}),
            }),
          }),
          g.json,
        );
      },
    );

  const bookmarksCmd = program
    .command("bookmarks")
    .alias("bookmark")
    .description("Manage server-synced per-turn bookmarks");
  bookmarksCmd
    .command("list")
    .description("List turn bookmarks (optionally filtered by session or query)")
    .option("--session <sessionId>", "Filter bookmarks by session ID")
    .option("-q, --query <q>", "Filter bookmarks by note or session title")
    .option("--limit <n>", "Maximum bookmarks to return", "200")
    .action(async (opts: { session?: string; query?: string; limit?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      if (opts.query) qs.set("q", String(opts.query).trim());
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 500)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/bookmarks${suffix}`), g.json);
    });
  bookmarksCmd
    .command("add [sessionId] [turnIndex]")
    .description("Add or update a server-synced turn bookmark")
    .option("--session <sessionId>", "Target session ID")
    .option("--turn <n>", "Turn index (non-negative integer)")
    .option("--note <text>", "Optional bookmark note")
    .action(
      async (
        sessionIdArg: string | undefined,
        turnIndexArg: string | undefined,
        opts: { session?: string; turn?: string; note?: string },
      ) => {
        const g = program.opts<{ json: boolean }>();
        const sid = (opts.session ?? sessionIdArg ?? "").trim();
        const rawTurn = opts.turn ?? turnIndexArg;
        if (!sid) throw new Error("sessionId is required (`--session <sessionId>` or positional)");
        if (rawTurn === undefined) {
          throw new Error("turnIndex is required (`--turn <n>` or positional)");
        }
        const turnIndex = parseNonNegativeIntOption(String(rawTurn), "--turn");
        printOut(
          await hubApi(`/api/v1/sessions/${encodeURIComponent(sid)}/bookmarks`, {
            method: "POST",
            body: JSON.stringify({
              turnIndex,
              ...(opts.note !== undefined ? { note: String(opts.note) } : {}),
            }),
          }),
          g.json,
        );
      },
    );
  bookmarksCmd
    .command("remove [sessionId] [turnIndex]")
    .description("Remove a server-synced turn bookmark")
    .option("--session <sessionId>", "Target session ID")
    .option("--turn <n>", "Turn index (non-negative integer)")
    .action(
      async (
        sessionIdArg: string | undefined,
        turnIndexArg: string | undefined,
        opts: { session?: string; turn?: string },
      ) => {
        const g = program.opts<{ json: boolean }>();
        const sid = (opts.session ?? sessionIdArg ?? "").trim();
        const rawTurn = opts.turn ?? turnIndexArg;
        if (!sid) throw new Error("sessionId is required (`--session <sessionId>` or positional)");
        if (rawTurn === undefined) {
          throw new Error("turnIndex is required (`--turn <n>` or positional)");
        }
        const turnIndex = parseNonNegativeIntOption(String(rawTurn), "--turn");
        printOut(
          await hubApi(
            `/api/v1/sessions/${encodeURIComponent(sid)}/bookmarks/${encodeURIComponent(String(turnIndex))}`,
            { method: "DELETE" },
          ),
          g.json,
        );
      },
    );

  const approvalsCmd = program.command("approvals").description("Inspect pending L2 approval requests");
  approvalsCmd
    .command("list")
    .option("--session <sessionId>", "Filter pending approvals by session ID")
    .option("--limit <n>", "Maximum approvals to return", "50")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 500)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/approvals${suffix}`), g.json);
    });
  const jobsCmd = program.command("jobs").description("Retry or dismiss failed/stalled execution jobs");
  jobsCmd
    .command("retry <jobId>")
    .description("Retry a failed or stalled execution job")
    .action(async (jobId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/jobs/${encodeURIComponent(jobId.trim())}/retry`, { method: "POST" }),
        g.json,
      );
    });
  jobsCmd
    .command("dismiss <jobId>")
    .description("Dismiss a single failed/stalled job from Needs You")
    .action(async (jobId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/jobs/${encodeURIComponent(jobId)}/dismiss`, { method: "POST" }),
        g.json,
      );
    });
  jobsCmd
    .command("dismiss-failed")
    .description("Dismiss all (or selected) failed/stalled jobs from Needs You")
    .option("--ids <csv>", "Optional comma-separated job IDs to dismiss")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const jobIds = splitCsv(opts.ids);
      printOut(
        await hubApi("/api/v1/jobs/dismiss-failed", {
          method: "POST",
          body: JSON.stringify(jobIds && jobIds.length > 0 ? { jobIds } : {}),
        }),
        g.json,
      );
    });
  program
    .command("approve")
    .requiredOption("--approval <approvalId>")
    .requiredOption("--session <sessionId>")
    .requiredOption(
      "--decision <decision>",
      "allow_once|allow_session|reject (legacy allow_tree maps to allow_session)",
    )
    .option("--by <actor>", "Approver identity", "owner-cli")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const rawDecision = String(opts.decision ?? "").trim();
      const canonicalDecision = rawDecision === "allow_tree" ? "allow_session" : rawDecision;
      if (
        canonicalDecision !== "allow_once" &&
        canonicalDecision !== "allow_session" &&
        canonicalDecision !== "reject"
      ) {
        throw new CliError(
          `Invalid --decision "${rawDecision}". Expected one of: allow_once, allow_session, reject.`,
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      printOut(
        await hubApi(`/api/v1/approvals/${encodeURIComponent(opts.approval)}/resolve`, {
          method: "POST",
          body: JSON.stringify({
            sessionId: opts.session,
            decision: canonicalDecision,
            resolvedBy: opts.by,
          }),
        }),
        g.json,
      );
    });
}
