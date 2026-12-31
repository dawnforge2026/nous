import { randomUUID } from "node:crypto";
import {
  AskDecisionInputSchema,
  DECISION_GRANT_BUNDLE_DEFAULT_TTL_MS,
  DecisionAnswerInputSchema,
  DecisionStatusSchema,
  isHardL2Rule,
  isSafeGrantBundleRule,
  type DecisionGrantBundleItem,
  type DecisionOption,
  type DecisionRequestRecord,
  type DecisionStatus,
} from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  GuardrailError,
  type AnswerDecisionParams,
  type AnswerDecisionResult,
  type CreateDecisionRequestParams,
  type DecisionListFilter,
  type DismissDecisionParams,
  type SessionRecord,
} from "./types.js";

export interface DecisionServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
}

export class DecisionService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: DecisionServiceDeps,
  ) {}

  private mapDecisionRow(row: Record<string, unknown>): DecisionRequestRecord {
    let options: DecisionOption[] = [];
    try {
      const parsed = JSON.parse(String(row.options_json ?? "[]"));
      if (Array.isArray(parsed)) options = parsed as DecisionOption[];
    } catch {
      options = [];
    }
    let selectedOptionIds: string[] | null = null;
    if (typeof row.selected_option_ids_json === "string" && row.selected_option_ids_json.trim()) {
      try {
        const parsed = JSON.parse(row.selected_option_ids_json);
        if (Array.isArray(parsed)) {
          selectedOptionIds = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        selectedOptionIds = null;
      }
    }
    const edgeKind =
      row.session_edge_kind === "delegation" ||
      row.session_edge_kind === "rollover" ||
      row.session_edge_kind === "fork" ||
      row.session_edge_kind === "sidechat" ||
      row.session_edge_kind === "root"
        ? row.session_edge_kind
        : undefined;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      botId: String(row.bot_id),
      ...(edgeKind !== undefined ? { edgeKind } : {}),
      ...(row.session_parent_session_id !== undefined
        ? { parentSessionId: (row.session_parent_session_id as string | null) ?? null }
        : {}),
      title: String(row.title),
      contextMd: (row.context_md as string | null) ?? null,
      question: String(row.question),
      options,
      multiSelect: Number(row.multi_select ?? 0) === 1,
      allowCustomText: Number(row.allow_custom_text ?? 1) === 1,
      status: row.status as DecisionStatus,
      selectedOptionIds,
      customText: (row.custom_text as string | null) ?? null,
      answeredBy: (row.answered_by as string | null) ?? null,
      requestedGeneration: Number(row.requested_generation ?? 1),
      turnIndex:
        row.turn_index !== null && row.turn_index !== undefined ? Number(row.turn_index) : null,
      resumeDispatchedAt:
        row.resume_dispatched_at !== null && row.resume_dispatched_at !== undefined
          ? Number(row.resume_dispatched_at)
          : null,
      createdAt: Number(row.created_at),
      answeredAt:
        row.answered_at !== null && row.answered_at !== undefined ? Number(row.answered_at) : null,
    };
  }

  public createDecisionRequest(params: CreateDecisionRequestParams): DecisionRequestRecord {
    const validated = AskDecisionInputSchema.safeParse({
      title: params.title,
      question: params.question,
      contextMd: params.contextMd,
      options: params.options,
      multiSelect: params.multiSelect ?? false,
      allowCustomText: params.allowCustomText ?? true,
    });
    if (!validated.success) {
      throw new GuardrailError(
        "INVALID_DECISION_PARAMS",
        validated.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; "),
      );
    }

    const input = validated.data;
    const usedIds = new Set<string>();
    const normalizedOptions: DecisionOption[] = input.options.map((opt, idx) => {
      let optId = opt.id?.trim() || `opt_${idx + 1}`;
      if (opt.id?.trim() && usedIds.has(optId)) {
        throw new GuardrailError("DUPLICATE_DECISION_OPTION_ID", `Duplicate decision option id: "${optId}"`);
      }
      while (usedIds.has(optId)) {
        optId = `opt_${idx + 1}_${usedIds.size + 1}`;
      }
      usedIds.add(optId);
      let normalizedGrantBundle: DecisionGrantBundleItem[] | undefined;
      if (opt.grantBundle && opt.grantBundle.length > 0) {
        normalizedGrantBundle = opt.grantBundle.map((item) => {
          const rule = item.matchedRule.trim();
          if (isHardL2Rule(rule)) {
            throw new GuardrailError(
              "HARD_L2_CANNOT_BE_BUNDLED",
              `Hard L2 rule "${rule}" cannot be bundled into a decision option`,
            );
          }
          if (!isSafeGrantBundleRule(rule)) {
            throw new GuardrailError(
              "INVALID_GRANT_BUNDLE_RULE",
              `Invalid grantBundle matchedRule "${rule}": wildcards and whitespace are not allowed`,
            );
          }
          const targetScope = item.targetScope?.trim() || "*";
          const ttlMs = item.ttlMs ?? DECISION_GRANT_BUNDLE_DEFAULT_TTL_MS;
          const label = item.label?.trim();
          return {
            matchedRule: rule,
            targetScope,
            ttlMs,
            ...(label ? { label } : {}),
          };
        });
      }
      return {
        id: optId,
        label: opt.label,
        ...(opt.description !== undefined && opt.description.trim()
          ? { description: opt.description.trim() }
          : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
        ...(normalizedGrantBundle ? { grantBundle: normalizedGrantBundle } : {}),
      };
    });

    let published: DurableEventBroadcast | null = null;
    const record = this.ctx.coreDb.transaction(() => {
      const sess = this.deps.getSession(params.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      }
      if (sess.status === "closed" || sess.rolledOverTo !== null) {
        throw new GuardrailError(
          "SESSION_CLOSED",
          sess.rolledOverTo !== null
            ? `Session ${sess.id} has already rolled over to ${sess.rolledOverTo}`
            : `Session ${sess.id} is closed`,
        );
      }

      const now = Date.now();
      const id = params.id?.trim() || `dec_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const botId = params.botId?.trim() || sess.botId;
      const contextMd = input.contextMd?.trim() ? input.contextMd.trim() : null;
      const requestedGeneration = sess.generation;
      const turnIndex =
        params.turnIndex !== undefined && Number.isFinite(params.turnIndex)
          ? Math.max(0, Math.trunc(params.turnIndex))
          : sess.turnCount;

      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO decision_requests (
             id, session_id, bot_id, title, context_md, question, options_json,
             multi_select, allow_custom_text, status, requested_generation, turn_index, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          sess.id,
          botId,
          input.title,
          contextMd,
          input.question,
          JSON.stringify(normalizedOptions),
          input.multiSelect ? 1 : 0,
          input.allowCustomText ? 1 : 0,
          requestedGeneration,
          turnIndex,
          now,
        );

      published = this.ctx.appendEventInTx(
        sess.id,
        turnIndex,
        requestedGeneration,
        "decision_requested",
        {
          decisionId: id,
          title: input.title,
          ...(contextMd ? { contextMd } : {}),
          question: input.question,
          options: normalizedOptions,
          multiSelect: input.multiSelect,
          allowCustomText: input.allowCustomText,
          status: "pending",
          requestedGeneration,
        },
        now,
      );

      return this.getDecisionRequest(id)!;
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }

    return record;
  }

  public getDecisionRequest(decisionId: string): DecisionRequestRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT d.*, s.edge_kind AS session_edge_kind, s.parent_session_id AS session_parent_session_id
         FROM decision_requests d
         LEFT JOIN sessions s ON s.id = d.session_id
         WHERE d.id = ?`,
      )
      .get(decisionId) as Record<string, unknown> | undefined;
    return row ? this.mapDecisionRow(row) : null;
  }

  public listDecisionRequests(filter?: DecisionListFilter): DecisionRequestRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.status && filter.status !== "all") {
      const valid = DecisionStatusSchema.parse(filter.status);
      conditions.push("d.status = ?");
      args.push(valid);
    }
    if (filter?.sessionId) {
      conditions.push("d.session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter?.botId) {
      conditions.push("d.bot_id = ?");
      args.push(filter.botId);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const orderClause =
      filter?.status === "pending"
        ? "ORDER BY d.created_at ASC, d.rowid ASC"
        : "ORDER BY d.created_at DESC, d.rowid DESC";
    const limit =
      filter?.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(1000, Math.trunc(filter.limit)))
        : 200;
    args.push(limit);

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT d.*, s.edge_kind AS session_edge_kind, s.parent_session_id AS session_parent_session_id
         FROM decision_requests d
         LEFT JOIN sessions s ON s.id = d.session_id
         ${whereClause} ${orderClause} LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapDecisionRow(row));
  }

  public listPendingDecisions(filter?: {
    sessionId?: string;
    botId?: string;
    limit?: number;
  }): DecisionRequestRecord[] {
    return this.listDecisionRequests({ ...filter, status: "pending" });
  }

  public hasPendingDecision(sessionId: string): boolean {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT 1 AS has_pending
         FROM decision_requests
         WHERE session_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(sessionId) as { has_pending: number } | undefined;
    return Boolean(row);
  }

  public transitionSessionToPausedIfDecisionPending(sessionId: string): boolean {
    return this.ctx.coreDb.transaction(() => {
      if (!this.hasPendingDecision(sessionId)) {
        return false;
      }
      const now = Date.now();
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE sessions
           SET status = 'paused', updated_at = ?
           WHERE id = ? AND status IN ('idle', 'running') AND rolled_over_to IS NULL`,
        )
        .run(now, sessionId);
      return Number(info.changes) > 0;
    });
  }

  public answerDecisionRequest(
    decisionId: string,
    rawParams: AnswerDecisionParams,
  ): AnswerDecisionResult {
    const parsed = DecisionAnswerInputSchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new GuardrailError(
        "INVALID_DECISION_ANSWER",
        parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; "),
      );
    }
    const selectedOptionIds = [...new Set((parsed.data.selectedOptionIds ?? []).map((s) => s.trim()).filter(Boolean))];
    const customText = parsed.data.customText?.trim() ? parsed.data.customText.trim() : null;
    const answeredBy = parsed.data.answeredBy?.trim() || "owner";

    if (selectedOptionIds.length === 0 && !customText) {
      throw new GuardrailError(
        "EMPTY_DECISION_ANSWER",
        "Decision answer requires at least one selected option or non-empty customText",
      );
    }

    let published: DurableEventBroadcast | null = null;
    const result = this.ctx.coreDb.transaction((): AnswerDecisionResult => {
      const existing = this.getDecisionRequest(decisionId);
      if (!existing) {
        throw new GuardrailError("DECISION_NOT_FOUND", `Unknown decision request: ${decisionId}`);
      }
      if (existing.status !== "pending") {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved (${existing.status})`,
        );
      }

      if (!existing.multiSelect && selectedOptionIds.length > 1) {
        throw new GuardrailError(
          "INVALID_DECISION_ANSWER",
          "Single-select decision accepts at most one selectedOptionId",
        );
      }
      if (!existing.allowCustomText && customText) {
        throw new GuardrailError(
          "CUSTOM_TEXT_NOT_ALLOWED",
          `Decision request ${decisionId} does not allow custom text responses`,
        );
      }
      const optionById = new Map(existing.options.map((o) => [o.id, o]));
      for (const optId of selectedOptionIds) {
        if (!optionById.has(optId)) {
          throw new GuardrailError(
            "INVALID_DECISION_OPTION",
            `Unknown option id "${optId}" for decision ${decisionId}`,
          );
        }
      }

      const now = Date.now();
      const sess = this.deps.getSession(existing.sessionId);
      let supersededReason: string | undefined;
      if (!sess) {
        supersededReason = "session_not_found";
      } else if (sess.rolledOverTo !== null) {
        supersededReason = "session_rolled_over";
      } else if (sess.status === "closed") {
        supersededReason = "session_closed";
      } else if (sess.generation > existing.requestedGeneration) {
        supersededReason = "generation_advanced";
      }

      const nextStatus: DecisionStatus = supersededReason ? "superseded" : "answered";
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE decision_requests
           SET status = ?,
               selected_option_ids_json = ?,
               custom_text = ?,
               answered_by = ?,
               answered_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          nextStatus,
          selectedOptionIds.length > 0 ? JSON.stringify(selectedOptionIds) : null,
          customText,
          answeredBy,
          now,
          decisionId,
        );

      if (Number(info.changes) === 0) {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved`,
        );
      }

      const decision = this.getDecisionRequest(decisionId)!;
      if (supersededReason) {
        return { decision, shouldResume: false, supersededReason };
      }

      const selectedLabels = selectedOptionIds
        .map((id) => optionById.get(id)?.label)
        .filter((l): l is string => Boolean(l));

      published = this.ctx.appendEventInTx(
        sess!.id,
        decision.turnIndex ?? sess!.turnCount,
        sess!.generation,
        "decision_answered",
        {
          decisionId: decision.id,
          status: "answered",
          selectedOptionIds,
          selectedLabels,
          ...(customText ? { customText } : {}),
          answeredBy,
          answeredAt: now,
        },
        now,
      );

      return { decision, shouldResume: true };
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }

    return result;
  }

  public dismissDecisionRequest(
    decisionId: string,
    params?: DismissDecisionParams,
  ): DecisionRequestRecord {
    const dismissedBy = params?.dismissedBy?.trim() || "owner";
    const reason = params?.reason?.trim() || undefined;
    let published: DurableEventBroadcast | null = null;

    const record = this.ctx.coreDb.transaction(() => {
      const existing = this.getDecisionRequest(decisionId);
      if (!existing) {
        throw new GuardrailError("DECISION_NOT_FOUND", `Unknown decision request: ${decisionId}`);
      }
      if (existing.status !== "pending") {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved (${existing.status})`,
        );
      }
      const now = Date.now();
      const info = this.ctx.coreDb.db
        .prepare(
          `UPDATE decision_requests
           SET status = 'dismissed',
               answered_by = ?,
               answered_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(dismissedBy, now, decisionId);
      if (Number(info.changes) === 0) {
        throw new GuardrailError(
          "DECISION_ALREADY_RESOLVED",
          `Decision request ${decisionId} is already resolved`,
        );
      }

      const updated = this.getDecisionRequest(decisionId)!;
      const sess = this.deps.getSession(updated.sessionId);
      if (sess) {
        if (
          sess.status === "paused" &&
          sess.rolledOverTo === null &&
          !this.ctx.hasBlockingInteractivePause(sess.id)
        ) {
          this.ctx.coreDb.db
            .prepare(
              `UPDATE sessions
               SET status = CASE WHEN archived = 1 THEN 'closed' ELSE 'idle' END,
                   updated_at = ?
               WHERE id = ? AND status = 'paused'`,
            )
            .run(now, sess.id);
        }
        published = this.ctx.appendEventInTx(
          sess.id,
          updated.turnIndex ?? sess.turnCount,
          sess.generation,
          "decision_dismissed",
          {
            decisionId: updated.id,
            status: "dismissed",
            answeredBy: dismissedBy,
            ...(reason ? { reason } : {}),
            answeredAt: now,
          },
          now,
        );
      }
      return updated;
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }

    return record;
  }

  public peekUndispatchedDecisionResumes(sessionId: string): DecisionRequestRecord[] {
    const sess = this.deps.getSession(sessionId);
    if (!sess || sess.status === "closed" || sess.rolledOverTo !== null) {
      return [];
    }
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT *
         FROM decision_requests
         WHERE session_id = ?
           AND status = 'answered'
           AND resume_dispatched_at IS NULL
           AND requested_generation = ?
         ORDER BY answered_at ASC, created_at ASC, rowid ASC`,
      )
      .all(sess.id, sess.generation) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapDecisionRow(row));
  }

  public markDecisionResumeDispatched(decisionId: string): boolean {
    const now = Date.now();
    const info = this.ctx.coreDb.db
      .prepare(
        `UPDATE decision_requests
         SET resume_dispatched_at = ?
         WHERE id = ? AND resume_dispatched_at IS NULL`,
      )
      .run(now, decisionId);
    return Number(info.changes) > 0;
  }
}
