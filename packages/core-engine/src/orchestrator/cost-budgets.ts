import { randomUUID } from "node:crypto";
import {
  CostBudgetCreateInputSchema,
  CostBudgetUpdateInputSchema,
  computeTokenQuadrant,
  estimateTokenCostUsd,
  roundUsd,
  type CostBudgetAction,
  type CostBudgetCreateInput,
  type CostBudgetRecord,
  type CostBudgetScopeType,
  type CostBudgetStatusItem,
  type CostBudgetStatusResponse,
  type CostBudgetUpdateInput,
  type CostBudgetWindow,
  type WorkstreamRecord,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type BotRecord } from "./types.js";

export interface CostBudgetServiceDeps {
  getBot(botId: string): BotRecord | null;
  getBotByNameOrId(idOrName: string): BotRecord | null;
  getWorkstream(id: string): WorkstreamRecord | null;
}

export interface TriggeredBudgetAlert {
  budget: CostBudgetStatusItem;
  level: "soft" | "hard";
}

export interface TurnBudgetEvaluation {
  blockedBy: CostBudgetStatusItem | null;
  escalateL2By: CostBudgetStatusItem | null;
  triggeredAlerts: TriggeredBudgetAlert[];
}

export function getUtcWindowBounds(
  window: CostBudgetWindow,
  now = Date.now(),
): { windowStartAt: number; windowEndAt: number; windowKey: string } {
  const d = new Date(now);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  if (window === "daily") {
    const windowStartAt = Date.UTC(year, month, day, 0, 0, 0, 0);
    const windowEndAt = Date.UTC(year, month, day + 1, 0, 0, 0, 0);
    const windowKey = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return { windowStartAt, windowEndAt, windowKey };
  }
  const windowStartAt = Date.UTC(year, month, 1, 0, 0, 0, 0);
  const windowEndAt = Date.UTC(year, month + 1, 1, 0, 0, 0, 0);
  const windowKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  return { windowStartAt, windowEndAt, windowKey };
}

