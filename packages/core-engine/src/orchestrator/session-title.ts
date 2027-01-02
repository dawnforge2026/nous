import type { SessionPlanSnapshot, WorkstreamRecord } from "@nous/protocol";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import { deriveAutoSessionTitle, sanitizeSessionTitle } from "./helpers.js";
import { GuardrailError, type SessionRecord } from "./types.js";

export type SessionTitleAutoTrigger = "plan_update" | "delegation_batch" | "rollover";

const GENERIC_HEADINGS_RE =
  /^(?:plan|todo|tasks?|checklist|steps?|summary|overview|continuity\s*brief|handoff|context|progress|notes?|计划|任务清单|执行计划|步骤|待办|摘要|概览|上下文|背景|进度|当前目标)$/i;

const GENERIC_STEP_RE =
  /^(?:(?:read|inspect|check|view|explore|review|open|list)\s+(?:code|files?|repo|codebase|project|status|context|logs?)|(?:阅读|查看|检查|浏览|了解|分析)(?:代码|文件|仓库|项目|状态|环境|日志).*)$/i;

const CASUAL_TITLE_RE =
  /^(?:hi|hello|hey|ping|test|ok|okay|yes|no|continue|go|start|你好|您好|在吗|测试|继续|好的|看看这个|帮我看下|帮我看看|看下这个|新会话|new\s+session|untitled)$/i;

function stripLeadingStepPrefix(raw: string): string {
  return raw
    .replace(/^\s*(?:step|phase|stage|task|part)\s*\d+\s*[:：.)\-—]?\s*/i, "")
    .replace(/^\s*第\s*[一二三四五六七八九十\d]+\s*[步阶段项]\s*[:：、.)\-—]?\s*/u, "")
    .replace(/^\s*[\[(]?\d+\s*[/／]\s*\d+[\])]?\s*[:：.\-—]?\s*/, "")
    .replace(/^\s*\d+[.)、]\s*/, "")
    .trim();
}

