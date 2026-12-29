import { readFileSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import type { SessionBroadcastResponse } from "@nous/protocol";
import {
  parseBoundedIntOption,
  parseNonNegativeIntOption,
  printOut,
  resolveCliToken,
  splitCsv,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profiles.js";
import { collectRepeatableOption, parseRaceTargetSpec } from "./races.js";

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
  throw new Error("Either `--prompt <text>` (or `--prompt -` for stdin) or `--prompt-file <path>` is required.");
}

interface SessionEventRow {
  seq?: number;
  type?: string;
  runId?: string;
  payload?: Record<string, unknown>;
}

function extractEventList(resp: unknown): SessionEventRow[] {
  if (Array.isArray(resp)) return resp as SessionEventRow[];
  if (resp && typeof resp === "object" && Array.isArray((resp as { events?: unknown }).events)) {
    return (resp as { events: SessionEventRow[] }).events;
  }
  return [];
}

function extractEventText(ev: SessionEventRow): string {
  const p = ev.payload ?? {};
  for (const key of ["finalText", "text", "delta", "message", "error", "reason"] as const) {
    if (typeof p[key] === "string" && p[key]) return p[key] as string;
  }
  return "";
}

export function registerSessionCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const sessCmd = program.command("session").alias("sessions").description("Manage sessions and turns");
  sessCmd
    .command("list")
    .description("List sessions with previews, pin, and archive state")
    .option("--archived", "Show only archived sessions")
    .option("--active", "Show only non-archived sessions")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = opts.archived ? "?archived=true" : opts.active ? "?archived=false" : "";
      printOut(await hubApi(`/api/v1/sessions${qs}`), g.json);
    });
  sessCmd
    .command("create")
    .requiredOption("--bot <botId>")
    .option("--node <nodeId>")
    .option("--entity <key>")
    .option("--title <title>", "Optional human-readable session title")
    .option("--worktree <id>", "Managed worktree ID to enable automatic per-turn checkpoints")
    .option("--workstream <workstreamId>", "Optional Workstream ID to bind this session to")
    .option("--stage <tag>", "Optional stage tag within the Workstream")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({
            botId: opts.bot,
            nodeId: opts.node,
            entityKey: opts.entity,
            title: opts.title,
            worktreeId: opts.worktree,
            ...(opts.workstream ? { workstreamId: opts.workstream } : {}),
            ...(opts.stage ? { stageTag: opts.stage } : {}),
            ...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
          }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("get")
    .description("Inspect a single session including latestPlan, edgeKind, logicalLaneId, rolledOverTo, and peakContextTokens")
    .requiredOption("--session <sessionId>")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}`), g.json);
    });
  sessCmd
    .command("rollover-chain [sessionId]")
    .description("Inspect ordered same-Bot rollover generations, continuity briefs, and token quadrants for a logical lane")
    .option("--session <sessionId>", "Session ID (alternative to positional <sessionId>)")
    .action(async (sessionId: string | undefined, opts: { session?: string }) => {
      const g = program.opts<{ json: boolean }>();
      const resolvedId = (sessionId ?? opts.session ?? "").trim();
      if (!resolvedId) {
        throw new Error("sessionId is required (pass `nous session rollover-chain <sessionId>` or `--session <sessionId>`)");
      }
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(resolvedId)}/rollover-chain`),
        g.json,
      );
    });
  sessCmd
    .command("update")
    .description("Update metadata (title, archive, pin, workstream, stage, context-mode) on an existing session")
    .requiredOption("--session <sessionId>")
    .option("--title <title>", "New human-readable title (empty string clears)")
    .option("--archive", "Mark session as archived")
    .option("--unarchive", "Restore session from archive")
    .option("--pin", "Pin session to top")
    .option("--unpin", "Unpin session")
    .option("--workstream <workstreamId>", "Attach session to a workstream ID (or `clear` to detach)")
    .option("--include-subtree", "When changing --workstream, bind/unbind the entire rootSessionId subtree", false)
    .option("--stage <tag>", "Stage tag within the workstream (or `clear` to unset)")
    .option("--context-mode <mode>", "Workstream context injection mode: standard|minimal")
    .option("--tags <csv>", "Replace session tags with comma-separated list (empty string clears)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title === "" ? null : opts.title;
      if (opts.archive) patch.archived = true;
      if (opts.unarchive) patch.archived = false;
      if (opts.pin) patch.pinned = true;
      if (opts.unpin) patch.pinned = false;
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
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });
  sessCmd
    .command("delete")
    .description("Permanently delete a session and its events/child delegation sessions")
    .requiredOption("--session <sessionId>")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}`, { method: "DELETE" }),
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
    .command("send")
    .requiredOption("--session <sessionId>")
    .requiredOption("--cwd <dir>")
    .option("--prompt <text>", "Prompt text (pass `-` to read from stdin)")
    .option("--prompt-file <path>", "Read UTF-8 prompt text from a local file")
    .option("--request-id <id>", "Idempotency key")
    .option("--artifact <artifactIds...>", "Hub Artifact IDs to attach to this turn (e.g. images/files)")
    .option("--acp-policy <policy>", "Optional per-turn ACP permission policy (auto_l1|strict_ask|bypass)")
    .option(
      "--allow-new-root",
      "Rotate to a fresh root session when ROOT_TOKEN_BUDGET_EXCEEDED (preserves unconsumed child reports and IM bindings)",
      false,
    )
    .option("--wait", "Block until the turn reaches a terminal event (assistant_final|error|cancelled)", false)
    .option("--wait-timeout-sec <n>", "Timeout in seconds when using --wait or --stream (1..3600)", "300")
    .option("--stream", "Wait and stream incremental output until the turn reaches a terminal event", false)
    .option("--sandbox", "Enable OS sandbox for this turn")
    .option("--no-sandbox", "Disable OS sandbox for this turn")
    .action(async (opts, cmd: Command) => {
      const g = program.opts<{ hub?: string; json: boolean }>();
      const promptText = await resolveSessionPromptInput({
        prompt: opts.prompt,
        promptFile: opts.promptFile,
      });
      const shouldWait = Boolean(opts.wait || opts.stream);
      const waitTimeoutSec = shouldWait
        ? parseBoundedIntOption(String(opts.waitTimeoutSec ?? "300"), "--wait-timeout-sec", 1, 3600)
        : 300;
      const encodedSessionId = encodeURIComponent(opts.session);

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
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      const turnResp = (await hubApi(`/api/v1/sessions/${encodedSessionId}/turns`, {
        method: "POST",
        headers: opts.requestId
          ? { "idempotency-key": opts.requestId, "x-caller-id": "cli" }
          : { "x-caller-id": "cli" },
        body: JSON.stringify({
          userPrompt: promptText,
          cwd: normalizeRemotePathInput(opts.cwd),
          ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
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
          : String(opts.session);
      const pollSessionPath = `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/events`;
      const deadline = Date.now() + waitTimeoutSec * 1000;
      const seenEvents: SessionEventRow[] = [];
      let streamedText = false;

      while (Date.now() < deadline) {
        const resp = await hubApi(`${pollSessionPath}?afterSeq=${cursorSeq}&limit=100`);
        const batch = extractEventList(resp);
        for (const ev of batch) {
          if (typeof ev.seq === "number" && ev.seq > cursorSeq) {
            cursorSeq = ev.seq;
          }
          if (targetRunId && ev.runId && ev.runId !== targetRunId) {
            continue;
          }
          seenEvents.push(ev);
          if (opts.stream && !g.json && ev.type === "text_delta") {
            const chunk = extractEventText(ev);
            if (chunk) {
              process.stdout.write(chunk);
              streamedText = true;
            }
          }
          if (ev.type === "assistant_final" || ev.type === "error" || ev.type === "cancelled") {
            if (opts.stream && !g.json) {
              if (ev.type === "assistant_final") {
                if (!streamedText) {
                  const finalText = extractEventText(ev);
                  if (finalText) process.stdout.write(`${finalText}\n`);
                } else {
                  process.stdout.write("\n");
                }
              } else {
                const detail = extractEventText(ev) || ev.type;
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
            if (ev.type === "error" || ev.type === "cancelled") {
              process.exitCode = 1;
            }
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      throw new Error(
        `Timed out waiting for session "${targetSessionId}" turn completion after ${waitTimeoutSec}s`,
      );
    });
  sessCmd
    .command("events")
    .requiredOption("--session <sessionId>")
    .option("--limit <n>", "Max events to return")
    .option("--after-seq <n>", "Return events strictly after this seq cursor (for incremental polling)")
    .option("--before-seq <n>", "Return earlier events strictly before this seq cursor (backwards pagination)")
    .option("--tail <n>", "Return the latest N events in chronological order")
    .option("--include-superseded", "Include post-rollback superseded events")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.tail !== undefined) qs.set("tail", String(opts.tail));
      if (opts.afterSeq !== undefined) qs.set("afterSeq", String(opts.afterSeq));
      if (opts.beforeSeq !== undefined) qs.set("beforeSeq", String(opts.beforeSeq));
      if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
      else if (opts.tail === undefined) qs.set("limit", "100");
      if (opts.includeSuperseded) qs.set("includeSuperseded", "1");
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/events?${qs.toString()}`),
        g.json,
      );
    });
  sessCmd
    .command("commands <sessionId>")
    .description("Inspect provider-native ACP slash commands, modes, extra config options, and goal state for a session")
    .action(async (sessionId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/native-capabilities`),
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
    .command("compact <sessionId>")
    .description("Trigger a clean native ACP /compact turn on an idle session to compress context occupancy")
    .option("--cwd <dir>", "Optional working directory override")
    .option("--request-id <id>", "Optional Idempotency-Key header")
    .action(async (sessionId: string, opts: { cwd?: string; requestId?: string }) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId.trim())}/compact`, {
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
    .command("switch-model")
    .requiredOption("--session <sessionId>")
    .requiredOption("--model <model>")
    .option("--provider <provider>")
    .option("--effort <effort>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/switch-model`, {
          method: "POST",
          body: JSON.stringify({ provider: opts.provider, model: opts.model, effort: opts.effort }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("steer")
    .description("Send live mid-turn steering instruction (and optional artifacts) to an in-flight session run")
    .requiredOption("--session <sessionId>")
    .option("--text <text>", "Steering instruction text")
    .option("--artifact <artifactIds...>", "Optional Hub Artifact IDs to attach")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const artifacts = Array.isArray(opts.artifact)
        ? (opts.artifact as string[]).map((artifactId) => ({ artifactId }))
        : undefined;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/steer`, {
          method: "POST",
          body: JSON.stringify({
            ...(opts.text ? { text: opts.text } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("cancel")
    .requiredOption("--session <sessionId>")
    .option("--reason <reason>", "Cancellation reason", "cli_cancelled")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(opts.session)}/cancel`, {
          method: "POST",
          body: JSON.stringify({ reason: opts.reason }),
        }),
        g.json,
      );
    });
  sessCmd
    .command("fork <sessionId>")
    .description("Non-destructively fork a session (optionally at an earlier turn or with a CoW cloned worktree)")
    .option("--at-turn <n>", "Turn index to fork at (defaults to latest turn)")
    .option("--title <title>", "Optional custom title for the forked session")
    .option("--clone-worktree", "Clone the session's Git worktree using CoW into a new independent branch", false)
    .option("--branch <name>", "Branch name for the cloned worktree (implies --clone-worktree when combined)")
    .option("--target <path>", "Optional target path for the cloned worktree")
    .option("--no-uncommitted", "Exclude uncommitted working-tree changes when cloning the worktree")
    .option("--provider <provider>", "Optional provider override for the forked session")
    .option("--model <model>", "Optional model override for the forked session")
    .option("--effort <effort>", "Optional effort override for the forked session (low|medium|high|xhigh)")
    .action(async (sessionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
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
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sessionId)}/fork`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  sessCmd
    .command("fork-race")
    .description("Fork an existing session at turn N into 2..6 isolated race lanes")
    .requiredOption("--session <sessionId>", "Source session ID to fork from")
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
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const rawTargets: string[] = Array.isArray(opts.target) ? opts.target : [];
      if (rawTargets.length < 2 || rawTargets.length > 6) {
        throw new Error(`Expected 2..6 --target flags (got ${rawTargets.length}).`);
      }
      const targets = rawTargets.map((spec, idx) => parseRaceTargetSpec(spec, idx));
      const atTurn =
        opts.atTurn !== undefined ? parseNonNegativeIntOption(opts.atTurn, "--at-turn") : undefined;
      const result = await hubApi(
        `/api/v1/sessions/${encodeURIComponent(String(opts.session).trim())}/fork-race`,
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
    .command("export")
    .description("Export a secret-redacted session transcript (Markdown, JSONL, or Trace JSON bundle)")
    .requiredOption("--session <sessionId>", "Session ID to export")
    .option("--format <format>", "Export format: markdown|jsonl|trace_bundle", "markdown")
    .option("--chain", "Include the full ordered rollover chain (default true)", true)
    .option("--no-chain", "Export only the single specified session without rollover chain")
    .option("--out <file>", "Write exported output to a local file instead of stdout")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; token?: string; json: boolean }>();
      const sessionId = String(opts.session).trim();
      const format = String(opts.format ?? "markdown").trim();
      const includeChain = opts.chain !== false;
      const qs = new URLSearchParams({
        format,
        includeRolloverChain: includeChain ? "true" : "false",
      });
      const bearer = resolveCliToken(g.token);
      const url = `${g.hub.replace(/\/$/, "")}/api/v1/sessions/${encodeURIComponent(sessionId)}/export?${qs.toString()}`;
      const res = await fetch(url, {
        headers: bearer ? { authorization: `Bearer ${bearer}` } : undefined,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text}`);
      }
      if (opts.out) {
        const outPath = String(opts.out);
        writeFileSync(outPath, text, "utf-8");
        if (g.json) {
          printOut(
            {
              ok: true,
              sessionId,
              format,
              includeRolloverChain: includeChain,
              out: outPath,
              bytes: Buffer.byteLength(text, "utf-8"),
            },
            true,
          );
        } else {
          console.log(
            `Exported session ${sessionId} (${format}) to ${outPath} (${Buffer.byteLength(text, "utf-8")} bytes)`,
          );
        }
        return;
      }
      if (g.json) {
        if (format === "trace_bundle") {
          printOut(JSON.parse(text), true);
        } else {
          printOut({ sessionId, format, includeRolloverChain: includeChain, content: text }, true);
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
      if (opts.limit !== undefined) qs.set("limit", String(Number(opts.limit)));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/approvals${suffix}`), g.json);
    });
  const jobsCmd = program.command("jobs").description("Dismiss acknowledged failed/stalled execution jobs");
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
    .requiredOption("--decision <decision>", "allow_once|allow_session|allow_tree|reject")
    .option("--by <actor>", "Approver identity", "owner-cli")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/approvals/${encodeURIComponent(opts.approval)}/resolve`, {
          method: "POST",
          body: JSON.stringify({
            sessionId: opts.session,
            decision: opts.decision,
            resolvedBy: opts.by,
          }),
        }),
        g.json,
      );
    });

  const grantsCmd = program
    .command("approval-grants")
    .description("List or revoke persisted Soft L2 approval grants (lane / tree / bot)");
  grantsCmd
    .command("list")
    .option("--session <sessionId>", "List active grants applicable to a session")
    .option("--bot <botId>", "Filter grants by Bot ID or name")
    .option("--scope-kind <kind>", "Filter by scope kind: lane|tree|bot")
    .option("--scope-id <id>", "Filter by exact scope ID")
    .option("--include-expired", "Include expired grants", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.session) qs.set("sessionId", String(opts.session).trim());
      if (opts.bot) qs.set("botId", String(opts.bot).trim());
      if (opts.scopeKind) qs.set("scopeKind", String(opts.scopeKind).trim());
      if (opts.scopeId) qs.set("scopeId", String(opts.scopeId).trim());
      if (opts.includeExpired) qs.set("includeExpired", "true");
      const query = qs.toString();
      printOut(await hubApi(`/api/v1/approval-grants${query ? `?${query}` : ""}`), g.json);
    });
  grantsCmd
    .command("revoke <grantId>")
    .description("Revoke an active Soft L2 approval grant by ID")
    .action(async (grantId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/approval-grants/${encodeURIComponent(grantId)}`, {
          method: "DELETE",
        }),
        g.json,
      );
    });
}
