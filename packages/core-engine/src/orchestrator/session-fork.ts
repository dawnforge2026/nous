import { randomUUID } from "node:crypto";
import {
  parseSubagentCallId,
  SessionPlanSnapshotSchema,
  type McpToolGroup,
  type PermissionLevel,
  type SessionForkStrategy,
  type SessionPlanSnapshot,
  type WorkstreamRecord,
} from "@nous/protocol";
import {
  buildDeterministicContinuityBrief,
  clipContinuityBriefText,
  redactContinuitySecrets,
  resolveContinuityBriefMaxChars,
  stripPriorBriefMarkers,
  type ContinuityBriefEvent,
} from "../continuity.js";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  formatSessionPreviewText,
  resolveNodeModelContextWindowTokens,
} from "./helpers.js";
import {
  GuardrailError,
  type BotRecord,
  type ForkSessionParams,
  type ForkSessionResult,
  type SessionRecord,
} from "./types.js";

export interface SessionForkServiceDeps {
  computeEffectiveToolGroups(bot: BotRecord): McpToolGroup[];
  getBot(botId: string): BotRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  getSessionEffectivePermission(sessionId: string): PermissionLevel;
  getWorkstream(id: string): WorkstreamRecord | null;
  isNonOwnerLockedSession?(sessionId: string): boolean;
  isReadOnlyOrNonOwnerSession(sessionId: string): boolean;
}

const SKIPPED_FORK_EVENT_KINDS = new Set<string>([
  "session_rolled_over",
  "session_forked",
  "rollover_warn",
  "wakeup_cancelled",
]);

const NON_OWNER_SOURCE_RE = /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i;

interface RawSessionEventRow {
  seq: number;
  event_id: string;
  session_id: string;
  turn_index: number;
  generation: number;
  kind: string;
  payload_json: string;
  duration_ms: number | null;
  superseded: number;
  created_at: number;
}

function rewriteCheckpointRefForFork(
  refName: unknown,
  sourceSessionId: string,
  newSessionId: string,
): string | undefined {
  if (typeof refName !== "string" || !refName.trim()) return undefined;
  const prefix = `refs/agentos/checkpoints/${sourceSessionId}/turn/`;
  if (refName.startsWith(prefix)) {
    return `refs/agentos/checkpoints/${newSessionId}/turn/${refName.slice(prefix.length)}`;
  }
  return refName;
}

