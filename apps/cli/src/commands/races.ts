import type {
  EffortLevel,
  SessionBroadcastResponse,
  SessionRaceDiffsResponse,
  SessionRaceFollowupResponse,
  SessionRaceRecord,
  SessionRaceTarget,
  SessionRaceWinnerResponse,
} from "@nous/protocol";
import { CliError, parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

const VALID_EFFORT_LEVELS: readonly EffortLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * Parses repeatable `--target <bot>[:<provider>[:<model>[:<effort>]]]` CLI specs
 * into structured `SessionRaceTarget` objects.
 * Preserves colon-containing model IDs (e.g. `ollama/qwen2.5:32b`, `openrouter/model:free`)
 * by splitting prefix segments from the left and checking whether the trailing `:` token is a
 * valid canonical `EffortLevel`.
 */
export function parseRaceTargetSpec(raw: string, index = 0): SessionRaceTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError(`Invalid --target at position ${index + 1}: must be non-empty`, {
      code: "CLI_USAGE_ERROR",
      exitCode: 2,
    });
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return { botId: trimmed };
  }

  const botId = trimmed.slice(0, firstColon).trim();
  if (!botId) {
    throw new CliError(`Invalid --target "${raw}": botId segment is required`, {
      code: "CLI_USAGE_ERROR",
      exitCode: 2,
    });
  }

  const afterBot = trimmed.slice(firstColon + 1);
  const secondColon = afterBot.indexOf(":");
  if (secondColon === -1) {
    const provider = afterBot.trim() || undefined;
    return {
      botId,
      ...(provider ? { provider } : {}),
    };
  }

  const provider = afterBot.slice(0, secondColon).trim() || undefined;
  const afterProvider = afterBot.slice(secondColon + 1);

  let model: string | undefined;
  let effort: EffortLevel | undefined;

  const lastColon = afterProvider.lastIndexOf(":");
  if (lastColon !== -1) {
    const tail = afterProvider.slice(lastColon + 1).trim();
    const head = afterProvider.slice(0, lastColon).trim();
    if (tail && VALID_EFFORT_LEVELS.includes(tail as EffortLevel)) {
      model = head || undefined;
      effort = tail as EffortLevel;
    } else if (!head && tail) {
      throw new CliError(
        `Invalid effort "${tail}" in --target "${raw}": expected ${VALID_EFFORT_LEVELS.join("|")}`,
        { code: "CLI_USAGE_ERROR", exitCode: 2 },
      );
    } else {
      model = afterProvider.trim() || undefined;
    }
  } else {
    model = afterProvider.trim() || undefined;
  }

  return {
    botId,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function collectRepeatableOption(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

function formatRaceHuman(race: SessionRaceRecord): string {
  const blindActive = race.blindMode && !race.blindRevealedAt;
  const lines = [
    `Race ${race.id}: ${race.title} [status=${race.status}, isolation=${race.isolationMode}${
      race.blindMode ? `, blind=${blindActive ? "hidden" : "revealed"}` : ""
    }${race.winnerLaneId ? `, winner=${race.winnerLaneId}` : ""}]`,
    ...race.lanes.map((lane) => {
      const display = blindActive ? lane.blindAlias : `${lane.label} (${lane.provider}/${lane.model})`;
      const wt = lane.branchName ? ` branch=${lane.branchName}` : "";
      const tok = (lane.totalInputTokens ?? 0) + (lane.totalOutputTokens ?? 0);
      const sec = Math.round((lane.elapsedMs ?? 0) / 100) / 10;
      return `  [${lane.laneId}] ${lane.status}/${lane.sessionStatus ?? "idle"} · ${display} · session=${lane.sessionId} · ${sec}s · ${tok} tok${wt}`;
    }),
  ];
  return lines.join("\n");
}

export function registerRaceCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const racesCmd = program
    .command("races")
    .alias("race")
    .description("Manage Multi-Lane Races / A-B Model & Bot Comparisons");

  racesCmd
    .command("create")
    .description("Launch a 2..6 lane race (same-Bot heterogeneous CLI/Model/Effort or mixed multi-Bot)")
    .option(
      "--target <spec>",
      "Repeatable lane spec: <bot>[:<provider>[:<model>[:<effort>]]] (2..6 times)",
      collectRepeatableOption,
      [],
    )
    .requiredOption("--prompt <text>", "Prompt text dispatched concurrently to all lanes")
    .option("--title <title>", "Optional race title")
    .option("--project <projectId>", "Optional Project ID/name (enables mandatory per-lane isolated Git worktrees)")
    .option("--workstream <workstreamId>", "Optional Workstream ID")
    .option(
      "--isolation <mode>",
      "Workspace isolation mode: auto_isolated|cow_clone|new_worktree|shared_readonly",
      "auto_isolated",
    )
    .option("--base-ref <ref>", "Optional Git base ref for isolated worktrees")
    .option("--blind", "Enable Blind Mode (hide model identities as Candidate A..F until revealed)", false)
    .option("--parent-session <sessionId>", "Optional parent session ID for inline Race Card & barrier wakeup")
    .option("--wake-policy <policy>", "Barrier wake policy when --parent-session is set: wait_all_or_error|wait_all|immediate")
    .option("--request-id <id>", "Optional Idempotency-Key header")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const rawTargets: string[] = Array.isArray(opts.target) ? opts.target : [];
      if (rawTargets.length < 2 || rawTargets.length > 6) {
        throw new Error(`Expected 2..6 --target flags (got ${rawTargets.length}).`);
      }
      const targets = rawTargets.map((spec, idx) => parseRaceTargetSpec(spec, idx));
      const result = (await hubApi("/api/v1/races", {
        method: "POST",
        headers: opts.requestId
          ? { "idempotency-key": String(opts.requestId), "x-caller-id": "cli" }
          : { "x-caller-id": "cli" },
        body: JSON.stringify({
          targets,
          prompt: String(opts.prompt).trim(),
          ...(opts.title ? { title: String(opts.title).trim() } : {}),
          ...(opts.project ? { projectId: String(opts.project).trim() } : {}),
          ...(opts.workstream ? { workstreamId: String(opts.workstream).trim() } : {}),
          ...(opts.isolation ? { isolationMode: String(opts.isolation).trim() } : {}),
          ...(opts.baseRef ? { baseRef: String(opts.baseRef).trim() } : {}),
          ...(opts.blind ? { blindMode: true } : {}),
          ...(opts.parentSession ? { parentSessionId: String(opts.parentSession).trim() } : {}),
          ...(opts.wakePolicy ? { wakePolicy: String(opts.wakePolicy).trim() } : {}),
        }),
      })) as SessionBroadcastResponse;

      if (g.json) {
        printOut(result, true);
        return;
      }
      if (result.race) {
        printOut(formatRaceHuman(result.race), false);
      } else {
        printOut(`Race ${result.raceId ?? result.broadcastId}: created ${result.created.length} lane(s)`, false);
      }
    });

  racesCmd
    .command("list")
    .description("List recent Multi-Lane Races")
    .option("--parent-session <sessionId>", "Filter by parent session ID")
    .option("--workstream <workstreamId>", "Filter by workstream ID")
    .option("--status <status>", "Filter by status: running|completed|decided|archived|all")
    .option("--limit <n>", "Max races to return", "30")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.parentSession) qs.set("parentSessionId", String(opts.parentSession).trim());
      if (opts.workstream) qs.set("workstreamId", String(opts.workstream).trim());
      if (opts.status) qs.set("status", String(opts.status).trim());
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 200)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(`/api/v1/races${suffix}`)) as { races: SessionRaceRecord[] };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.races || res.races.length === 0) {
        printOut("No races found.", false);
        return;
      }
      printOut(res.races.map(formatRaceHuman).join("\n\n"), false);
    });

  racesCmd
    .command("get <raceId>")
    .description("Inspect a single Multi-Lane Race and its lane telemetry")
    .action(async (raceId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/races/${encodeURIComponent(raceId)}`)) as {
        race: SessionRaceRecord;
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRaceHuman(res.race), false);
    });

  racesCmd
    .command("followup <raceId>")
    .description("Broadcast a follow-up prompt concurrently to all active (non-eliminated) lanes")
    .requiredOption("--prompt <text>", "Follow-up prompt text")
    .option("--lanes <csv>", "Optional comma-separated subset of lane IDs")
    .action(async (raceId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const laneIds =
        typeof opts.lanes === "string" && opts.lanes.trim()
          ? opts.lanes
              .split(",")
              .map((s: string) => s.trim())
              .filter(Boolean)
          : undefined;
      const res = (await hubApi(`/api/v1/races/${encodeURIComponent(raceId)}/followup`, {
        method: "POST",
        headers: { "x-caller-id": "cli" },
        body: JSON.stringify({
          prompt: String(opts.prompt).trim(),
          ...(laneIds && laneIds.length > 0 ? { laneIds } : {}),
        }),
      })) as SessionRaceFollowupResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Follow-up on ${res.raceId}: dispatched=${res.dispatched.length}, skipped=${res.skipped.length}, errors=${res.errors.length}`,
        false,
      );
    });

  racesCmd
    .command("eliminate <raceId> <laneId>")
    .description("Eliminate a lane (aborts active run if running and excludes it from future broadcasts)")
    .option("--reason <reason>", "Optional elimination reason")
    .option("--cleanup-worktree", "Remove the lane's isolated worktree immediately", false)
    .action(async (raceId: string, laneId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(
        `/api/v1/races/${encodeURIComponent(raceId)}/lanes/${encodeURIComponent(laneId)}/eliminate`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(opts.reason ? { reason: String(opts.reason).trim() } : {}),
            cleanupWorktree: Boolean(opts.cleanupWorktree),
          }),
        },
      );
      printOut(res, g.json);
    });

  racesCmd
    .command("reveal <raceId>")
    .description("Reveal hidden Blind Mode lane identities for a race")
    .action(async (raceId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/races/${encodeURIComponent(raceId)}/reveal`, {
        method: "POST",
      })) as { ok: true; race: SessionRaceRecord };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(formatRaceHuman(res.race), false);
    });

  racesCmd
    .command("diffs <raceId>")
    .description("Aggregate live Git diffs across all isolated race lane worktrees")
    .option("--base-ref <ref>", "Optional Git base ref")
    .option("--mode <mode>", "Diff mode: working_tree|staged|vs_base", "working_tree")
    .action(async (raceId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.baseRef) qs.set("baseRef", String(opts.baseRef).trim());
      if (opts.mode) qs.set("mode", String(opts.mode).trim());
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(
        `/api/v1/races/${encodeURIComponent(raceId)}/diffs${suffix}`,
      )) as SessionRaceDiffsResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      const lines = [
        `Diffs for ${res.raceId}:`,
        ...res.lanes.map(
          (l) =>
            `  [${l.laneId}] ${l.label}: ${l.filesChanged} file(s) (+${l.additions}/-${l.deletions})${
              l.error ? ` [error: ${l.error}]` : ""
            }`,
        ),
      ];
      printOut(lines.join("\n"), false);
    });

  racesCmd
    .command("winner <raceId> <laneId>")
    .description("Select a winning lane, reveal Blind Mode, and optionally archive losers & clean up loser worktrees")
    .option("--no-archive-losers", "Keep loser sessions unarchived")
    .option("--no-cleanup-worktrees", "Keep loser worktrees intact")
    .action(async (raceId: string, laneId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/races/${encodeURIComponent(raceId)}/winner`, {
        method: "POST",
        body: JSON.stringify({
          laneId,
          archiveLosers: opts.archiveLosers !== false,
          cleanupLoserWorktrees: opts.cleanupWorktrees !== false,
          revealBlind: true,
        }),
      })) as SessionRaceWinnerResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Winner selected for ${res.race.id}: ${res.race.winnerLaneId} (archived=${res.archivedSessionIds.length}, cleanedWorktrees=${res.cleanedWorktreeIds.length})`,
        false,
      );
    });

  racesCmd
    .command("promote-to-council <raceId>")
    .description("Promote a Multi-Lane Race into a Council collaboration room with seeded lane outputs")
    .option("--title <title>", "Optional title for the created Council room")
    .option("--chair <handle>", "Optional Council chair handle")
    .option(
      "--auto-wake-critique",
      "Automatically wake council members for cross-critique after seeding",
      false,
    )
    .option("--no-diffs", "Exclude lane Git diffs from seeded council posts")
    .action(async (raceId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {
        ...(opts.title ? { title: String(opts.title).trim() } : {}),
        ...(opts.chair ? { chairHandle: String(opts.chair).trim() } : {}),
        ...(opts.autoWakeCritique ? { autoWakeCritique: true } : {}),
        ...(opts.diffs === false ? { includeDiffs: false } : {}),
      };
      const res = (await hubApi(
        `/api/v1/races/${encodeURIComponent(raceId.trim())}/promote-to-council`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      )) as {
        room?: { id?: string; title?: string; kind?: string; councilStage?: string };
        members?: unknown[];
        seededPosts?: unknown[];
        raceId?: string;
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Promoted race ${res.raceId ?? raceId} to council room ${res.room?.id ?? "?"} ("${res.room?.title ?? ""}") · members=${res.members?.length ?? 0}, seededPosts=${res.seededPosts?.length ?? 0}`,
        false,
      );
    });
}