export class CostBudgetService {
  private readonly alertedWindowKeys = new Set<string>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: CostBudgetServiceDeps,
  ) {}

  private mapRow(row: Record<string, unknown>): CostBudgetRecord {
    return {
      id: String(row.id),
      scopeType: row.scope_type as CostBudgetScopeType,
      scopeId: (row.scope_id as string | null) ?? null,
      window: row.window as CostBudgetWindow,
      softWarnUsd:
        row.soft_warn_usd !== null && row.soft_warn_usd !== undefined
          ? Number(row.soft_warn_usd)
          : null,
      hardLimitUsd:
        row.hard_limit_usd !== null && row.hard_limit_usd !== undefined
          ? Number(row.hard_limit_usd)
          : null,
      action: row.action as CostBudgetAction,
      enabled: Number(row.enabled ?? 1) !== 0,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private clearAlertDedupForBudget(budgetId: string): void {
    const prefix = `${budgetId}::`;
    for (const key of this.alertedWindowKeys) {
      if (key.startsWith(prefix)) {
        this.alertedWindowKeys.delete(key);
      }
    }
  }

  /**
   * Prunes expired UTC daily (`YYYY-MM-DD`) and monthly (`YYYY-MM`) dedup keys so
   * `alertedWindowKeys` remains bounded to active windows over long-running Hub lifetimes.
   */
  public pruneExpiredAlertedWindowKeys(now = Date.now()): number {
    if (this.alertedWindowKeys.size === 0) return 0;
    const currentDailyKey = getUtcWindowBounds("daily", now).windowKey;
    const currentMonthlyKey = getUtcWindowBounds("monthly", now).windowKey;
    let pruned = 0;
    for (const key of this.alertedWindowKeys) {
      const firstSep = key.indexOf("::");
      const lastSep = key.lastIndexOf("::");
      if (firstSep < 0 || lastSep <= firstSep) {
        this.alertedWindowKeys.delete(key);
        pruned += 1;
        continue;
      }
      const windowKey = key.slice(firstSep + 2, lastSep);
      const isExpiredDaily = windowKey.length === 10 && windowKey < currentDailyKey;
      const isExpiredMonthly = windowKey.length === 7 && windowKey < currentMonthlyKey;
      const isMalformedWindow = windowKey.length !== 10 && windowKey.length !== 7;
      if (isExpiredDaily || isExpiredMonthly || isMalformedWindow) {
        this.alertedWindowKeys.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  public getAlertedWindowKeyCount(): number {
    return this.alertedWindowKeys.size;
  }

  public createCostBudget(raw: CostBudgetCreateInput): CostBudgetRecord {
    const parsed = CostBudgetCreateInputSchema.parse(raw);
    let resolvedScopeId: string | null = null;
    if (parsed.scopeType === "bot") {
      const bot = this.deps.getBotByNameOrId(parsed.scopeId!);
      if (!bot) {
        throw new GuardrailError("BOT_NOT_FOUND", `Unknown bot: ${parsed.scopeId}`);
      }
      resolvedScopeId = bot.id;
    } else if (parsed.scopeType === "workstream") {
      const ws = this.deps.getWorkstream(parsed.scopeId!);
      if (!ws) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${parsed.scopeId}`);
      }
      resolvedScopeId = ws.id;
    }

    const id = `cbdg_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = Date.now();
    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO cost_budgets (
           id, scope_type, scope_id, window, soft_warn_usd, hard_limit_usd,
           action, enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        parsed.scopeType,
        resolvedScopeId,
        parsed.window,
        parsed.softWarnUsd ?? null,
        parsed.hardLimitUsd ?? null,
        parsed.action,
        parsed.enabled ? 1 : 0,
        now,
        now,
      );
    return this.getCostBudget(id)!;
  }

  public getCostBudget(id: string): CostBudgetRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM cost_budgets WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listCostBudgets(opts?: {
    scopeType?: CostBudgetScopeType;
    scopeId?: string;
    enabledOnly?: boolean;
  }): CostBudgetRecord[] {
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.scopeType) {
      conds.push("scope_type = ?");
      args.push(opts.scopeType);
    }
    if (opts?.scopeId) {
      conds.push("scope_id = ?");
      args.push(opts.scopeId);
    }
    if (opts?.enabledOnly) {
      conds.push("enabled = 1");
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.ctx.coreDb.db
      .prepare(`SELECT * FROM cost_budgets ${where} ORDER BY created_at DESC, id ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public updateCostBudget(id: string, raw: CostBudgetUpdateInput): CostBudgetRecord | null {
    const existing = this.getCostBudget(id);
    if (!existing) return null;
    const patch = CostBudgetUpdateInputSchema.parse(raw);

    const nextWindow = patch.window ?? existing.window;
    const nextSoft =
      patch.softWarnUsd !== undefined ? patch.softWarnUsd : existing.softWarnUsd;
    const nextHard =
      patch.hardLimitUsd !== undefined ? patch.hardLimitUsd : existing.hardLimitUsd;
    if (nextSoft == null && nextHard == null) {
      throw new GuardrailError(
        "INVALID_COST_BUDGET",
        "At least one of softWarnUsd or hardLimitUsd must remain set",
      );
    }
    if (nextSoft != null && nextHard != null && nextSoft > nextHard) {
      throw new GuardrailError(
        "INVALID_COST_BUDGET",
        "softWarnUsd must be less than or equal to hardLimitUsd",
      );
    }
    const nextAction = patch.action ?? existing.action;
    const nextEnabled = patch.enabled ?? existing.enabled;
    const now = Date.now();

    this.ctx.coreDb.db
      .prepare(
        `UPDATE cost_budgets
         SET window = ?, soft_warn_usd = ?, hard_limit_usd = ?, action = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextWindow,
        nextSoft,
        nextHard,
        nextAction,
        nextEnabled ? 1 : 0,
        now,
        id,
      );
    this.clearAlertDedupForBudget(id);
    return this.getCostBudget(id);
  }

  public deleteCostBudget(id: string): boolean {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM cost_budgets WHERE id = ?")
      .run(id);
    this.clearAlertDedupForBudget(id);
    return Number(info.changes) > 0;
  }

  /**
   * Computes real USD spend across a UTC daily or monthly window for global, bot, or workstream scope.
   * Uses `session_events` (`kind = 'usage'`) first, and falls back to `sessions` token counters for
   * sessions updated inside the window that lack matching usage events.
   */
  public computeWindowSpendUsd(params: {
    scopeType: CostBudgetScopeType;
    scopeId?: string | null;
    window: CostBudgetWindow;
    now?: number;
  }): number {
    const now = params.now ?? Date.now();
    const { windowStartAt, windowEndAt } = getUtcWindowBounds(params.window, now);

    const conds = [
      "e.kind = 'usage'",
      "e.superseded = 0",
      "e.created_at >= ?",
      "e.created_at < ?",
    ];
    const args: Array<string | number> = [windowStartAt, windowEndAt];
    if (params.scopeType === "bot" && params.scopeId) {
      conds.push("s.bot_id = ?");
      args.push(params.scopeId);
    } else if (params.scopeType === "workstream" && params.scopeId) {
      conds.push("s.workstream_id = ?");
      args.push(params.scopeId);
    }

    const usageRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, s.model
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${conds.join(" AND ")}`,
      )
      .all(...args) as Array<{
      session_id: string;
      payload_json: string;
      model: string;
    }>;

    let totalUsd = 0;
    const sessionsWithUsageEvents = new Set<string>();
    for (const r of usageRows) {
      sessionsWithUsageEvents.add(r.session_id);
      try {
        const p = JSON.parse(r.payload_json) as {
          inputTokens?: number;
          cachedTokens?: number;
          outputTokens?: number;
        };
        const q = computeTokenQuadrant({
          inputTokens: typeof p.inputTokens === "number" ? p.inputTokens : 0,
          cachedTokens: typeof p.cachedTokens === "number" ? p.cachedTokens : 0,
          outputTokens: typeof p.outputTokens === "number" ? p.outputTokens : 0,
        });
        const usd = estimateTokenCostUsd({
          model: r.model,
          uncachedInputTokens: q.uncachedInput,
          cachedTokens: q.cachedInput,
          outputTokens: q.output,
        });
        if (usd !== null) totalUsd += usd;
      } catch {
        // Ignore malformed usage payload
      }
    }

    // Fallback strictly for legacy sessions created inside this window that have persisted token totals
    // but ZERO historical usage events (prevents multi-day lifetime totals from falsely blowing daily budgets).
    const sessConds = [
      "created_at >= ?",
      "updated_at >= ?",
      "updated_at < ?",
      "(total_input_tokens > 0 OR total_output_tokens > 0)",
      "NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id = sessions.id AND e.kind = 'usage' AND e.superseded = 0)",
    ];
    const sessArgs: Array<string | number> = [windowStartAt, windowStartAt, windowEndAt];
    if (params.scopeType === "bot" && params.scopeId) {
      sessConds.push("bot_id = ?");
      sessArgs.push(params.scopeId);
    } else if (params.scopeType === "workstream" && params.scopeId) {
      sessConds.push("workstream_id = ?");
      sessArgs.push(params.scopeId);
    }
    const sessRows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, model, total_input_tokens, total_cached_tokens, total_output_tokens
         FROM sessions
         WHERE ${sessConds.join(" AND ")}`,
      )
      .all(...sessArgs) as Array<{
      id: string;
      model: string;
      total_input_tokens: number;
      total_cached_tokens: number;
      total_output_tokens: number;
    }>;

    for (const s of sessRows) {
      if (sessionsWithUsageEvents.has(s.id)) continue;
      const q = computeTokenQuadrant({
        inputTokens: Number(s.total_input_tokens ?? 0),
        cachedTokens: Number(s.total_cached_tokens ?? 0),
        outputTokens: Number(s.total_output_tokens ?? 0),
      });
      const usd = estimateTokenCostUsd({
        model: s.model,
        uncachedInputTokens: q.uncachedInput,
        cachedTokens: q.cachedInput,
        outputTokens: q.output,
      });
      if (usd !== null) totalUsd += usd;
    }

    return roundUsd(totalUsd);
  }

  private resolveScopeLabel(budget: CostBudgetRecord): string | null {
    if (budget.scopeType === "global") return "Global";
    if (budget.scopeType === "bot" && budget.scopeId) {
      return this.deps.getBot(budget.scopeId)?.name ?? budget.scopeId;
    }
    if (budget.scopeType === "workstream" && budget.scopeId) {
      return this.deps.getWorkstream(budget.scopeId)?.title ?? budget.scopeId;
    }
    return budget.scopeId;
  }

  public buildBudgetStatusItem(
    budget: CostBudgetRecord,
    now = Date.now(),
  ): CostBudgetStatusItem {
    const { windowStartAt, windowEndAt } = getUtcWindowBounds(budget.window, now);
    const currentSpendUsd = this.computeWindowSpendUsd({
      scopeType: budget.scopeType,
      scopeId: budget.scopeId,
      window: budget.window,
      now,
    });
    const softWarnReached =
      budget.softWarnUsd !== null && currentSpendUsd >= budget.softWarnUsd;
    const hardLimitReached =
      budget.hardLimitUsd !== null && currentSpendUsd >= budget.hardLimitUsd;
    const referenceCap = budget.hardLimitUsd ?? budget.softWarnUsd;
    const utilizationPct =
      referenceCap !== null && referenceCap > 0
        ? Math.round((currentSpendUsd / referenceCap) * 1000) / 10
        : referenceCap === 0 && currentSpendUsd > 0
          ? 100
          : null;

    return {
      ...budget,
      scopeLabel: this.resolveScopeLabel(budget),
      currentSpendUsd,
      windowStartAt,
      windowEndAt,
      softWarnReached,
      hardLimitReached,
      utilizationPct,
    };
  }

  public getCostBudgetsStatus(now = Date.now()): CostBudgetStatusResponse {
    const all = this.listCostBudgets();
    const budgets = all.map((b) => this.buildBudgetStatusItem(b, now));
    const totalDailySpendUsd = this.computeWindowSpendUsd({
      scopeType: "global",
      window: "daily",
      now,
    });
    const totalMonthlySpendUsd = this.computeWindowSpendUsd({
      scopeType: "global",
      window: "monthly",
      now,
    });
    return {
      generatedAt: now,
      totalDailySpendUsd,
      totalMonthlySpendUsd,
      budgets,
    };
  }

  /**
   * Evaluates all matching enabled budgets (`global`, `bot`, `workstream`) for an incoming turn.
   * Deduplicates soft/hard alert emissions once per `(budgetId, windowKey, level)`.
   */
  public evaluateTurnBudgets(params: {
    sessionId: string;
    botId: string;
    workstreamId?: string | null;
    now?: number;
  }): TurnBudgetEvaluation {
    const now = params.now ?? Date.now();
    this.pruneExpiredAlertedWindowKeys(now);
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM cost_budgets
         WHERE enabled = 1
           AND (
             scope_type = 'global'
             OR (scope_type = 'bot' AND scope_id = ?)
             OR (scope_type = 'workstream' AND scope_id = ?)
           )
         ORDER BY created_at ASC`,
      )
      .all(params.botId, params.workstreamId ?? "__none__") as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      return { blockedBy: null, escalateL2By: null, triggeredAlerts: [] };
    }

    let blockedBy: CostBudgetStatusItem | null = null;
    let escalateL2By: CostBudgetStatusItem | null = null;
    const triggeredAlerts: TriggeredBudgetAlert[] = [];

    for (const row of rows) {
      const budget = this.mapRow(row);
      const status = this.buildBudgetStatusItem(budget, now);
      const { windowKey } = getUtcWindowBounds(budget.window, now);

      if (status.hardLimitReached) {
        const hardKey = `${budget.id}::${windowKey}::hard`;
        if (!this.alertedWindowKeys.has(hardKey)) {
          this.alertedWindowKeys.add(hardKey);
          triggeredAlerts.push({ budget: status, level: "hard" });
        }
        if (budget.action === "block" && !blockedBy) {
          blockedBy = status;
        } else if (budget.action === "escalate_l2" && !escalateL2By) {
          escalateL2By = status;
        }
      } else if (status.softWarnReached) {
        const softKey = `${budget.id}::${windowKey}::soft`;
        if (!this.alertedWindowKeys.has(softKey)) {
          this.alertedWindowKeys.add(softKey);
          triggeredAlerts.push({ budget: status, level: "soft" });
        }
      }
    }

    return { blockedBy, escalateL2By, triggeredAlerts };
  }
}
