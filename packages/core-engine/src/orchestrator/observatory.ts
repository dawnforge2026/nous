import {
  classifyToolCategory,
  computeTokenQuadrant,
  estimateTokenCostUsd,
  ToolCategorySchema,
  type ObservatoryBotUsage,
  type ObservatoryCategoryLatency,
  type ObservatoryDailyUsage,
  type ObservatoryLatencyCategory,
  type ObservatoryOverview,
  type ObservatoryRange,
  type ObservatoryRecentRun,
  type ObservatoryToolStat,
  type ToolCategory,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import {
  addCostCoverageSlice,
  classifyObservatoryToolCategory,
  computePercentile,
  createCostCoverageAccumulator,
  finalizeCostCoverage,
  normalizeObservatoryToolName,
  type CostCoverageAccumulator,
} from "./helpers.js";
import type {
  BotRecord,
  NodeRecord,
  ObservatoryQueryOptions,
  SessionRecord,
} from "./types.js";

export interface ObservatoryServiceDeps {
  getBot(botId: string): BotRecord | null;
  getBotByNameOrId(idOrName: string): BotRecord | null;
  listNodes(): NodeRecord[];
}

export class ObservatoryService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: ObservatoryServiceDeps,
  ) {}

  private resolveObservatoryWindow(opts: ObservatoryQueryOptions | undefined, now: number): {
    range?: ObservatoryRange;
    rangeHours?: number;
    sinceMs?: number;
  } {
    if (typeof opts?.rangeHours === "number" && Number.isFinite(opts.rangeHours) && opts.rangeHours > 0) {
      return {
        ...(opts.range ? { range: opts.range } : {}),
        rangeHours: opts.rangeHours,
        sinceMs: now - Math.round(opts.rangeHours * 3_600_000),
      };
    }
    const range = opts?.range;
    if (!range || range === "all") {
      return range ? { range } : {};
    }
    if (range === "today") {
      const d = new Date(now);
      const startOfUtcDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      const elapsedHours = Math.max(1 / 60, (now - startOfUtcDay) / 3_600_000);
      return {
        range: "today",
        rangeHours: Number(elapsedHours.toFixed(2)),
        sinceMs: startOfUtcDay,
      };
    }
    if (range === "24h") {
      return { range: "24h", rangeHours: 24, sinceMs: now - 24 * 3_600_000 };
    }
    if (range === "7d") {
      return { range: "7d", rangeHours: 168, sinceMs: now - 168 * 3_600_000 };
    }
    if (range === "30d") {
      return { range: "30d", rangeHours: 720, sinceMs: now - 720 * 3_600_000 };
    }
    return {};
  }

  /**
   * Native Observatory overview reading directly from Hub SQLite event/session/job/node tables
   * (zero external log scrapers or crawlers).
   * Supports optional time-range (`range: today|24h|7d|30d|all` or `rangeHours`) and `botId` filtering,
   * while exposing `dailyUsage[]`, `byBot[]`, `recentRuns[]`, and generic `toolLatencyByCategory[]`.
   */
  public getObservatoryOverview(opts?: ObservatoryQueryOptions): ObservatoryOverview {
    const now = opts?.now ?? Date.now();
    const { range, rangeHours, sinceMs } = this.resolveObservatoryWindow(opts, now);
    const rawBotRef = typeof opts?.botId === "string" && opts.botId.trim().length > 0 ? opts.botId.trim() : undefined;
    const resolvedBot = rawBotRef ? this.deps.getBotByNameOrId(rawBotRef) : null;
    const botId = resolvedBot ? resolvedBot.id : rawBotRef;

    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    const totalCostAcc = createCostCoverageAccumulator();

    // Daily usage accumulation (YYYY-MM-DD UTC)
    const dailyMap = new Map<
      string,
      {
        grossInput: number;
        cachedInput: number;
        uncachedInput: number;
        output: number;
        steps: number;
        sessionIds: Set<string>;
        costAcc: CostCoverageAccumulator;
      }
    >();
    const ensureDayByDate = (date: string) => {
      let entry = dailyMap.get(date);
      if (!entry) {
        entry = {
          grossInput: 0,
          cachedInput: 0,
          uncachedInput: 0,
          output: 0,
          steps: 0,
          sessionIds: new Set(),
          costAcc: createCostCoverageAccumulator(),
        };
        dailyMap.set(date, entry);
      }
      return entry;
    };
    const ensureDay = (ts: number) => ensureDayByDate(new Date(ts).toISOString().slice(0, 10));

    // Per-bot usage accumulation
    const botAggMap = new Map<
      string,
      {
        grossInput: number;
        cachedInput: number;
        output: number;
        sessionIds: Set<string>;
        costAcc: CostCoverageAccumulator;
      }
    >();
    const ensureBotAgg = (bid: string) => {
      let entry = botAggMap.get(bid);
      if (!entry) {
        entry = {
          grossInput: 0,
          cachedInput: 0,
          output: 0,
          sessionIds: new Set(),
          costAcc: createCostCoverageAccumulator(),
        };
        botAggMap.set(bid, entry);
      }
      return entry;
    };

    // Always inspect usage events within window for tokens, byBot, and dailyUsage
    const usageConditions = ["e.kind = 'usage'", "e.superseded = 0"];
    const usageArgs: Array<string | number> = [];
    if (sinceMs !== undefined) {
      usageConditions.push("e.created_at >= ?");
      usageArgs.push(sinceMs);
    }
    if (botId) {
      usageConditions.push("s.bot_id = ?");
      usageArgs.push(botId);
    }
    const usageRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.created_at, s.bot_id, s.model
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${usageConditions.join(" AND ")}`,
      )
      .all(...usageArgs) as Array<{
      session_id: string;
      payload_json: string;
      created_at: number;
      bot_id: string;
      model: string;
    }>;

    // Track per-session non-superseded usage event totals (across ALL time for sessions active in window)
    // so we can reconcile interrupted-turn live-flushed residuals from `sessions.total_*` without double counting.
    const evTotalsBySession = new Map<
      string,
      { uncachedInput: number; cachedInput: number; output: number }
    >();
    const recordSessionUsageEventTotals = (
      sessionId: string,
      q: { uncachedInput: number; cachedInput: number; output: number },
    ) => {
      const prev = evTotalsBySession.get(sessionId);
      if (prev) {
        prev.uncachedInput += q.uncachedInput;
        prev.cachedInput += q.cachedInput;
        prev.output += q.output;
      } else {
        evTotalsBySession.set(sessionId, {
          uncachedInput: q.uncachedInput,
          cachedInput: q.cachedInput,
          output: q.output,
        });
      }
    };

    for (const r of usageRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          inputTokens?: number;
          cachedTokens?: number;
          outputTokens?: number;
          costUsd?: number;
        };
        const q = computeTokenQuadrant({
          inputTokens: typeof p.inputTokens === "number" ? p.inputTokens : 0,
          cachedTokens: typeof p.cachedTokens === "number" ? p.cachedTokens : 0,
          outputTokens: typeof p.outputTokens === "number" ? p.outputTokens : 0,
        });
        recordSessionUsageEventTotals(r.session_id, q);
        const reportedCost =
          typeof p.costUsd === "number" && Number.isFinite(p.costUsd) && p.costUsd >= 0
            ? p.costUsd
            : null;
        const costUsd =
          reportedCost ??
          estimateTokenCostUsd({
            model: r.model,
            uncachedInputTokens: q.uncachedInput,
            cachedTokens: q.cachedInput,
            outputTokens: q.output,
          });
        const slice = {
          uncachedInput: q.uncachedInput,
          cachedInput: q.cachedInput,
          output: q.output,
          costUsd,
          model: r.model,
        };

        const day = ensureDay(Number(r.created_at));
        day.grossInput += q.grossInput;
        day.cachedInput += q.cachedInput;
        day.uncachedInput += q.uncachedInput;
        day.output += q.output;
        day.sessionIds.add(r.session_id);
        addCostCoverageSlice(day.costAcc, slice);

        totalInput += q.grossInput;
        totalCached += q.cachedInput;
        totalOutput += q.output;
        addCostCoverageSlice(totalCostAcc, slice);

        const b = ensureBotAgg(r.bot_id);
        b.grossInput += q.grossInput;
        b.cachedInput += q.cachedInput;
        b.output += q.output;
        b.sessionIds.add(r.session_id);
        addCostCoverageSlice(b.costAcc, slice);
      } catch {
        // ignore malformed row
      }
    }

    // Reconcile interrupted-turn / legacy session residuals (tokens persisted to `sessions.total_*`
    // via `flushLiveStepUsageInDb()` without a terminal `usage` event) consistently across `all`,
    // windowed ranges (`today`/`24h`/`7d`/`30d`), `byBot`, and `dailyUsage`.
    const sessTokConditions: string[] = [];
    const sessTokArgs: Array<string | number> = [];
    if (botId) {
      sessTokConditions.push("bot_id = ?");
      sessTokArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      sessTokConditions.push("updated_at >= ?");
      sessTokArgs.push(sinceMs);
    }
    const sessTokWhere = sessTokConditions.length > 0 ? `WHERE ${sessTokConditions.join(" AND ")}` : "";
    const sessTokRows = this.ctx.coreDb.db
      .prepare(
        `SELECT id, bot_id, model, total_input_tokens, total_cached_tokens, total_output_tokens, updated_at
         FROM sessions ${sessTokWhere}`,
      )
      .all(...sessTokArgs) as Array<{
      id: string;
      bot_id: string;
      model: string;
      total_input_tokens: number;
      total_cached_tokens: number;
      total_output_tokens: number;
      updated_at: number;
    }>;

    // When windowed, include pre-window usage events for sessions updated within the window so
    // `evTotalsBySession` captures ALL usage events already accounted for on those sessions.
    if (sinceMs !== undefined && sessTokRows.length > 0) {
      const priorUsageConditions = [
        "e.kind = 'usage'",
        "e.superseded = 0",
        "e.created_at < ?",
        "s.updated_at >= ?",
        "(s.total_input_tokens > 0 OR s.total_cached_tokens > 0 OR s.total_output_tokens > 0)",
      ];
      const priorUsageArgs: Array<string | number> = [sinceMs, sinceMs];
      if (botId) {
        priorUsageConditions.push("s.bot_id = ?");
        priorUsageArgs.push(botId);
      }
      const priorUsageRows = this.ctx.coreDb.db
        .prepare(
          `SELECT e.session_id, e.payload_json
           FROM session_events e
           JOIN sessions s ON s.id = e.session_id
           WHERE ${priorUsageConditions.join(" AND ")}`,
        )
        .all(...priorUsageArgs) as Array<{ session_id: string; payload_json: string }>;
      for (const r of priorUsageRows) {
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
          recordSessionUsageEventTotals(r.session_id, q);
        } catch {
          // ignore malformed row
        }
      }
    }

    for (const s of sessTokRows) {
      const b = ensureBotAgg(s.bot_id);
      b.sessionIds.add(s.id);

      const sessQ = computeTokenQuadrant({
        inputTokens: Number(s.total_input_tokens ?? 0),
        cachedTokens: Number(s.total_cached_tokens ?? 0),
        outputTokens: Number(s.total_output_tokens ?? 0),
      });
      const evSum = evTotalsBySession.get(s.id);
      const residualUncached = Math.max(0, sessQ.uncachedInput - (evSum?.uncachedInput ?? 0));
      const residualCached = Math.max(0, sessQ.cachedInput - (evSum?.cachedInput ?? 0));
      const residualOutput = Math.max(0, sessQ.output - (evSum?.output ?? 0));
      const residualGross = residualUncached + residualCached;

      if (residualGross > 0 || residualOutput > 0) {
        const residualCostUsd = estimateTokenCostUsd({
          model: s.model,
          uncachedInputTokens: residualUncached,
          cachedTokens: residualCached,
          outputTokens: residualOutput,
        });
        const residualSlice = {
          uncachedInput: residualUncached,
          cachedInput: residualCached,
          output: residualOutput,
          costUsd: residualCostUsd,
          model: s.model,
        };

        totalInput += residualGross;
        totalCached += residualCached;
        totalOutput += residualOutput;
        addCostCoverageSlice(totalCostAcc, residualSlice);

        b.grossInput += residualGross;
        b.cachedInput += residualCached;
        b.output += residualOutput;
        addCostCoverageSlice(b.costAcc, residualSlice);

        const day = ensureDay(Number(s.updated_at));
        day.grossInput += residualGross;
        day.cachedInput += residualCached;
        day.uncachedInput += residualUncached;
        day.output += residualOutput;
        day.sessionIds.add(s.id);
        addCostCoverageSlice(day.costAcc, residualSlice);
      }
    }

    const sessConditions: string[] = [];
    const sessArgs: Array<string | number> = [];
    if (botId) {
      sessConditions.push("bot_id = ?");
      sessArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      sessConditions.push("updated_at >= ?");
      sessArgs.push(sinceMs);
    }
    const sessWhere = sessConditions.length > 0 ? `WHERE ${sessConditions.join(" AND ")}` : "";
    const activeWindowSessions = this.ctx.coreDb.db
      .prepare(`SELECT id, bot_id, status, root_session_id, updated_at FROM sessions ${sessWhere}`)
      .all(...sessArgs) as Array<{
      id: string;
      bot_id: string;
      status: string;
      root_session_id: string;
      updated_at: number;
    }>;

    const sessionsByStatus: Record<string, number> = {};
    let totalSessions = 0;
    const qualifyingRootIds = new Map<string, number>();
    for (const s of activeWindowSessions) {
      sessionsByStatus[s.status] = (sessionsByStatus[s.status] ?? 0) + 1;
      totalSessions += 1;
      if (sinceMs !== undefined) {
        ensureBotAgg(s.bot_id).sessionIds.add(s.id);
      }
      const prevUpdated = qualifyingRootIds.get(s.root_session_id) ?? 0;
      if (Number(s.updated_at) > prevUpdated) {
        qualifyingRootIds.set(s.root_session_id, Number(s.updated_at));
      }
    }

    const jobConditions: string[] = [];
    const jobArgs: Array<string | number> = [];
    if (botId) {
      jobConditions.push("s.bot_id = ?");
      jobArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      jobConditions.push("j.created_at >= ?");
      jobArgs.push(sinceMs);
    }
    const jobWhere = jobConditions.length > 0 ? `WHERE ${jobConditions.join(" AND ")}` : "";
    const jobStateRows = this.ctx.coreDb.db
      .prepare(
        `SELECT j.state, COUNT(*) AS cnt
         FROM jobs j
         JOIN sessions s ON s.id = j.session_id
         ${jobWhere}
         GROUP BY j.state`,
      )
      .all(...jobArgs) as Array<{ state: string; cnt: number }>;
    const jobsByState: Record<string, number> = {};
    let totalJobs = 0;
    for (const r of jobStateRows) {
      const c = Number(r.cnt);
      jobsByState[String(r.state)] = c;
      totalJobs += c;
    }

    const draftConditions: string[] = [];
    const draftArgs: Array<string | number> = [];
    if (botId) {
      draftConditions.push("s.bot_id = ?");
      draftArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      draftConditions.push("d.created_at >= ?");
      draftArgs.push(sinceMs);
    }
    const draftWhere = draftConditions.length > 0 ? `WHERE ${draftConditions.join(" AND ")}` : "";
    const draftRows = this.ctx.coreDb.db
      .prepare(
        `SELECT d.status, COUNT(*) AS cnt
         FROM skill_drafts d
         LEFT JOIN sessions s ON s.id = d.source_session
         ${draftWhere}
         GROUP BY d.status`,
      )
      .all(...draftArgs) as Array<{ status: string; cnt: number }>;
    const draftCounts = { proposed: 0, applied: 0, rejected: 0 };
    for (const r of draftRows) {
      if (r.status === "proposed") draftCounts.proposed = Number(r.cnt);
      else if (r.status === "applied") draftCounts.applied = Number(r.cnt);
      else if (r.status === "rejected") draftCounts.rejected = Number(r.cnt);
    }

    // Compute exact per-day tool step counts via SQL GROUP BY so high-volume windows (>10,000 tool calls)
    // never truncate earlier days to `steps: 0`.
    const dailyStepConditions = ["e.kind = 'tool_call'", "e.superseded = 0"];
    const dailyStepArgs: Array<string | number> = [];
    if (botId) {
      dailyStepConditions.push("s.bot_id = ?");
      dailyStepArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      dailyStepConditions.push("e.created_at >= ?");
      dailyStepArgs.push(sinceMs);
    }
    const dailyStepRows = this.ctx.coreDb.db
      .prepare(
        `SELECT strftime('%Y-%m-%d', e.created_at / 1000, 'unixepoch') AS date,
                e.session_id,
                COUNT(*) AS steps
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${dailyStepConditions.join(" AND ")}
         GROUP BY date, e.session_id`,
      )
      .all(...dailyStepArgs) as Array<{ date: string | null; session_id: string; steps: number }>;
    for (const r of dailyStepRows) {
      if (!r.date) continue;
      const day = ensureDayByDate(r.date);
      day.steps += Number(r.steps ?? 0);
      day.sessionIds.add(r.session_id);
    }

    // Build tool call duration breakdown + generic protocol category P50/P95 latency
    // (capped at latest 10,000 tool_call rows strictly for callId -> name/category lookup).
    const toolCallConditions = ["e.kind = 'tool_call'", "e.superseded = 0"];
    const toolCallArgs: Array<string | number> = [];
    if (botId) {
      toolCallConditions.push("s.bot_id = ?");
      toolCallArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      // Look slightly before sinceMs so long-running tools finishing inside window still resolve their name
      toolCallConditions.push("e.created_at >= ?");
      toolCallArgs.push(sinceMs - 3_600_000);
    }
    const callNames = new Map<string, string>();
    const callCategories = new Map<string, ToolCategory>();
    const toolCallRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${toolCallConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT 10000`,
      )
      .all(...toolCallArgs) as Array<{ session_id: string; payload_json: string }>;
    for (const r of toolCallRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          callId?: string;
          name?: string;
          toolCategory?: unknown;
        };
        if (p.callId && p.name) {
          const scopedKey = `${r.session_id}::${p.callId}`;
          callNames.set(scopedKey, p.name);
          const parsedCat = ToolCategorySchema.safeParse(p.toolCategory);
          const cat: ToolCategory = parsedCat.success ? parsedCat.data : classifyToolCategory(p.name);
          callCategories.set(scopedKey, cat);
        }
      } catch {
        // ignore malformed row
      }
    }

    const toolResConditions = ["e.kind = 'tool_result'", "e.superseded = 0"];
    const toolResArgs: Array<string | number> = [];
    if (botId) {
      toolResConditions.push("s.bot_id = ?");
      toolResArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      toolResConditions.push("e.created_at >= ?");
      toolResArgs.push(sinceMs);
    }
    const toolBuckets = new Map<
      string,
      {
        calls: number;
        errors: number;
        totalMs: number;
        maxMs: number;
        categoryCounts: Map<ToolCategory, number>;
      }
    >();
    const categoryBuckets = new Map<
      ObservatoryLatencyCategory,
      { durations: number[]; errors: number; totalMs: number }
    >();
    const recordCategorySample = (cat: ObservatoryLatencyCategory, durMs: number, isError: boolean) => {
      let b = categoryBuckets.get(cat);
      if (!b) {
        b = { durations: [], errors: 0, totalMs: 0 };
        categoryBuckets.set(cat, b);
      }
      const cleanDur = Math.max(0, Math.round(Number.isFinite(durMs) ? durMs : 0));
      b.durations.push(cleanDur);
      b.totalMs += cleanDur;
      if (isError) b.errors += 1;
    };

    const toolResRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.payload_json, e.duration_ms
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${toolResConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT 10000`,
      )
      .all(...toolResArgs) as Array<{ session_id: string; payload_json: string; duration_ms: number | null }>;
    for (const r of toolResRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          callId?: string;
          isError?: boolean;
          durationMs?: number;
          toolCategory?: unknown;
        };
        const scopedKey = p.callId ? `${r.session_id}::${p.callId}` : undefined;
        const rawName = (scopedKey ? callNames.get(scopedKey) : undefined) ?? "tool";
        const name = normalizeObservatoryToolName(rawName);
        const dur = Number(r.duration_ms ?? p.durationMs ?? 0);

        const parsedResCat = ToolCategorySchema.safeParse(p.toolCategory);
        const cat: ToolCategory = parsedResCat.success
          ? parsedResCat.data
          : ((scopedKey ? callCategories.get(scopedKey) : undefined) ??
            classifyToolCategory(rawName));

        const cur = toolBuckets.get(name) ?? {
          calls: 0,
          errors: 0,
          totalMs: 0,
          maxMs: 0,
          categoryCounts: new Map<ToolCategory, number>(),
        };
        cur.calls += 1;
        if (p.isError) cur.errors += 1;
        cur.totalMs += dur;
        if (dur > cur.maxMs) cur.maxMs = dur;
        cur.categoryCounts.set(cat, (cur.categoryCounts.get(cat) ?? 0) + 1);
        toolBuckets.set(name, cur);

        recordCategorySample(cat, dur, Boolean(p.isError));
      } catch {
        // ignore
      }
    }

    // Include `approval_wait` latency dimension from approval_req <-> approval_res pairs
    const apprConditions = ["e.kind IN ('approval_req', 'approval_res')", "e.superseded = 0"];
    const apprArgs: Array<string | number> = [];
    if (botId) {
      apprConditions.push("s.bot_id = ?");
      apprArgs.push(botId);
    }
    if (sinceMs !== undefined) {
      apprConditions.push("e.created_at >= ?");
      apprArgs.push(sinceMs - 3_600_000);
    }
    const apprRows = this.ctx.coreDb.db
      .prepare(
        `SELECT e.session_id, e.seq, e.kind, e.payload_json, e.created_at, s.status
         FROM session_events e
         JOIN sessions s ON s.id = e.session_id
         WHERE ${apprConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT 5000`,
      )
      .all(...apprArgs) as Array<{
      session_id: string;
      seq: number;
      kind: string;
      payload_json: string;
      created_at: number;
      status: string;
    }>;
    apprRows.reverse();
    const obsApprovalReqs = new Map<
      string,
      { createdAt: number; status: string; resolved: boolean }
    >();
    for (const r of apprRows) {
      try {
        const p = JSON.parse(r.payload_json) as {
          approvalId?: string;
          createdAt?: number;
          resolvedAt?: number;
          decision?: string;
        };
        const aid = typeof p.approvalId === "string" && p.approvalId.trim() ? p.approvalId.trim() : `seq_${r.seq}`;
        const key = `${r.session_id}::${aid}`;
        if (r.kind === "approval_req") {
          const reqTs = typeof p.createdAt === "number" && Number.isFinite(p.createdAt) ? p.createdAt : Number(r.created_at);
          obsApprovalReqs.set(key, { createdAt: reqTs, status: r.status, resolved: false });
        } else if (r.kind === "approval_res") {
          const req = obsApprovalReqs.get(key);
          const resTs = typeof p.resolvedAt === "number" && Number.isFinite(p.resolvedAt) ? p.resolvedAt : Number(r.created_at);
          if (req && !req.resolved) {
            req.resolved = true;
            if (sinceMs === undefined || resTs >= sinceMs) {
              recordCategorySample("approval_wait", Math.max(0, resTs - req.createdAt), p.decision === "reject");
            }
          }
        }
      } catch {
        // ignore
      }
    }
    for (const req of obsApprovalReqs.values()) {
      if (!req.resolved && req.status === "awaiting_approval" && (sinceMs === undefined || req.createdAt >= sinceMs)) {
        recordCategorySample("approval_wait", Math.max(0, now - req.createdAt), false);
      }
    }

    const formatToolCategoryLabel = (cat: ToolCategory, toolName: string): string => {
      if (toolName === "Search") return "Search";
      if (toolName === "Plan") return "Plan";
      switch (cat) {
        case "shell":
          return "Shell";
        case "file_read":
        case "file_edit":
          return "File";
        case "mcp":
          return "MCP";
        case "delegate":
        case "subagent":
          return "Subagent";
        case "browser":
          return "Browser";
        case "computer":
          return "Computer";
        case "mobile":
          return "Mobile";
        default:
          return classifyObservatoryToolCategory(toolName);
      }
    };

    const toolStats: ObservatoryToolStat[] = [...toolBuckets.entries()]
      .map(([toolName, b]) => {
        let dominantCat: ToolCategory = "other";
        let dominantCount = -1;
        for (const [cat, cnt] of b.categoryCounts) {
          if (cnt > dominantCount) {
            dominantCat = cat;
            dominantCount = cnt;
          }
        }
        return {
          toolName,
          category: formatToolCategoryLabel(dominantCat, toolName),
          calls: b.calls,
          errors: b.errors,
          avgDurationMs: b.calls > 0 ? Math.round(b.totalMs / b.calls) : 0,
          maxDurationMs: b.maxMs,
        };
      })
      .sort((a, b) => b.calls - a.calls);

    const toolLatencyByCategory: ObservatoryCategoryLatency[] = [...categoryBuckets.entries()]
      .map(([category, b]) => {
        const sorted = [...b.durations].sort((a, c) => a - c);
        const calls = sorted.length;
        return {
          category,
          calls,
          p50Ms: computePercentile(sorted, 0.5),
          p95Ms: computePercentile(sorted, 0.95),
          avgMs: calls > 0 ? Math.round(b.totalMs / calls) : 0,
          errorRate: calls > 0 ? Number((b.errors / calls).toFixed(4)) : 0,
        };
      })
      .sort((a, b) => (b.calls !== a.calls ? b.calls - a.calls : b.p95Ms - a.p95Ms));

    const dailyUsage: ObservatoryDailyUsage[] = [...dailyMap.entries()]
      .map(([date, d]) => {
        const cost = finalizeCostCoverage(d.costAcc);
        return {
          date,
          uncachedInput: d.uncachedInput,
          cachedInput: d.cachedInput,
          output: d.output,
          grossInput: d.grossInput,
          steps: d.steps,
          sessions: d.sessionIds.size,
          estimatedCostUsd: cost.estimatedCostUsd,
          knownCostUsd: cost.knownCostUsd,
          costCoverageRatio: cost.costCoverageRatio,
          unpricedTokens: cost.unpricedTokens,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    const botCache = new Map<string, BotRecord | null>();
    const getBotCached = (id: string): BotRecord | null => {
      if (!botCache.has(id)) botCache.set(id, this.deps.getBot(id));
      return botCache.get(id) ?? null;
    };

    const byBot: ObservatoryBotUsage[] = [...botAggMap.entries()]
      .map(([bid, b]) => {
        const botRec = getBotCached(bid);
        const q = computeTokenQuadrant({
          inputTokens: b.grossInput,
          cachedTokens: b.cachedInput,
          outputTokens: b.output,
        });
        const cost = finalizeCostCoverage(b.costAcc);
        return {
          botId: bid,
          name: botRec?.name ?? bid,
          slug: botRec?.slug ?? bid,
          sessionCount: b.sessionIds.size,
          uncachedInput: q.uncachedInput,
          cachedInput: q.cachedInput,
          output: q.output,
          grossInput: q.grossInput,
          cacheHitRatio: q.grossInput > 0 ? Math.min(1, q.cachedInput / q.grossInput) : 0,
          weightedCostUnits: q.weightedCostUnits,
          estimatedCostUsd: cost.estimatedCostUsd,
          knownCostUsd: cost.knownCostUsd,
          costCoverageRatio: cost.costCoverageRatio,
          unpricedTokens: cost.unpricedTokens,
        };
      })
      .sort((a, b) =>
        b.uncachedInput !== a.uncachedInput
          ? b.uncachedInput - a.uncachedInput
          : b.weightedCostUnits - a.weightedCostUnits,
      );

    // Recent runs grouped by root_session_id (most recent 50 task trees matching window/bot filters)
    const topRootIds = [...qualifyingRootIds.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([rid]) => rid);
    const recentRuns: ObservatoryRecentRun[] = [];
    if (topRootIds.length > 0) {
      const rootPlaceholders = topRootIds.map(() => "?").join(", ");
      const treeRows = this.ctx.coreDb.db
        .prepare(
          `SELECT * FROM sessions
           WHERE root_session_id IN (${rootPlaceholders})
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...topRootIds) as Array<Record<string, unknown>>;
      const treeSessions = treeRows.map((r) => this.ctx.mapSessionRow(r));
      const allTreeSessionIds = treeSessions.map((s) => s.id);
      const treeSessPlaceholders = allTreeSessionIds.map(() => "?").join(", ");
      const treeJobRows =
        allTreeSessionIds.length > 0
          ? (this.ctx.coreDb.db
              .prepare(
                `SELECT session_id, state, created_at
                 FROM jobs
                 WHERE session_id IN (${treeSessPlaceholders})
                 ORDER BY created_at DESC`,
              )
              .all(...allTreeSessionIds) as Array<{ session_id: string; state: string; created_at: number }>)
          : [];
      const jobStatesBySession = new Map<string, string[]>();
      for (const jr of treeJobRows) {
        const list = jobStatesBySession.get(jr.session_id) ?? [];
        list.push(jr.state);
        jobStatesBySession.set(jr.session_id, list);
      }

      const sessionsByRoot = new Map<string, SessionRecord[]>();
      for (const s of treeSessions) {
        const list = sessionsByRoot.get(s.rootSessionId) ?? [];
        list.push(s);
        sessionsByRoot.set(s.rootSessionId, list);
      }

      for (const rootId of topRootIds) {
        const group = sessionsByRoot.get(rootId);
        if (!group || group.length === 0) continue;
        const rootSess = group.find((s) => s.id === rootId) ?? group[0]!;
        const latestSess = [...group].sort((a, b) => {
          if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
          if (a.status !== "closed" && b.status === "closed") return -1;
          if (b.status !== "closed" && a.status === "closed") return 1;
          return b.createdAt - a.createdAt;
        })[0]!;

        const seenBots = new Map<string, { botId: string; name: string }>();
        // Root bot first
        seenBots.set(rootSess.botId, {
          botId: rootSess.botId,
          name: getBotCached(rootSess.botId)?.name ?? rootSess.botId,
        });
        let delegationCount = 0;
        let rolloverCount = 0;
        let stepCount = 0;
        let grossInput = 0;
        let cachedInput = 0;
        let uncachedInput = 0;
        let output = 0;
        let startedAt = group[0]!.createdAt;
        let updatedAt = group[0]!.updatedAt;
        let hasActiveRunning = false;
        let hasAwaitingApproval = false;
        let hasFailedJob = false;
        let hasCancelledJob = false;
        let hasInterrupted = false;

        for (const s of group) {
          if (!seenBots.has(s.botId)) {
            seenBots.set(s.botId, {
              botId: s.botId,
              name: getBotCached(s.botId)?.name ?? s.botId,
            });
          }
          if (s.edgeKind === "delegation") delegationCount += 1;
          if (s.edgeKind === "rollover") rolloverCount += 1;
          stepCount += s.stepCount;
          if (s.createdAt < startedAt) startedAt = s.createdAt;
          if (s.updatedAt > updatedAt) updatedAt = s.updatedAt;
          if (s.status === "running" || s.status === "checkpointing") hasActiveRunning = true;
          if (s.status === "awaiting_approval") hasAwaitingApproval = true;
          if (s.status === "interrupted_unknown") hasInterrupted = true;

          const states = jobStatesBySession.get(s.id) ?? [];
          for (const st of states) {
            if (st === "failed" || st === "stalled") hasFailedJob = true;
            else if (st === "cancelled") hasCancelledJob = true;
            else if (st === "interrupted_unknown") hasInterrupted = true;
          }

          const live = this.ctx.liveStepUsageBySession.get(s.id);
          const unflushedIn = live ? Math.max(0, live.inputTokens - (live.flushedInputTokens ?? 0)) : 0;
          const unflushedCached = live ? Math.max(0, live.cachedTokens - (live.flushedCachedTokens ?? 0)) : 0;
          const unflushedOut = live ? Math.max(0, live.outputTokens - (live.flushedOutputTokens ?? 0)) : 0;
          const q = computeTokenQuadrant({
            inputTokens: s.totalInputTokens + unflushedIn,
            cachedTokens: s.totalCachedTokens + unflushedCached,
            outputTokens: s.totalOutputTokens + unflushedOut,
          });
          grossInput += q.grossInput;
          cachedInput += q.cachedInput;
          uncachedInput += q.uncachedInput;
          output += q.output;
        }

        const isAbnormal = hasFailedJob || hasCancelledJob || hasInterrupted;
        const status = hasAwaitingApproval
          ? "awaiting_approval"
          : hasActiveRunning
            ? "running"
            : hasFailedJob
              ? "failed"
              : hasInterrupted
                ? "interrupted_unknown"
                : hasCancelledJob
                  ? "cancelled"
                  : latestSess.status;

        recentRuns.push({
          rootSessionId: rootId,
          latestSessionId: latestSess.id,
          title: rootSess.title ?? latestSess.title ?? null,
          status,
          bots: [...seenBots.values()],
          sessionCount: group.length,
          delegationCount,
          rolloverCount,
          stepCount,
          uncachedInput,
          cachedInput,
          output,
          cacheHitRatio: grossInput > 0 ? Math.min(1, cachedInput / grossInput) : 0,
          hasDelegation: delegationCount > 0 || seenBots.size > 1,
          hasRollover: rolloverCount > 0,
          isAbnormal,
          startedAt,
          updatedAt,
        });
      }
      recentRuns.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    const nodes = this.deps.listNodes().map((n) => ({
      id: n.id,
      name: n.name,
      platform: n.platform,
      arch: n.arch,
      status: n.status,
      lastHeartbeat: n.lastHeartbeat,
      capabilities: n.capabilities,
      cpuLoadPct: n.cpuLoadPct ?? null,
      memoryUsedMb: n.memoryUsedMb ?? null,
      memoryTotalMb: n.memoryTotalMb ?? null,
      readOnlyRoots: n.readOnlyRoots ?? [],
      agentVersion: n.agentVersion ?? null,
    }));

    const totalQuadrant = computeTokenQuadrant({
      inputTokens: totalInput,
      cachedTokens: totalCached,
      outputTokens: totalOutput,
    });

    const totalCost = finalizeCostCoverage(totalCostAcc);
    const hasFilters = range !== undefined || rangeHours !== undefined || botId !== undefined;
    return {
      generatedAt: now,
      ...(hasFilters
        ? {
            filters: {
              ...(range !== undefined ? { range } : {}),
              ...(rangeHours !== undefined ? { rangeHours } : {}),
              ...(botId !== undefined ? { botId } : {}),
            },
          }
        : {}),
      tokens: {
        totalInput: totalQuadrant.grossInput,
        totalCached: totalQuadrant.cachedInput,
        totalOutput: totalQuadrant.output,
        cacheHitRatio: totalQuadrant.grossInput > 0 ? Math.min(1, totalQuadrant.cachedInput / totalQuadrant.grossInput) : 0,
        uncachedInput: totalQuadrant.uncachedInput,
        weightedCostUnits: totalQuadrant.weightedCostUnits,
        estimatedCostUsd: totalCost.estimatedCostUsd,
        knownCostUsd: totalCost.knownCostUsd,
        costCoverageRatio: totalCost.costCoverageRatio,
        unpricedTokens: totalCost.unpricedTokens,
        unpricedModels: totalCost.unpricedModels,
      },
      sessions: {
        total: totalSessions,
        byStatus: sessionsByStatus,
      },
      jobs: {
        total: totalJobs,
        byState: jobsByState,
      },
      drafts: draftCounts,
      toolStats,
      nodes,
      dailyUsage,
      byBot,
      recentRuns,
      toolLatencyByCategory,
    };
  }

  public getObservatoryStats(opts?: ObservatoryQueryOptions): ObservatoryOverview {
    return this.getObservatoryOverview(opts);
  }
}