function normalizeCandidateTitle(raw: string, maxChars = 48): string | null {
  const cleaned = sanitizeSessionTitle(stripLeadingStepPrefix(raw), maxChars);
  if (!cleaned) return null;
  if (cleaned.length < 4) return null;
  if (GENERIC_HEADINGS_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Returns true if the current session title looks like an auto-captured casual turn-1 message
 * (URL, filesystem path, raw session ID, greeting, or empty).
 */
export function isWeakOrCasualSessionTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  if (trimmed.length < 4) return true;
  if (/^https?:\/\/\S+/i.test(trimmed)) return true;
  if (/^(?:\/|~\/|[a-zA-Z]:\\)\S+$/.test(trimmed)) return true;
  if (/^sess_[a-f0-9_-]+$/i.test(trimmed)) return true;
  if (CASUAL_TITLE_RE.test(trimmed)) return true;
  return false;
}

/**
 * Derives a concise deterministic title from an active micro-plan snapshot
 * (markdown heading or substantive plan entries), requiring zero LLM calls.
 */
export function deriveTitleFromPlanSnapshot(
  plan: SessionPlanSnapshot | null | undefined,
  maxChars = 48,
): string | null {
  if (!plan) return null;

  // 1. Prefer an explicit non-generic heading in plan.markdown when present
  if (typeof plan.markdown === "string" && plan.markdown.trim().length > 0) {
    const lines = plan.markdown.replace(/\r\n/g, "\n").split("\n");
    for (const line of lines.slice(0, 12)) {
      const m = /^\s*#{1,3}\s+(.+)$/.exec(line);
      if (!m?.[1]) continue;
      const candidate = normalizeCandidateTitle(m[1], maxChars);
      if (candidate) return candidate;
    }
  }

  const entries = Array.isArray(plan.entries) ? plan.entries : [];
  if (entries.length === 0) return null;

  // 2. Pick the most representative substantive entry:
  //    prefer non-generic high-priority or active/pending substantive goals over boilerplate "read files".
  const ranked = [
    ...entries.filter((e) => e.priority === "high" && e.status !== "completed"),
    ...entries.filter((e) => e.status === "in_progress"),
    ...entries.filter((e) => e.status !== "completed"),
    ...entries,
  ];
  const seen = new Set<string>();
  const substantive: string[] = [];
  let fallback: string | null = null;

  for (const entry of ranked) {
    const raw = entry.content?.trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const cleaned = normalizeCandidateTitle(raw, maxChars);
    if (!cleaned) continue;
    if (!fallback) fallback = cleaned;
    if (!GENERIC_STEP_RE.test(cleaned)) {
      substantive.push(cleaned);
      break;
    }
  }

  return substantive[0] ?? fallback;
}

/**
 * Derives a concise deterministic title from a structured Continuity Brief (Rollover summary).
 */
export function deriveTitleFromContinuityBrief(
  brief: string | null | undefined,
  maxChars = 48,
): string | null {
  if (!brief || !brief.trim()) return null;
  const lines = brief.replace(/\r\n/g, "\n").split("\n");

  const goalHeaderRe =
    /^\s*#{1,3}\s*(?:goal|objective|current\s+goal|task|mission|目标|当前目标|核心目标|任务目标)\b/i;

  // 1. Look for an explicit Goal / Objective section first
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!goalHeaderRe.test(line)) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
      const next = lines[j]!.trim();
      if (!next) continue;
      if (/^#{1,3}\s+/.test(next)) break;
      const candidate = normalizeCandidateTitle(next, maxChars);
      if (candidate && !isWeakOrCasualSessionTitle(candidate)) {
        return candidate;
      }
    }
  }

  // 2. Fall back to the first non-generic Markdown heading
  for (const line of lines.slice(0, 20)) {
    const m = /^\s*#{1,3}\s+(.+)$/.exec(line);
    if (!m?.[1]) continue;
    const candidate = normalizeCandidateTitle(m[1], maxChars);
    if (candidate && !isWeakOrCasualSessionTitle(candidate)) {
      return candidate;
    }
  }

  // 3. Fall back to the first substantive bullet/paragraph line
  for (const line of lines.slice(0, 20)) {
    const trimmed = line.trim();
    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) continue;
    const candidate = normalizeCandidateTitle(trimmed, maxChars);
    if (candidate && !isWeakOrCasualSessionTitle(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Derives a concise deterministic title from batch delegation prompts.
 */
export function deriveTitleFromDelegationPrompts(
  prompts: readonly string[],
  maxChars = 48,
): string | null {
  for (const prompt of prompts) {
    if (!prompt || !prompt.trim()) continue;
    const lines = prompt.replace(/\r\n/g, "\n").split("\n");
    for (const line of lines.slice(0, 6)) {
      const heading = /^\s*#{1,3}\s+(.+)$/.exec(line);
      if (heading?.[1]) {
        const candidate = normalizeCandidateTitle(heading[1], maxChars);
        if (candidate && !isWeakOrCasualSessionTitle(candidate)) {
          return candidate;
        }
      }
    }
    const candidate = normalizeCandidateTitle(prompt, maxChars);
    if (candidate && !isWeakOrCasualSessionTitle(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function deriveGoalSessionTitle(params: {
  plan?: SessionPlanSnapshot | null;
  continuityBrief?: string | null;
  delegationPrompts?: readonly string[];
  workstreamTitle?: string | null;
  stageTag?: string | null;
  fallbackUserText?: string | null;
  maxChars?: number;
}): string | null {
  const maxChars = params.maxChars ?? 48;

  const fromPlan = deriveTitleFromPlanSnapshot(params.plan, maxChars);
  if (fromPlan) return fromPlan;

  const fromBrief = deriveTitleFromContinuityBrief(params.continuityBrief, maxChars);
  if (fromBrief) return fromBrief;

  if (params.delegationPrompts && params.delegationPrompts.length > 0) {
    const fromBatch = deriveTitleFromDelegationPrompts(params.delegationPrompts, maxChars);
    if (fromBatch) return fromBatch;
  }

  if (params.workstreamTitle?.trim()) {
    const combined = params.stageTag?.trim()
      ? `${params.workstreamTitle.trim()} · ${params.stageTag.trim()}`
      : params.workstreamTitle.trim();
    const cleaned = normalizeCandidateTitle(combined, maxChars);
    if (cleaned) return cleaned;
  }

  if (params.fallbackUserText?.trim()) {
    const cleaned = normalizeCandidateTitle(params.fallbackUserText, maxChars);
    if (cleaned) return cleaned;
  }

  return null;
}

export interface SessionTitleServiceDeps {
  getSession(sessionId: string): SessionRecord | null;
  getWorkstream(id: string): WorkstreamRecord | null;
}

export class SessionTitleService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionTitleServiceDeps,
  ) {}

  private collectRolloverChainIds(session: SessionRecord): string[] {
    const ids = new Set<string>([session.id]);
    const logicalLaneId = session.logicalLaneId || session.id;
    if (session.edgeKind !== "fork") {
      const laneRows = this.ctx.coreDb.db
        .prepare(
          `SELECT id, edge_kind FROM sessions
           WHERE logical_lane_id = ? OR id = ?`,
        )
        .all(logicalLaneId, logicalLaneId) as Array<{ id: string; edge_kind: string }>;
      for (const r of laneRows) {
        if (r.edge_kind !== "fork") ids.add(r.id);
      }
    }
    return [...ids];
  }

  /**
   * Returns true if this session's title (or its rollover chain) was explicitly user-renamed
   * and MUST NOT be overwritten by auto-evolution.
   */
  public isSessionTitleManuallyLocked(session: SessionRecord): boolean {
    const chainIds = this.collectRolloverChainIds(session);
    const placeholders = chainIds.map(() => "?").join(", ");

    // 1. Check durable explicit title update events (zero schema migration!)
    const latestTitleEvt = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE session_id IN (${placeholders})
           AND kind = 'session_title_updated'
           AND superseded = 0
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(...chainIds) as { payload_json: string } | undefined;

    if (latestTitleEvt) {
      try {
        const payload = JSON.parse(latestTitleEvt.payload_json) as {
          locked?: unknown;
          source?: unknown;
        };
        if (payload.locked === true || payload.source === "manual") {
          return true;
        }
        if (payload.locked === false) {
          return false;
        }
      } catch {
        // Fall through to heuristic
      }
    }

    // 2. Fallback heuristic for sessions without any session_title_updated event
    if (!session.title || isWeakOrCasualSessionTitle(session.title)) {
      return false;
    }

    // Check if the current title matches the auto-derived title from the earliest user_msg
    const firstUserRow = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE session_id IN (${placeholders})
           AND kind = 'user_msg'
           AND superseded = 0
         ORDER BY seq ASC
         LIMIT 1`,
      )
      .get(...chainIds) as { payload_json: string } | undefined;

    if (firstUserRow) {
      try {
        const p = JSON.parse(firstUserRow.payload_json) as { text?: unknown };
        if (typeof p.text === "string") {
          const autoInitial = deriveAutoSessionTitle(p.text);
          if (autoInitial && autoInitial === session.title.trim()) {
            return false;
          }
        }
      } catch {
        // ignore malformed json
      }
    }

    // Conservatively respect explicitly set non-casual custom titles
    return true;
  }

  public hasAutoEvolvedForTrigger(
    session: SessionRecord,
    trigger: SessionTitleAutoTrigger,
  ): boolean {
    const chainIds = this.collectRolloverChainIds(session);
    const placeholders = chainIds.map(() => "?").join(", ");
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE session_id IN (${placeholders})
           AND kind = 'session_title_updated'
           AND superseded = 0
         ORDER BY seq DESC
         LIMIT 20`,
      )
      .all(...chainIds) as Array<{ payload_json: string }>;

    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as {
          source?: unknown;
          trigger?: unknown;
        };
        if (payload.source === "auto_evolve" && payload.trigger === trigger) {
          return true;
        }
      } catch {
        // ignore malformed json
      }
    }
    return false;
  }

  public recordTitleUpdateEventInTx(
    session: SessionRecord,
    nextTitle: string | null,
    opts: {
      source: "manual" | "auto_evolve" | "goal_refresh" | "initial";
      locked: boolean;
      trigger?: SessionTitleAutoTrigger;
      now: number;
    },
  ): DurableEventBroadcast {
    return this.ctx.appendEventInTx(
      session.id,
      session.turnCount,
      session.generation,
      "session_title_updated",
      {
        title: nextTitle,
        previousTitle: session.title,
        source: opts.source,
        locked: opts.locked,
        ...(opts.trigger ? { trigger: opts.trigger } : {}),
      },
      opts.now,
    );
  }

  public maybeAutoEvolveTitleInTx(params: {
    session: SessionRecord;
    trigger: SessionTitleAutoTrigger;
    plan?: SessionPlanSnapshot | null;
    continuityBrief?: string | null;
    delegationPrompts?: readonly string[];
    now: number;
  }): { updated: boolean; title: string | null; event?: DurableEventBroadcast } {
    const { session, trigger, now } = params;

    if (this.isSessionTitleManuallyLocked(session)) {
      return { updated: false, title: session.title };
    }

    if (trigger === "plan_update") {
      if (!params.plan || params.plan.entries.length < 2) {
        return { updated: false, title: session.title };
      }
      if (this.hasAutoEvolvedForTrigger(session, "plan_update")) {
        return { updated: false, title: session.title };
      }
    } else if (trigger === "delegation_batch") {
      if (
        this.hasAutoEvolvedForTrigger(session, "delegation_batch") ||
        this.hasAutoEvolvedForTrigger(session, "plan_update")
      ) {
        return { updated: false, title: session.title };
      }
    }

    const ws = session.workstreamId ? this.deps.getWorkstream(session.workstreamId) : null;
    const candidate = deriveGoalSessionTitle({
      plan: params.plan ?? session.latestPlan,
      continuityBrief: params.continuityBrief ?? session.continuityBrief,
      delegationPrompts: params.delegationPrompts,
      workstreamTitle: trigger === "rollover" ? ws?.title : undefined,
      stageTag: trigger === "rollover" ? session.stageTag : undefined,
    });

    if (!candidate || candidate === session.title?.trim()) {
      return { updated: false, title: session.title };
    }

    this.ctx.coreDb.db
      .prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
      .run(candidate, now, session.id);

    const event = this.recordTitleUpdateEventInTx(session, candidate, {
      source: "auto_evolve",
      locked: false,
      trigger,
      now,
    });

    return { updated: true, title: candidate, event };
  }

  public maybeAutoEvolveTitleForDelegationBatch(
    parentSessionId: string,
    prompts: readonly string[],
  ): { updated: boolean; title: string | null } {
    const parent = this.deps.getSession(parentSessionId);
    if (!parent || parent.status === "closed") {
      return { updated: false, title: parent?.title ?? null };
    }
    const now = Date.now();
    let published: DurableEventBroadcast | undefined;
    const result = this.ctx.coreDb.transaction(() => {
      const locked = this.deps.getSession(parentSessionId);
      if (!locked || locked.status === "closed") {
        return { updated: false, title: locked?.title ?? null };
      }
      const res = this.maybeAutoEvolveTitleInTx({
        session: locked,
        trigger: "delegation_batch",
        delegationPrompts: prompts,
        now,
      });
      published = res.event;
      return { updated: res.updated, title: res.title };
    });
    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }
    return result;
  }

  /**
   * Explicitly derives and applies a concise session title from the session's current active goal
   * (active plan -> continuity brief -> linked workstream -> recent user message).
   */
  public refreshTitleFromCurrentGoal(sessionId: string): {
    updated: boolean;
    session: SessionRecord;
    title: string | null;
  } {
    const existing = this.deps.getSession(sessionId);
    if (!existing) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    const ws = existing.workstreamId ? this.deps.getWorkstream(existing.workstreamId) : null;
    const latestUserRow = this.ctx.coreDb.db
      .prepare(
        `SELECT payload_json
         FROM session_events
         WHERE session_id = ? AND kind = 'user_msg' AND superseded = 0
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(sessionId) as { payload_json: string } | undefined;
    let fallbackUserText: string | null = null;
    if (latestUserRow) {
      try {
        const p = JSON.parse(latestUserRow.payload_json) as { text?: unknown };
        if (typeof p.text === "string") fallbackUserText = p.text;
      } catch {
        fallbackUserText = null;
      }
    }

    const candidate = deriveGoalSessionTitle({
      plan: existing.latestPlan,
      continuityBrief: existing.continuityBrief,
      workstreamTitle: ws?.title ?? null,
      stageTag: existing.stageTag,
      fallbackUserText,
    });

    if (!candidate || candidate === existing.title?.trim()) {
      return { updated: false, session: existing, title: existing.title };
    }

    const now = Date.now();
    let published: DurableEventBroadcast | null = null;
    this.ctx.coreDb.transaction(() => {
      this.ctx.coreDb.db
        .prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
        .run(candidate, now, sessionId);
      published = this.recordTitleUpdateEventInTx(existing, candidate, {
        source: "goal_refresh",
        locked: false,
        now,
      });
    });

    if (published) {
      this.ctx.eventBus.emitDurable(published);
    }
    const updatedSession = this.deps.getSession(sessionId)!;
    return { updated: true, session: updatedSession, title: candidate };
  }
}