export class SessionForkService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionForkServiceDeps,
  ) {}

  private redactContinuityText(text: string): string {
    let out = redactContinuitySecrets(text);
    if (this.ctx.options.redactSecrets) {
      out = this.ctx.options.redactSecrets(out);
    }
    return out;
  }

  /**
   * Read-only pre-flight check verifying that `sourceSessionId` can be forked at `atTurn`.
   * Reused before external side effects (e.g. CoW worktree cloning or ACP `session/fork` RPC).
   */
  public assertCanForkSession(
    sourceSessionId: string,
    atTurn?: number,
  ): { source: SessionRecord; bot: BotRecord; effectiveTurn: number } {
    const source = this.deps.getSession(sourceSessionId);
    if (!source) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sourceSessionId}`);
    }
    const bot = this.deps.getBot(source.botId);
    if (!bot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${source.botId}`);
    }
    const effectiveTurn = atTurn === undefined ? source.turnCount : atTurn;
    if (
      !Number.isInteger(effectiveTurn) ||
      effectiveTurn < 0 ||
      effectiveTurn > source.turnCount
    ) {
      throw new GuardrailError(
        "INVALID_FORK_TURN",
        `atTurn must be an integer between 0 and ${source.turnCount} (got ${String(atTurn)})`,
      );
    }
    return { source, bot, effectiveTurn };
  }

  /**
   * Non-destructively forks `sourceSessionId` at `atTurn` (default: `source.turnCount`) inside
   * a single SQLite WAL transaction:
   * - Source `sessions` row, existing `session_events`, checkpoints, `rolled_over_to`, and
   *   channel bindings remain 100% unmodified.
   * - Assigns an independent logical lane (`logical_lane_id = newSessionId`) with `edge_kind = 'fork'`,
   *   `parent_session_id = source.id`, `root_session_id = source.rootSessionId`,
   *   `forked_from_session_id = source.id`, and `forked_at_turn = effectiveTurn`.
   * - Enforces monotonic non-escalation for both `permission_policy` (`L0` stays `L0`) and
   *   `effective_tool_groups_json` (intersection with Bot's current policy).
   * - Copies non-superseded historical events strictly with `turn_index <= effectiveTurn` using
   *   fresh unique `event_id`s and recomputes projections & deterministic continuity brief strictly
   *   from that prefix (zero leakage of post-`atTurn` turns).
   * - Emits durable `session_forked` lineage markers on both source (lightweight pointer) and fork.
   */
  public forkSession(params: ForkSessionParams): ForkSessionResult {
    const now = Date.now();
    const published: DurableEventBroadcast[] = [];

    const outcome = this.ctx.coreDb.transaction(() => {
      const { source, bot, effectiveTurn } = this.assertCanForkSession(
        params.sourceSessionId,
        params.atTurn,
      );

      const newSessionId = params.id ?? `sess_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const resolvedProvider = params.provider?.trim() || source.provider;
      const resolvedModel = params.model?.trim() || source.model;
      const resolvedEffort = params.effort ?? source.effort;
      const providerChanged = resolvedProvider !== source.provider;
      const modelChanged = resolvedModel !== source.model;

      const resolvedContextWindowTokens =
        typeof params.contextWindowTokens === "number" &&
        Number.isFinite(params.contextWindowTokens) &&
        params.contextWindowTokens > 0
          ? Math.trunc(params.contextWindowTokens)
          : providerChanged || modelChanged
            ? resolveNodeModelContextWindowTokens(
                this.ctx.coreDb,
                source.nodeId,
                resolvedProvider,
                resolvedModel,
              )
            : source.contextWindowTokens;

      // Monotonic privilege preservation: never escalate L0 -> L1 or unlock non-owner guest lock
      const sourceNonOwnerLocked =
        source.ownerLockedReadonly ||
        Boolean(this.deps.isNonOwnerLockedSession?.(source.id));
      const sourcePerm = this.deps.getSessionEffectivePermission(source.id);
      const sourceIsL0 =
        sourceNonOwnerLocked ||
        bot.permissionPolicy === "L0" ||
        sourcePerm === "L0" ||
        this.deps.isReadOnlyOrNonOwnerSession(source.id);
      const inheritedPermissionMode = sourceNonOwnerLocked
        ? "read_only"
        : (source.permissionMode ?? (sourceIsL0 ? "read_only" : null));

      const botToolGroups = this.deps.computeEffectiveToolGroups(bot);
      const botGroupSet = new Set<McpToolGroup>(botToolGroups);
      const effectiveToolGroups: McpToolGroup[] =
        source.effectiveToolGroups && source.effectiveToolGroups.length > 0
          ? source.effectiveToolGroups.filter((g) => botGroupSet.has(g))
          : botToolGroups;
      const normalizedToolGroups: McpToolGroup[] =
        effectiveToolGroups.length > 0
          ? [...new Set<McpToolGroup>(effectiveToolGroups)].sort((a, b) =>
              a < b ? -1 : a > b ? 1 : 0,
            )
          : ["core"];

      const inheritedSourceTag = sourceNonOwnerLocked
        ? source.source && NON_OWNER_SOURCE_RE.test(source.source)
          ? source.source
          : "fork:external_l0"
        : source.source;

      // Inherit workstream only if active (never bind new fork into an archived workstream)
      let inheritedWorkstreamId: string | null = null;
      let activeWorkstream: WorkstreamRecord | null = null;
      if (source.workstreamId) {
        const ws = this.deps.getWorkstream(source.workstreamId);
        if (ws && ws.status !== "archived") {
          inheritedWorkstreamId = ws.id;
          activeWorkstream = ws;
        }
      }

      // Query strictly turn_index <= effectiveTurn non-superseded events from source
      const prefixRows = this.ctx.coreDb.db
        .prepare(
          `SELECT seq, event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, superseded, created_at
           FROM session_events
           WHERE session_id = ? AND turn_index <= ? AND superseded = 0
           ORDER BY seq ASC`,
        )
        .all(source.id, effectiveTurn) as unknown as RawSessionEventRow[];

      // Track resolved approval IDs in the prefix so unmatched pending approval_req events never leak as ghost approvals
      const resolvedApprovalIds = new Set<string>();
      for (const row of prefixRows) {
        if (row.kind !== "approval_res") continue;
        try {
          const parsed = JSON.parse(row.payload_json) as { approvalId?: unknown };
          if (typeof parsed.approvalId === "string" && parsed.approvalId.trim()) {
            resolvedApprovalIds.add(parsed.approvalId.trim());
          }
        } catch {
          // ignore malformed payload
        }
      }

      const copiedCheckpoints = Math.max(0, Math.trunc(params.copiedCheckpoints ?? 0));
      const eventsToInsert: Array<{
        turnIndex: number;
        kind: string;
        payload: unknown;
        payloadJson: string;
        durationMs: number | null;
        createdAt: number;
      }> = [];
      const briefEvents: ContinuityBriefEvent[] = [];

      let stepCount = 0;
      let totalInputTokens = 0;
      let totalCachedTokens = 0;
      let totalOutputTokens = 0;
      let lastTurnInputTokens = 0;
      let lastTurnContextTokens: number | null = null;
      let peakContextTokens = 0;
      let restoredPlan: SessionPlanSnapshot | null = null;
      let firstUserPreview: string | null = null;
      let lastMessagePreview: string | null = null;

      for (const row of prefixRows) {
        if (SKIPPED_FORK_EVENT_KINDS.has(row.kind)) continue;

        let parsedPayload: unknown = {};
        try {
          parsedPayload = JSON.parse(row.payload_json);
        } catch {
          parsedPayload = {};
        }

        const payloadObj =
          parsedPayload && typeof parsedPayload === "object" && !Array.isArray(parsedPayload)
            ? { ...(parsedPayload as Record<string, unknown>) }
            : null;

        if (row.kind === "approval_req") {
          const approvalId =
            payloadObj && typeof payloadObj.approvalId === "string"
              ? payloadObj.approvalId.trim()
              : "";
          if (!approvalId || !resolvedApprovalIds.has(approvalId)) {
            continue;
          }
        }

        if (row.kind === "user_msg" && payloadObj && sourceIsL0) {
          payloadObj.permissionLevel = "L0";
        }

        if (row.kind === "checkpoint" && payloadObj && copiedCheckpoints > 0) {
          const nextRef = rewriteCheckpointRefForFork(
            payloadObj.refName,
            source.id,
            newSessionId,
          );
          if (nextRef) payloadObj.refName = nextRef;
          const nextPrev = rewriteCheckpointRefForFork(
            payloadObj.prevRefName,
            source.id,
            newSessionId,
          );
          if (nextPrev) payloadObj.prevRefName = nextPrev;
        }

        const finalPayload = payloadObj ?? parsedPayload;
        const finalPayloadJson = JSON.stringify(finalPayload);

        if (payloadObj) {
          if (row.kind === "user_msg" && typeof payloadObj.text === "string") {
            const p = formatSessionPreviewText(payloadObj.text, 120);
            if (p) {
              if (!firstUserPreview) firstUserPreview = p;
              lastMessagePreview = p;
            }
          } else if (row.kind === "child_report" && typeof payloadObj.text === "string") {
            const p = formatSessionPreviewText(payloadObj.text, 120);
            if (p) lastMessagePreview = p;
          } else if (row.kind === "assistant_final" && typeof payloadObj.finalText === "string") {
            const p = formatSessionPreviewText(payloadObj.finalText, 120);
            if (p) lastMessagePreview = p;
          }
        }

        if (row.kind === "tool_call") {
          const isSubagent = Boolean(
            payloadObj?.isSubagentTool === true ||
              (typeof payloadObj?.callId === "string" && parseSubagentCallId(payloadObj.callId)),
          );
          if (!isSubagent) {
            stepCount += 1;
          }
        } else if (row.kind === "usage" && payloadObj) {
          const rawInput =
            typeof payloadObj.inputTokens === "number" && Number.isFinite(payloadObj.inputTokens)
              ? Math.max(0, Math.trunc(payloadObj.inputTokens))
              : 0;
          const cached =
            typeof payloadObj.cachedTokens === "number" && Number.isFinite(payloadObj.cachedTokens)
              ? Math.max(0, Math.trunc(payloadObj.cachedTokens))
              : 0;
          const output =
            typeof payloadObj.outputTokens === "number" && Number.isFinite(payloadObj.outputTokens)
              ? Math.max(0, Math.trunc(payloadObj.outputTokens))
              : 0;
          const effectiveInput = cached > rawInput ? rawInput + cached : rawInput;
          const stepContext =
            typeof payloadObj.peakContextTokens === "number" &&
            Number.isFinite(payloadObj.peakContextTokens) &&
            payloadObj.peakContextTokens > 0
              ? Math.trunc(payloadObj.peakContextTokens)
              : Math.max(0, Math.trunc(Math.max(0, effectiveInput - cached) + output));

          totalInputTokens += effectiveInput;
          totalCachedTokens += cached;
          totalOutputTokens += output;
          lastTurnInputTokens = effectiveInput;
          lastTurnContextTokens = stepContext;
          peakContextTokens = Math.max(peakContextTokens, stepContext);
        } else if (row.kind === "plan_update" && payloadObj) {
          if (payloadObj.removed === true) {
            restoredPlan = null;
          } else {
            const candidate =
              payloadObj.snapshot && typeof payloadObj.snapshot === "object"
                ? payloadObj.snapshot
                : {
                    ...(typeof payloadObj.planId === "string" ? { planId: payloadObj.planId } : {}),
                    entries: Array.isArray(payloadObj.entries) ? payloadObj.entries : [],
                    ...(typeof payloadObj.markdown === "string" &&
                    payloadObj.markdown.trim().length > 0
                      ? { markdown: payloadObj.markdown.slice(0, 16_384) }
                      : {}),
                    source: payloadObj.source === "tool" ? "tool" : "acp",
                    turnIndex: Number(row.turn_index),
                    updatedAt: Number(row.created_at),
                  };
            const parsedPlan = SessionPlanSnapshotSchema.safeParse(candidate);
            if (
              parsedPlan.success &&
              (parsedPlan.data.entries.length > 0 ||
                (parsedPlan.data.markdown && parsedPlan.data.markdown.trim().length > 0))
            ) {
              restoredPlan = parsedPlan.data;
            }
          }
        }

        eventsToInsert.push({
          turnIndex: Number(row.turn_index),
          kind: row.kind,
          payload: finalPayload,
          payloadJson: finalPayloadJson,
          durationMs: row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
          createdAt: Number(row.created_at),
        });
        briefEvents.push({
          turnIndex: Number(row.turn_index),
          kind: row.kind,
          payload: finalPayload,
        });
      }

      // Resolve effective strategy & continuity brief (strictly from turns 1..effectiveTurn)
      const effectiveStrategy: SessionForkStrategy =
        !providerChanged &&
        params.strategy === "native_acp" &&
        Boolean(params.nativeSessionRef?.trim()) &&
        effectiveTurn === source.turnCount
          ? "native_acp"
          : "continuity_brief";

      const effectiveNativeSessionRef =
        effectiveStrategy === "native_acp" ? params.nativeSessionRef!.trim() : null;

      const briefMaxChars = resolveContinuityBriefMaxChars(this.ctx.options.continuityBriefMaxChars);
      let continuityBrief: string | null = null;
      if (effectiveStrategy === "continuity_brief") {
        const cleanProvided =
          typeof params.continuityBrief === "string" && params.continuityBrief.trim().length > 0
            ? (() => {
                const norm = stripPriorBriefMarkers(
                  this.redactContinuityText(params.continuityBrief.trim()),
                );
                return norm.length > 0 ? clipContinuityBriefText(norm, briefMaxChars) : null;
              })()
            : null;
        if (cleanProvided) {
          continuityBrief = cleanProvided;
        } else if (effectiveTurn > 0 || source.continuityBrief?.trim()) {
          continuityBrief = this.redactContinuityText(
            buildDeterministicContinuityBrief(
              {
                sessionId: source.id,
                title: source.title,
                existingBrief: source.continuityBrief,
                rolloverReason: `Forked from ${source.id} at turn ${effectiveTurn}`,
                workstreamTitle: activeWorkstream?.title ?? null,
                workstreamBriefMd: activeWorkstream?.briefMd ?? null,
                latestPlan: restoredPlan,
                events: briefEvents,
                maxChars: briefMaxChars,
              },
              { redact: this.ctx.options.redactSecrets },
            ),
          );
        }
      } else if (typeof params.continuityBrief === "string" && params.continuityBrief.trim()) {
        continuityBrief = this.redactContinuityText(params.continuityBrief.trim());
      } else if (source.continuityBrief?.trim()) {
        continuityBrief = this.redactContinuityText(source.continuityBrief.trim());
      }

      const derivedTitle = (() => {
        if (params.title?.trim()) return params.title.trim().slice(0, 200);
        const base = (source.title?.trim() || source.id).slice(0, 175);
        return `${base} (Fork @ T${effectiveTurn})`.slice(0, 200);
      })();

      const worktreeId =
        params.worktreeId !== undefined ? params.worktreeId : source.worktreeId;
      const worktreePath =
        params.worktreePath !== undefined ? params.worktreePath : source.worktreePath;
      const branchName =
        params.branchName !== undefined ? params.branchName : source.branchName;

      // Insert forked session row with independent logical_lane_id = newSessionId
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO sessions (
            id, bot_id, node_id, parent_session_id, root_session_id, edge_kind, logical_lane_id, delegation_depth,
            entity_key, title, source, project_id, workstream_id, stage_tag, context_mode,
            worktree_id, worktree_path, branch_name,
            provider, model, effort, context_window_tokens,
            last_turn_input_tokens, last_turn_context_tokens, peak_context_tokens,
            native_session_ref, generation, status,
            turn_count, step_count, total_input_tokens, total_cached_tokens, total_output_tokens,
            continuity_brief, rolled_over_to, latest_plan_json, effective_tool_groups_json,
            permission_mode, owner_locked_readonly,
            forked_from_session_id, forked_at_turn, first_user_preview, last_message_preview,
            archived, pinned, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, 'fork', ?, ?,
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?,
            ?, 1, 'idle',
            ?, ?, ?, ?, ?,
            ?, NULL, ?, ?,
            ?, ?,
            ?, ?, ?, ?,
            0, 0, ?, ?
          )`,
        )
        .run(
          newSessionId,
          source.botId,
          source.nodeId,
          source.id,
          source.rootSessionId,
          newSessionId,
          source.delegationDepth,
          source.entityKey,
          derivedTitle,
          inheritedSourceTag,
          source.projectId,
          inheritedWorkstreamId,
          source.stageTag,
          source.contextMode,
          worktreeId ?? null,
          worktreePath ?? null,
          branchName ?? null,
          resolvedProvider,
          resolvedModel,
          resolvedEffort,
          resolvedContextWindowTokens,
          lastTurnInputTokens,
          lastTurnContextTokens,
          peakContextTokens,
          effectiveNativeSessionRef,
          effectiveTurn,
          stepCount,
          totalInputTokens,
          totalCachedTokens,
          totalOutputTokens,
          continuityBrief,
          restoredPlan ? JSON.stringify(restoredPlan) : null,
          JSON.stringify(normalizedToolGroups),
          inheritedPermissionMode,
          sourceNonOwnerLocked ? 1 : 0,
          source.id,
          effectiveTurn,
          firstUserPreview,
          lastMessagePreview ?? firstUserPreview,
          now,
          now,
        );

      // Copy historical prefix events with fresh unique event_ids & index searchable text in FTS5
      const insEvent = this.ctx.coreDb.db.prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, superseded, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, 0, ?)`,
      );
      for (const ev of eventsToInsert) {
        const freshEventId = `evt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        insEvent.run(
          freshEventId,
          newSessionId,
          ev.turnIndex,
          ev.kind,
          ev.payloadJson,
          ev.durationMs,
          ev.createdAt,
        );

        const p =
          ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : null;
        if (p) {
          if ((ev.kind === "user_msg" || ev.kind === "child_report") && typeof p.text === "string" && p.text.trim()) {
            this.ctx.indexFtsInTx(newSessionId, source.botId, ev.turnIndex, "user", p.text);
          } else if (ev.kind === "assistant_final" && typeof p.finalText === "string" && p.finalText.trim()) {
            this.ctx.indexFtsInTx(newSessionId, source.botId, ev.turnIndex, "assistant", p.finalText);
          }
        }
      }

      // Emit durable session_forked lineage markers on forked session and lightweight pointer on source
      // (source sessions row and pre-existing source session_events remain 100% untouched!)
      const forkMarkerPayload = {
        role: "fork",
        forkedFromSessionId: source.id,
        forkedToSessionId: newSessionId,
        forkedAtTurn: effectiveTurn,
        strategy: effectiveStrategy,
        clonedWorktree: Boolean(params.clonedWorktree),
        ...(worktreePath ? { worktreePath } : {}),
        ...(branchName ? { branchName } : {}),
        copiedTurns: effectiveTurn,
        copiedCheckpoints,
      };
      published.push(
        this.ctx.appendEventInTx(
          newSessionId,
          effectiveTurn,
          1,
          "session_forked",
          forkMarkerPayload,
          now,
        ),
      );
      published.push(
        this.ctx.appendEventInTx(
          source.id,
          effectiveTurn,
          source.generation,
          "session_forked",
          {
            role: "source",
            forkedFromSessionId: source.id,
            forkedToSessionId: newSessionId,
            forkedAtTurn: effectiveTurn,
            strategy: effectiveStrategy,
          },
          now,
        ),
      );

      return {
        session: this.deps.getSession(newSessionId)!,
        strategy: effectiveStrategy,
        copiedTurns: effectiveTurn,
        copiedCheckpoints,
        continuityBrief,
      };
    });

    for (const evt of published) {
      this.ctx.eventBus.emitDurable(evt);
    }

    return outcome;
  }
}
