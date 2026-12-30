import { randomUUID } from "node:crypto";
import {
  ACP_EXTENSION_MAX_PAYLOAD_BYTES,
  DEFAULT_FAILOVER_POLICY,
  DEFAULT_RETRYABLE_FAILOVER_CLASSES,
  EffortLevelSchema,
  FailoverErrorClassSchema,
  FailoverPolicySchema,
  FallbackProviderTargetSchema,
  NON_FAILOVER_ERROR_CLASSES,
  type AcpExtensionEventPayload,
  type CircuitBreakerState,
  type EffortLevel,
  type FailoverErrorClass,
  type FailoverPolicy,
  type FallbackProviderTarget,
  type ProviderFailoverEventPayload,
  type ProviderHealthEntry,
} from "@nous/protocol";
import {
  buildCoreHandoffPrompt,
  type HandoffTurnSummary,
} from "../continuity.js";
import type { DurableEventBroadcast } from "../event-bus.js";
import type { OrchestratorContext } from "./context.js";
import {
  clampNodeModelEffort,
  resolveNodeModelContextWindowTokens,
} from "./helpers.js";
import { GuardrailError, type BotRecord, type NodeRecord, type SessionRecord } from "./types.js";

export interface CircuitTargetKey {
  nodeId: string;
  provider: string;
  model: string;
}

interface CircuitBreakerRecord {
  nodeId: string;
  provider: string;
  model: string;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  lastErrorClass: FailoverErrorClass | null;
  lastErrorMessage: string | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  openedAt: number | null;
  nextRetryAt: number | null;
}

export interface CircuitResetFilter {
  nodeId?: string;
  provider?: string;
  model?: string;
}

export interface BotFailoverConfig {
  fallbackProviders: FallbackProviderTarget[];
  failoverPolicy?: FailoverPolicy;
}

export interface EvaluateFailoverInput {
  nodeId: string;
  currentProvider: string;
  currentModel: string;
  errorClass: FailoverErrorClass;
  retryableForFailover: boolean;
  reason: string;
  mutatingToolCalls: number;
  failoverAttemptInTurn: number;
  triedTargets?: ReadonlyArray<{ provider: string; model: string }>;
  fallbackProviders: readonly FallbackProviderTarget[];
  policy: FailoverPolicy;
  circuitBreaker: ProviderCircuitBreaker;
  availableProvidersOnNode?: readonly string[];
  retryAfterMs?: number;
  recordCurrentFailure?: boolean;
  now?: number;
}

export type FailoverDecision =
  | {
      action: "no_failover";
      reason:
        | "policy_disabled"
        | "non_retryable_error"
        | "error_class_not_allowed"
        | "max_attempts_reached"
        | "no_healthy_fallback";
      errorClass: FailoverErrorClass;
      mutatingToolCalls: number;
    }
  | {
      action: "same_turn_retry" | "next_turn_handoff";
      target: FallbackProviderTarget;
      payload: ProviderFailoverEventPayload;
    };

export interface ApplyFailoverTransitionParams {
  sessionId: string;
  failedRunId: string;
  decision: Extract<FailoverDecision, { action: "same_turn_retry" | "next_turn_handoff" }>;
  now?: number;
}

export interface ApplyFailoverTransitionResult {
  mode: "same_turn_retry" | "next_turn_handoff";
  session: SessionRecord;
  generation: number;
  event: DurableEventBroadcast;
  retryRunId?: string;
  retryJobId?: string;
}

export interface RecordAcpExtensionParams {
  sessionId: string;
  runId: string;
  generation: number;
  payload: AcpExtensionEventPayload;
  now?: number;
}

export interface RecordAcpExtensionResult {
  accepted: boolean;
  persisted: boolean;
  ephemeral: boolean;
  deduplicated?: boolean;
  reason?: string;
  event?: DurableEventBroadcast;
}

export interface FailoverServiceDeps {
  getBot(botId: string): BotRecord | null;
  getNode(nodeId: string): NodeRecord | null;
  getSession(sessionId: string): SessionRecord | null;
}

const DEFAULT_RETRYABLE_SET: ReadonlySet<FailoverErrorClass> = new Set(
  DEFAULT_RETRYABLE_FAILOVER_CLASSES,
);

function normalizeFailoverProviderAlias(provider: string): string {
  const trimmed = provider.trim();
  return trimmed === "claude-code-acp" ? "claude-acp" : trimmed;
}

function circuitKeyString(target: CircuitTargetKey): string {
  return `${target.nodeId.trim()}\0${normalizeFailoverProviderAlias(target.provider)}\0${target.model.trim()}`;
}

function targetPairKey(provider: string, model: string): string {
  return `${normalizeFailoverProviderAlias(provider)}\0${model.trim()}`;
}

function normalizeFallbackProviders(raw: unknown): FallbackProviderTarget[] {
  if (!Array.isArray(raw)) return [];
  const indexed: Array<{ target: FallbackProviderTarget; idx: number }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const parsed = FallbackProviderTargetSchema.safeParse(raw[i]);
    if (!parsed.success) continue;
    const key = targetPairKey(parsed.data.provider, parsed.data.model);
    if (seen.has(key)) continue;
    seen.add(key);
    indexed.push({ target: parsed.data, idx: i });
  }
  indexed.sort((a, b) => {
    const pa = a.target.priority ?? Number.MAX_SAFE_INTEGER;
    const pb = b.target.priority ?? Number.MAX_SAFE_INTEGER;
    return pa - pb || a.idx - b.idx;
  });
  return indexed.map((item) => item.target);
}

/**
 * Parses `fallbackProviders` and `failoverPolicy` from existing `bots.config_json`
 * without requiring any SQLite schema migration.
 */
export function parseBotFailoverConfig(
  configJson: string | Record<string, unknown> | null | undefined,
): BotFailoverConfig {
  let obj: Record<string, unknown> = {};
  if (typeof configJson === "string" && configJson.trim().length > 0) {
    try {
      const parsed = JSON.parse(configJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  } else if (configJson && typeof configJson === "object" && !Array.isArray(configJson)) {
    obj = configJson;
  }

  const fallbackProviders = normalizeFallbackProviders(obj.fallbackProviders);
  let failoverPolicy: FailoverPolicy | undefined;
  if (obj.failoverPolicy && typeof obj.failoverPolicy === "object" && !Array.isArray(obj.failoverPolicy)) {
    const parsedPolicy = FailoverPolicySchema.safeParse(obj.failoverPolicy);
    if (parsedPolicy.success) {
      failoverPolicy = parsedPolicy.data;
    }
  }
  return {
    fallbackProviders,
    ...(failoverPolicy ? { failoverPolicy } : {}),
  };
}

/**
 * Validates and merges `fallbackProviders` / `failoverPolicy` patches into a Bot's `config_json`
 * object while preserving all unrelated configuration fields verbatim.
 */
export function mergeBotFailoverConfig(
  configJson: string | Record<string, unknown> | null | undefined,
  patch: {
    fallbackProviders?: FallbackProviderTarget[] | null;
    failoverPolicy?: Partial<FailoverPolicy> | null;
  },
): Record<string, unknown> {
  let base: Record<string, unknown> = {};
  if (typeof configJson === "string" && configJson.trim().length > 0) {
    try {
      const parsed = JSON.parse(configJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  } else if (configJson && typeof configJson === "object" && !Array.isArray(configJson)) {
    base = { ...configJson };
  }

  if (patch.fallbackProviders === null) {
    delete base.fallbackProviders;
  } else if (patch.fallbackProviders !== undefined) {
    if (!Array.isArray(patch.fallbackProviders)) {
      throw new GuardrailError(
        "INVALID_FALLBACK_PROVIDERS",
        "fallbackProviders must be an array of { provider, model, effort?, priority? } or null",
      );
    }
    const validated: FallbackProviderTarget[] = [];
    const seen = new Set<string>();
    for (const entry of patch.fallbackProviders) {
      const parsed = FallbackProviderTargetSchema.safeParse(entry);
      if (!parsed.success) {
        throw new GuardrailError(
          "INVALID_FALLBACK_PROVIDERS",
          `Invalid fallbackProviders entry: ${parsed.error.message}`,
        );
      }
      const key = targetPairKey(parsed.data.provider, parsed.data.model);
      if (!seen.has(key)) {
        seen.add(key);
        validated.push(parsed.data);
      }
    }
    const ordered = normalizeFallbackProviders(validated);
    if (ordered.length > 0) {
      base.fallbackProviders = ordered;
    } else {
      delete base.fallbackProviders;
    }
  }

  if (patch.failoverPolicy === null) {
    delete base.failoverPolicy;
  } else if (patch.failoverPolicy !== undefined) {
    const existing = parseBotFailoverConfig(base).failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
    const mergedRaw = {
      ...existing,
      ...patch.failoverPolicy,
    };
    const parsed = FailoverPolicySchema.safeParse(mergedRaw);
    if (!parsed.success) {
      throw new GuardrailError(
        "INVALID_FAILOVER_POLICY",
        `Invalid failoverPolicy: ${parsed.error.message}`,
      );
    }
    base.failoverPolicy = parsed.data;
  }

  return base;
}

/**
 * In-memory per-`(nodeId, provider, model)` Circuit Breaker:
 * `closed` -> `open` (after `failureThreshold` consecutive retryable failures)
 * -> `half_open` (after `cooldownMs`) -> `closed` (on success) or `open` (on probe failure).
 */
export class ProviderCircuitBreaker {
  private readonly records = new Map<string, CircuitBreakerRecord>();

  constructor(
    private readonly defaults: { failureThreshold: number; cooldownMs: number } = {
      failureThreshold: DEFAULT_FAILOVER_POLICY.failureThreshold,
      cooldownMs: DEFAULT_FAILOVER_POLICY.cooldownMs,
    },
  ) {}

  private getOrCreate(
    target: CircuitTargetKey,
    opts?: { failureThreshold?: number; cooldownMs?: number },
  ): CircuitBreakerRecord {
    const key = circuitKeyString(target);
    let rec = this.records.get(key);
    if (!rec) {
      rec = {
        nodeId: target.nodeId.trim(),
        provider: target.provider.trim(),
        model: target.model.trim(),
        state: "closed",
        consecutiveFailures: 0,
        failureThreshold: Math.max(1, Math.trunc(opts?.failureThreshold ?? this.defaults.failureThreshold)),
        cooldownMs: Math.max(5_000, Math.trunc(opts?.cooldownMs ?? this.defaults.cooldownMs)),
        lastErrorClass: null,
        lastErrorMessage: null,
        lastFailureAt: null,
        lastSuccessAt: null,
        openedAt: null,
        nextRetryAt: null,
      };
      this.records.set(key, rec);
    } else {
      if (opts?.failureThreshold !== undefined) {
        rec.failureThreshold = Math.max(1, Math.trunc(opts.failureThreshold));
      }
      if (opts?.cooldownMs !== undefined) {
        rec.cooldownMs = Math.max(5_000, Math.trunc(opts.cooldownMs));
      }
    }
    return rec;
  }

  private refreshState(rec: CircuitBreakerRecord, now: number): void {
    if (rec.state === "open" && rec.nextRetryAt !== null && now >= rec.nextRetryAt) {
      rec.state = "half_open";
    }
  }

  private toSnapshot(rec: CircuitBreakerRecord, now: number): ProviderHealthEntry {
    this.refreshState(rec, now);
    return {
      nodeId: rec.nodeId,
      provider: rec.provider,
      model: rec.model,
      state: rec.state,
      consecutiveFailures: rec.consecutiveFailures,
      failureThreshold: rec.failureThreshold,
      cooldownMs: rec.cooldownMs,
      lastErrorClass: rec.lastErrorClass,
      lastErrorMessage: rec.lastErrorMessage,
      lastFailureAt: rec.lastFailureAt,
      lastSuccessAt: rec.lastSuccessAt,
      openedAt: rec.openedAt,
      nextRetryAt: rec.nextRetryAt,
    };
  }

  public canUse(
    target: CircuitTargetKey,
    now = Date.now(),
  ): { allowed: boolean; state: CircuitBreakerState; nextRetryAt?: number | null } {
    const rec = this.records.get(circuitKeyString(target));
    if (!rec) {
      return { allowed: true, state: "closed", nextRetryAt: null };
    }
    this.refreshState(rec, now);
    if (rec.state === "open") {
      return { allowed: false, state: "open", nextRetryAt: rec.nextRetryAt };
    }
    return { allowed: true, state: rec.state, nextRetryAt: rec.nextRetryAt };
  }

  public recordFailure(
    target: CircuitTargetKey,
    opts: {
      errorClass: FailoverErrorClass;
      message?: string;
      retryAfterMs?: number;
      failureThreshold?: number;
      cooldownMs?: number;
      now?: number;
    },
  ): ProviderHealthEntry {
    const now = opts.now ?? Date.now();
    const rec = this.getOrCreate(target, {
      failureThreshold: opts.failureThreshold,
      cooldownMs: opts.cooldownMs,
    });
    this.refreshState(rec, now);

    const wasHalfOpen = rec.state === "half_open";
    rec.consecutiveFailures += 1;
    rec.lastErrorClass = opts.errorClass;
    rec.lastErrorMessage = opts.message ? opts.message.slice(0, 512) : null;
    rec.lastFailureAt = now;

    if (wasHalfOpen || rec.consecutiveFailures >= rec.failureThreshold) {
      rec.state = "open";
      rec.openedAt = now;
      const effectiveCooldown = Math.max(
        rec.cooldownMs,
        typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
          ? Math.trunc(opts.retryAfterMs)
          : 0,
      );
      rec.nextRetryAt = now + effectiveCooldown;
    }

    return this.toSnapshot(rec, now);
  }

  public recordSuccess(target: CircuitTargetKey, now = Date.now()): ProviderHealthEntry {
    const rec = this.getOrCreate(target);
    rec.state = "closed";
    rec.consecutiveFailures = 0;
    rec.openedAt = null;
    rec.nextRetryAt = null;
    rec.lastSuccessAt = now;
    return this.toSnapshot(rec, now);
  }

  public listSnapshots(
    filter?: CircuitResetFilter & { now?: number },
  ): ProviderHealthEntry[] {
    const now = filter?.now ?? Date.now();
    const out: ProviderHealthEntry[] = [];
    const normFilterProv = filter?.provider
      ? normalizeFailoverProviderAlias(filter.provider)
      : undefined;
    for (const rec of this.records.values()) {
      if (filter?.nodeId && rec.nodeId !== filter.nodeId) continue;
      if (normFilterProv && normalizeFailoverProviderAlias(rec.provider) !== normFilterProv) continue;
      if (filter?.model && rec.model !== filter.model) continue;
      out.push(this.toSnapshot(rec, now));
    }
    return out.sort(
      (a, b) =>
        a.nodeId.localeCompare(b.nodeId) ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );
  }

  public reset(filter?: CircuitResetFilter): { resetCount: number; clearedKeys: string[] } {
    const clearedKeys: string[] = [];
    const normFilterProv = filter?.provider
      ? normalizeFailoverProviderAlias(filter.provider)
      : undefined;
    for (const [key, rec] of this.records.entries()) {
      if (filter?.nodeId && rec.nodeId !== filter.nodeId) continue;
      if (normFilterProv && normalizeFailoverProviderAlias(rec.provider) !== normFilterProv) continue;
      if (filter?.model && rec.model !== filter.model) continue;
      rec.state = "closed";
      rec.consecutiveFailures = 0;
      rec.openedAt = null;
      rec.nextRetryAt = null;
      rec.lastErrorClass = null;
      rec.lastErrorMessage = null;
      clearedKeys.push(`${rec.nodeId}:${rec.provider}:${rec.model}`);
      // Keep record in closed state so health snapshots remain inspectable unless full clear
      this.records.set(key, rec);
    }
    return { resetCount: clearedKeys.length, clearedKeys };
  }
}

/**
 * Selects the next healthy (closed or half_open) fallback target from ordered `fallbackProviders[]`,
 * skipping the current target, already-tried targets in this turn, unavailable node providers,
 * and open circuits.
 */
export function selectNextFallbackTarget(params: {
  nodeId: string;
  currentProvider: string;
  currentModel: string;
  fallbackProviders: readonly FallbackProviderTarget[];
  triedTargets?: ReadonlyArray<{ provider: string; model: string }>;
  circuitBreaker: ProviderCircuitBreaker;
  availableProvidersOnNode?: readonly string[];
  now?: number;
}): FallbackProviderTarget | null {
  const now = params.now ?? Date.now();
  const tried = new Set<string>([targetPairKey(params.currentProvider, params.currentModel)]);
  for (const t of params.triedTargets ?? []) {
    tried.add(targetPairKey(t.provider, t.model));
  }
  const availableSet =
    params.availableProvidersOnNode && params.availableProvidersOnNode.length > 0
      ? new Set(params.availableProvidersOnNode.map(normalizeFailoverProviderAlias))
      : null;

  const ordered = normalizeFallbackProviders(params.fallbackProviders);
  for (const candidate of ordered) {
    const key = targetPairKey(candidate.provider, candidate.model);
    if (tried.has(key)) continue;
    if (availableSet && !availableSet.has(normalizeFailoverProviderAlias(candidate.provider))) continue;
    const verdict = params.circuitBreaker.canUse(
      { nodeId: params.nodeId, provider: candidate.provider, model: candidate.model },
      now,
    );
    if (!verdict.allowed) continue;
    return candidate;
  }
  return null;
}

/**
 * Evaluates whether a failed turn should trigger `same_turn_retry`, `next_turn_handoff`,
 * or `no_failover`, strictly enforcing the **Zero-Mutation Gate** (`mutatingToolCalls === 0`
 * is mandatory for `same_turn_retry`).
 */
export function evaluateFailoverDecision(input: EvaluateFailoverInput): FailoverDecision {
  const now = input.now ?? Date.now();
  const mutatingToolCalls = Math.max(0, Math.trunc(input.mutatingToolCalls));
  const parsedClass = FailoverErrorClassSchema.safeParse(input.errorClass);
  const errorClass: FailoverErrorClass = parsedClass.success ? parsedClass.data : "unknown";

  // 1. Non-failover error classes NEVER trip circuit breaker and NEVER failover
  if (NON_FAILOVER_ERROR_CLASSES.has(errorClass) || !input.retryableForFailover) {
    return {
      action: "no_failover",
      reason: "non_retryable_error",
      errorClass,
      mutatingToolCalls,
    };
  }

  // 2. Record retryable provider failure against the circuit breaker for observability & protection
  if (input.recordCurrentFailure !== false) {
    input.circuitBreaker.recordFailure(
      {
        nodeId: input.nodeId,
        provider: input.currentProvider,
        model: input.currentModel,
      },
      {
        errorClass,
        message: input.reason,
        retryAfterMs: input.retryAfterMs,
        failureThreshold: input.policy.failureThreshold,
        cooldownMs: input.policy.cooldownMs,
        now,
      },
    );
  }

  // 3. Policy gating
  if (!input.policy.enabled) {
    return {
      action: "no_failover",
      reason: "policy_disabled",
      errorClass,
      mutatingToolCalls,
    };
  }

  if (!input.policy.retryableClasses.includes(errorClass)) {
    return {
      action: "no_failover",
      reason: "error_class_not_allowed",
      errorClass,
      mutatingToolCalls,
    };
  }

  const target = selectNextFallbackTarget({
    nodeId: input.nodeId,
    currentProvider: input.currentProvider,
    currentModel: input.currentModel,
    fallbackProviders: input.fallbackProviders,
    triedTargets: input.triedTargets,
    circuitBreaker: input.circuitBreaker,
    availableProvidersOnNode: input.availableProvidersOnNode,
    now,
  });

  if (!target) {
    return {
      action: "no_failover",
      reason: "no_healthy_fallback",
      errorClass,
      mutatingToolCalls,
    };
  }

  const safeReason = (input.reason || errorClass).slice(0, 1024);

  // 4. CRITICAL ZERO-MUTATION SAFETY GATE:
  //    If ANY mutating tool call ran during this turn, NEVER blindly replay the turn!
  //    Switch session provider/model for the next turn with `mode: "next_turn_handoff"`.
  if (mutatingToolCalls > 0) {
    return {
      action: "next_turn_handoff",
      target,
      payload: {
        fromProvider: input.currentProvider,
        fromModel: input.currentModel,
        toProvider: target.provider,
        toModel: target.model,
        ...(target.effort ? { toEffort: target.effort } : {}),
        errorClass,
        reason: safeReason,
        mode: "next_turn_handoff",
        mutatingToolCalls,
        attempt: Math.max(1, input.failoverAttemptInTurn + 1),
        maxAttempts: input.policy.maxFailoversPerTurn,
        timestamp: now,
      },
    };
  }

  // 5. mutatingToolCalls === 0: allow bounded same-turn retry up to maxFailoversPerTurn
  if (input.failoverAttemptInTurn >= input.policy.maxFailoversPerTurn) {
    return {
      action: "no_failover",
      reason: "max_attempts_reached",
      errorClass,
      mutatingToolCalls: 0,
    };
  }

  return {
    action: "same_turn_retry",
    target,
    payload: {
      fromProvider: input.currentProvider,
      fromModel: input.currentModel,
      toProvider: target.provider,
      toModel: target.model,
      ...(target.effort ? { toEffort: target.effort } : {}),
      errorClass,
      reason: safeReason,
      mode: "same_turn_retry",
      mutatingToolCalls: 0,
      attempt: input.failoverAttemptInTurn + 1,
      maxAttempts: input.policy.maxFailoversPerTurn,
      timestamp: now,
    },
  };
}

/**
 * Fallback deterministic classifier for legacy nodes that emit an `error` event without
 * pre-populated `errorClass` / `retryableForFailover`.
 */
export function classifyFallbackErrorText(
  message: string,
  code?: string,
): { errorClass: FailoverErrorClass; retryableForFailover: boolean } {
  const combined = `${code ?? ""} ${message}`.trim();
  const make = (errorClass: FailoverErrorClass) => ({
    errorClass,
    retryableForFailover:
      !NON_FAILOVER_ERROR_CLASSES.has(errorClass) && DEFAULT_RETRYABLE_SET.has(errorClass),
  });

  if (/\b(?:user[_\s-]?abort|aborted|cancel(?:led|ed)|ACP_TURN_ABORTED)\b/i.test(combined)) {
    return make("user_abort");
  }
  if (/\b(?:policy[_\s-]?blocked|guardrail|read[- ]only\s+l0|sandbox\s+denied)\b/i.test(combined)) {
    return make("policy_blocked");
  }
  if (/\b(?:quota[_\s-]?exhausted|insufficient[_\s-]?quota|quota\s+exceeded|out\s+of\s+credits?|billing\s+limit|RESOURCE_EXHAUSTED)\b/i.test(combined)) {
    return make("quota_exhausted");
  }
  if (/\b(?:429|rate[_\s-]?limit|too\s+many\s+requests|throttl)\b/i.test(combined)) {
    return make("rate_limit");
  }
  if (/\b(?:401|auth[_\s-]?expired|authentication[_\s-]?(?:error|required)|invalid[_\s-]?api[_\s-]?key|token[_\s-]?expired|unauthorized|unauthenticated|reauth)\b/i.test(combined)) {
    return make("auth_expired");
  }
  if (/\b(?:403|permission[_\s-]?denied|approval\s+(?:rejected|denied)|forbidden|EACCES|EPERM)\b/i.test(combined)) {
    return make("permission_denied");
  }
  if (/\b(?:400|404|422|invalid[_\s-]?request|bad\s+request|invalid\s+params)\b/i.test(combined)) {
    return make("invalid_request");
  }
  if (/\b(?:408|504|timeout|timed?\s*out|ETIMEDOUT|deadline[_\s-]?exceeded)\b/i.test(combined)) {
    return make("provider_timeout");
  }
  if (/\b(?:500|502|503|529|service[_\s-]?unavailable|bad\s+gateway|overloaded|ECONNREFUSED|ECONNRESET)\b/i.test(combined)) {
    return make("service_unavailable");
  }
  if (/\b(?:process[_\s-]?crash|failed\s+to\s+spawn|exited\s+unexpectedly|connection\s+closed|ENOENT|EPIPE)\b/i.test(combined)) {
    return make("process_crash");
  }
  return make("unknown");
}

const CORE_SECRET_KEY_RE =
  /^(?:(?:proxy[-_])?authorization|(?:set[-_])?cookie|x[-_]api[-_]key|x[-_]auth[-_]token|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|bearer(?:[-_]?token)?|client[-_]?secret|secret(?:[-_]?key)?|password|passwd|private[-_]?key|token|credential|credentials)$/i;

const CORE_INLINE_SECRET_RES: ReadonlyArray<{ re: RegExp; replace: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: "[REDACTED_PRIVATE_KEY]" },
  { re: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, replace: "$1 [REDACTED]" },
  { re: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}\b/gi, replace: "$1 [REDACTED]" },
  { re: /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie|X-API-Key|X-Auth-Token)\s*[:=]\s*[^\r\n,}"']+/gi, replace: "$1: [REDACTED]" },
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g, replace: "[REDACTED]" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replace: "[REDACTED]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: "[REDACTED]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: "[REDACTED]" },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: "[REDACTED]" },
  { re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|password|passwd|secret|token|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;}\]]+)/gi, replace: "$1=[REDACTED]" },
];

function redactCoreText(text: string, externalRedactor?: (s: string) => string): string {
  let out = externalRedactor ? externalRedactor(text) : text;
  for (const { re, replace } of CORE_INLINE_SECRET_RES) {
    out = out.replace(re, replace);
  }
  return out;
}

function redactCoreUnknown(
  val: unknown,
  externalRedactor?: (s: string) => string,
  depth = 0,
): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactCoreText(val, externalRedactor);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (depth >= 10) return "[TRUNCATED_DEPTH]";
  if (Array.isArray(val)) {
    return val.map((item) => redactCoreUnknown(item, externalRedactor, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = CORE_SECRET_KEY_RE.test(k.trim())
        ? "[REDACTED]"
        : redactCoreUnknown(v, externalRedactor, depth + 1);
    }
    return out;
  }
  return String(val);
}

function sliceUtf8Bytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const buf = Buffer.from(str, "utf8");
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Defense-in-depth sanitizer + 8 KiB hard payload cap enforced in CoreEngine before persisting
 * any `acp_extension` event into SQLite `session_events`.
 */
export function sanitizeAcpExtensionForPersistence(
  payload: AcpExtensionEventPayload,
  opts?: { redactSecrets?: (text: string) => string; maxBytes?: number },
): AcpExtensionEventPayload {
  const maxBytes = Math.max(512, Math.trunc(opts?.maxBytes ?? ACP_EXTENSION_MAX_PAYLOAD_BYTES));
  const redacted: AcpExtensionEventPayload = {
    ...payload,
    method: redactCoreText(payload.method, opts?.redactSecrets).slice(0, 256),
    ...(payload.provider !== undefined
      ? { provider: redactCoreText(payload.provider, opts?.redactSecrets).slice(0, 128) }
      : {}),
    ...(payload.status !== undefined
      ? { status: redactCoreText(payload.status, opts?.redactSecrets).slice(0, 64) }
      : {}),
    ...(payload.summary !== undefined
      ? { summary: redactCoreText(payload.summary, opts?.redactSecrets).slice(0, 512) }
      : {}),
    ...(payload.compactionId !== undefined
      ? { compactionId: redactCoreText(payload.compactionId, opts?.redactSecrets).slice(0, 128) }
      : {}),
    ...(typeof payload.quotaResetAt === "string"
      ? { quotaResetAt: redactCoreText(payload.quotaResetAt, opts?.redactSecrets).slice(0, 128) }
      : {}),
    ...(payload.data !== undefined ? { data: redactCoreUnknown(payload.data, opts?.redactSecrets) } : {}),
  };

  if (Buffer.byteLength(JSON.stringify(redacted), "utf8") <= maxBytes) {
    return redacted;
  }

  const rawDataJson = redacted.data !== undefined ? JSON.stringify(redacted.data) : "";
  const originalBytes = Buffer.byteLength(rawDataJson, "utf8");
  const baseShell: AcpExtensionEventPayload = {
    ...redacted,
    ...(redacted.summary ? { summary: sliceUtf8Bytes(redacted.summary, 200) } : {}),
    data: { preview: "", originalBytes },
    truncated: true,
  };
  let previewBudget = Math.max(0, maxBytes - Buffer.byteLength(JSON.stringify(baseShell), "utf8") - 64);
  while (previewBudget >= 16 && rawDataJson.length > 0) {
    const candidate: AcpExtensionEventPayload = {
      ...baseShell,
      data: {
        preview: sliceUtf8Bytes(rawDataJson, previewBudget),
        originalBytes,
      },
      truncated: true,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes) {
      return candidate;
    }
    previewBudget = Math.floor(previewBudget * 0.75);
  }

  const { data: _dropped, ...minimal } = baseShell;
  return { ...minimal, truncated: true };
}

function buildExtensionDedupSignature(payload: AcpExtensionEventPayload): string {
  return JSON.stringify({
    kind: payload.kind,
    method: payload.method,
    status: payload.status ?? null,
    compactionId: payload.compactionId ?? null,
    tokensBefore: payload.tokensBefore ?? null,
    tokensAfter: payload.tokensAfter ?? null,
    quotaRemaining: payload.quotaRemaining ?? null,
    quotaLimit: payload.quotaLimit ?? null,
    quotaResetAt: payload.quotaResetAt ?? null,
    quotaExhausted: payload.quotaExhausted ?? null,
    authState: payload.authState ?? null,
    summary: payload.summary ?? null,
  });
}

export class FailoverService {
  public readonly circuitBreaker = new ProviderCircuitBreaker();
  private readonly lastExtSignatureBySessionAndKey = new Map<string, string>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: FailoverServiceDeps,
  ) {}

  public getProviderHealth(
    filter?: CircuitResetFilter & { now?: number },
  ): ProviderHealthEntry[] {
    return this.circuitBreaker.listSnapshots(filter);
  }

  public resetProviderCircuit(
    filter?: CircuitResetFilter,
  ): { resetCount: number; clearedKeys: string[] } {
    return this.circuitBreaker.reset(filter);
  }

  public recordProviderSuccess(target: CircuitTargetKey, now = Date.now()): ProviderHealthEntry {
    return this.circuitBreaker.recordSuccess(target, now);
  }

  public recordProviderFailure(
    target: CircuitTargetKey,
    opts: {
      errorClass: FailoverErrorClass;
      message?: string;
      retryAfterMs?: number;
      failureThreshold?: number;
      cooldownMs?: number;
      now?: number;
    },
  ): ProviderHealthEntry {
    return this.circuitBreaker.recordFailure(target, opts);
  }

  public getRunMutatingToolCallCount(runId: string, reportedCount?: number): number {
    const tracked = this.ctx.mutatingToolCallsByRun.get(runId)?.size ?? 0;
    const reported =
      typeof reportedCount === "number" && Number.isFinite(reportedCount) && reportedCount >= 0
        ? Math.trunc(reportedCount)
        : 0;
    return Math.max(tracked, reported);
  }

  public evaluateTurnFailover(params: {
    sessionId: string;
    runId?: string;
    errorClass?: FailoverErrorClass;
    retryableForFailover?: boolean;
    errorCode?: string;
    errorMessage: string;
    mutatingToolCalls?: number;
    failoverAttemptInTurn: number;
    triedTargets?: ReadonlyArray<{ provider: string; model: string }>;
    retryAfterMs?: number;
    now?: number;
  }): FailoverDecision {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    }
    const bot = this.deps.getBot(sess.botId);
    const node = this.deps.getNode(sess.nodeId);

    let errorClass = params.errorClass;
    let retryableForFailover = params.retryableForFailover;
    if (!errorClass || retryableForFailover === undefined) {
      const fallback = classifyFallbackErrorText(params.errorMessage, params.errorCode);
      errorClass = errorClass ?? fallback.errorClass;
      retryableForFailover = retryableForFailover ?? fallback.retryableForFailover;
    }

    const effectiveMutating = params.runId
      ? this.getRunMutatingToolCallCount(params.runId, params.mutatingToolCalls)
      : Math.max(0, Math.trunc(params.mutatingToolCalls ?? 0));

    const policy: FailoverPolicy = bot?.failoverPolicy ?? DEFAULT_FAILOVER_POLICY;
    const fallbackProviders: FallbackProviderTarget[] = bot?.fallbackProviders ?? [];

    return evaluateFailoverDecision({
      nodeId: sess.nodeId,
      currentProvider: sess.provider,
      currentModel: sess.model,
      errorClass,
      retryableForFailover,
      reason: params.errorMessage,
      mutatingToolCalls: effectiveMutating,
      failoverAttemptInTurn: params.failoverAttemptInTurn,
      triedTargets: params.triedTargets,
      fallbackProviders,
      policy,
      circuitBreaker: this.circuitBreaker,
      availableProvidersOnNode: node?.capabilities.acpProviders,
      retryAfterMs: params.retryAfterMs,
      now: params.now,
    });
  }

  /**
   * Atomically applies a failover transition in SQLite:
   * - `same_turn_retry`: switches session provider/model, increments generation, retires old outbox/job,
   *   records durable `provider_failover` event, and enqueues a clean `node.run_turn` retry on the fallback.
   * - `next_turn_handoff`: switches session provider/model, increments generation, appends a concise
   *   handoff note to `continuity_brief`, records durable `provider_failover` event, and NEVER replays
   *   the failed turn (preserving side-effect safety when `mutatingToolCalls > 0`).
   */
  public applyFailoverTransition(params: ApplyFailoverTransitionParams): ApplyFailoverTransitionResult {
    const now = params.now ?? Date.now();
    const { decision } = params;
    const target = decision.target;
    let publishedEvent!: DurableEventBroadcast;
    let retryRunId: string | undefined;
    let retryJobId: string | undefined;
    let nextGen = 1;

    this.ctx.coreDb.transaction(() => {
      const sess = this.deps.getSession(params.sessionId);
      if (!sess) {
        throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
      }
      const bot = this.deps.getBot(sess.botId);
      const parsedTargetEffort = EffortLevelSchema.safeParse(target.effort);
      const parsedSessEffort = EffortLevelSchema.safeParse(sess.effort);
      const rawNextEffort: EffortLevel = parsedTargetEffort.success
        ? parsedTargetEffort.data
        : parsedSessEffort.success
          ? parsedSessEffort.data
          : "medium";
      const nextEffort: EffortLevel = clampNodeModelEffort(
        this.ctx.coreDb,
        sess.nodeId,
        target.provider,
        target.model,
        rawNextEffort,
      );
      const effectiveEventPayload: ProviderFailoverEventPayload =
        nextEffort !== rawNextEffort || decision.payload.toEffort !== undefined
          ? { ...decision.payload, toEffort: nextEffort }
          : decision.payload;
      const providerChanged = target.provider !== sess.provider;
      const modelChanged = target.model !== sess.model;
      const resolvedContextWindow =
        providerChanged || modelChanged
          ? resolveNodeModelContextWindowTokens(
              this.ctx.coreDb,
              sess.nodeId,
              target.provider,
              target.model,
            )
          : sess.contextWindowTokens;
      nextGen = sess.generation + 1;

      if (decision.action === "same_turn_retry") {
        // Hard defensive re-check of Zero-Mutation Gate inside transaction
        if (decision.payload.mutatingToolCalls > 0) {
          throw new GuardrailError(
            "ZERO_MUTATION_GATE_VIOLATION",
            "Refusing same_turn_retry when mutatingToolCalls > 0",
          );
        }

        // Read original turn dispatch payload from outbox_effects for exact prompt/cwd/artifacts replay
        const prevOutbox = this.ctx.coreDb.db
          .prepare(
            `SELECT payload_json FROM outbox_effects
             WHERE run_id = ? AND effect_type = 'node.run_turn'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(params.failedRunId) as { payload_json: string } | undefined;
        let prevPayload: Record<string, unknown> = {};
        if (prevOutbox?.payload_json) {
          try {
            const parsed = JSON.parse(prevOutbox.payload_json) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              prevPayload = parsed as Record<string, unknown>;
            }
          } catch {
            prevPayload = {};
          }
        }

        // Resolve original clean user prompt so multi-hop failovers never double-wrap handoff headers
        let originalUserPrompt =
          typeof prevPayload.failoverOriginalUserPrompt === "string"
            ? prevPayload.failoverOriginalUserPrompt
            : typeof prevPayload.userPrompt === "string"
              ? prevPayload.userPrompt
              : "";
        if (!originalUserPrompt) {
          const lastUserRow = this.ctx.coreDb.db
            .prepare(
              `SELECT payload_json FROM session_events
               WHERE session_id = ? AND turn_index = ? AND kind IN ('user_msg', 'child_report') AND superseded = 0
               ORDER BY seq DESC LIMIT 1`,
            )
            .get(sess.id, sess.turnCount) as { payload_json: string } | undefined;
          if (lastUserRow?.payload_json) {
            try {
              const parsed = JSON.parse(lastUserRow.payload_json) as { text?: string };
              if (typeof parsed.text === "string") originalUserPrompt = parsed.text;
            } catch {
              // ignore
            }
          }
        }

        let dispatchedUserPrompt = originalUserPrompt;
        const needsCrossProviderHandoff =
          (providerChanged || Boolean(sess.nativeSessionRef)) &&
          (sess.turnCount > 1 || Boolean(sess.continuityBrief?.trim()));
        if (needsCrossProviderHandoff) {
          const recentRows = this.ctx.coreDb.db
            .prepare(
              `SELECT turn_index, kind, payload_json
               FROM session_events
               WHERE session_id = ?
                 AND turn_index < ?
                 AND superseded = 0
                 AND kind IN ('user_msg', 'child_report', 'assistant_final')
               ORDER BY seq DESC
               LIMIT 16`,
            )
            .all(sess.id, sess.turnCount) as Array<{
            turn_index: number;
            kind: string;
            payload_json: string;
          }>;
          recentRows.reverse();
          const recentTurns: HandoffTurnSummary[] = [];
          for (const row of recentRows) {
            try {
              const p = JSON.parse(row.payload_json) as Record<string, unknown>;
              if ((row.kind === "user_msg" || row.kind === "child_report") && typeof p.text === "string") {
                recentTurns.push({ turnIndex: Number(row.turn_index), role: "user", text: p.text });
              } else if (row.kind === "assistant_final" && typeof p.finalText === "string") {
                recentTurns.push({ turnIndex: Number(row.turn_index), role: "assistant", text: p.finalText });
              }
            } catch {
              continue;
            }
          }
          if (recentTurns.length > 0 || sess.continuityBrief?.trim()) {
            dispatchedUserPrompt = buildCoreHandoffPrompt({
              continuityBrief: sess.continuityBrief,
              recentTurns,
              nextUserPrompt: originalUserPrompt,
            });
          }
        }

        // Update session to fallback provider/model, keeping status='running' and same turnCount.
        // Cross-provider failover also clears current_mode_id and extra_config_options_json.
        this.ctx.coreDb.db
          .prepare(
            `UPDATE sessions SET
               provider = ?,
               model = ?,
               effort = ?,
               context_window_tokens = ?,
               native_session_ref = CASE WHEN ? THEN NULL ELSE native_session_ref END,
               current_mode_id = CASE WHEN ? THEN NULL ELSE current_mode_id END,
               extra_config_options_json = CASE WHEN ? THEN '{}' ELSE extra_config_options_json END,
               generation = ?,
               status = 'running',
               updated_at = ?
             WHERE id = ?`,
          )
          .run(
            target.provider,
            target.model,
            nextEffort,
            resolvedContextWindow,
            providerChanged ? 1 : 0,
            providerChanged ? 1 : 0,
            providerChanged ? 1 : 0,
            nextGen,
            now,
            sess.id,
          );
        this.ctx.clearLiveStepState(sess.id);

        // Retire failed run's job & outbox so it never pollutes Failed Jobs inbox
        const prevJobRow = this.ctx.coreDb.db
          .prepare("SELECT parent_job_id, cron_job_id, permission_level FROM jobs WHERE run_id = ?")
          .get(params.failedRunId) as
          | { parent_job_id: string | null; cron_job_id: string | null; permission_level: string }
          | undefined;

        this.ctx.coreDb.db
          .prepare(
            `UPDATE jobs SET state = 'cancelled', error_text = ?, finished_at = ?
             WHERE run_id = ? AND state IN ('queued', 'running', 'waiting_approval')`,
          )
          .run(`Auto-failover (${decision.payload.errorClass}) -> ${target.provider}/${target.model}`, now, params.failedRunId);

        this.ctx.coreDb.db
          .prepare(
            `UPDATE outbox_effects SET status = 'retired', last_error = ?, updated_at = ?
             WHERE run_id = ? AND effect_type = 'node.run_turn'`,
          )
          .run(`Auto-failover (${decision.payload.errorClass})`, now, params.failedRunId);

        publishedEvent = this.ctx.appendEventInTx(
          sess.id,
          sess.turnCount,
          nextGen,
          "provider_failover",
          {
            type: "provider_failover",
            ...effectiveEventPayload,
          },
          now,
        );

        retryRunId = `run_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        retryJobId = `job_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const effId = `eff_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const effectivePermission =
          prevJobRow?.permission_level ??
          (typeof prevPayload.permissionLevel === "string" ? prevPayload.permissionLevel : bot?.permissionPolicy ?? "L1");
        const effectiveCwd =
          (typeof prevPayload.cwd === "string" && prevPayload.cwd.trim()) ||
          sess.worktreePath ||
          bot?.homeDir ||
          process.cwd();

        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO jobs (id, run_id, session_id, parent_job_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
          )
          .run(
            retryJobId,
            retryRunId,
            sess.id,
            prevJobRow?.parent_job_id ?? null,
            prevJobRow?.cron_job_id ?? null,
            sess.nodeId,
            nextGen,
            effectivePermission,
            now,
            now,
          );

        const nextNativeRef = providerChanged ? undefined : sess.nativeSessionRef ?? undefined;
        // Strip stale provider-specific modeId / extraConfigOptions on cross-provider retry
        const retryBasePayload = providerChanged
          ? (() => {
              const {
                modeId: _staleModeId,
                extraConfigOptions: _staleExtraConfigOptions,
                ...rest
              } = prevPayload;
              return rest;
            })()
          : prevPayload;
        this.ctx.coreDb.db
          .prepare(
            `INSERT INTO outbox_effects (id, lane, session_id, run_id, generation, effect_type, target, payload_json, status, created_at, updated_at)
             VALUES (?, 'turn', ?, ?, ?, 'node.run_turn', ?, ?, 'pending', ?, ?)`,
          )
          .run(
            effId,
            sess.id,
            retryRunId,
            nextGen,
            sess.nodeId,
            JSON.stringify({
              ...retryBasePayload,
              runId: retryRunId,
              jobId: retryJobId,
              sessionId: sess.id,
              generation: nextGen,
              provider: target.provider,
              model: target.model,
              effort: nextEffort,
              ...(nextNativeRef ? { nativeSessionRef: nextNativeRef } : { nativeSessionRef: undefined }),
              cwd: effectiveCwd,
              userPrompt: dispatchedUserPrompt,
              failoverOriginalUserPrompt: originalUserPrompt,
              permissionLevel: effectivePermission,
            }),
            now,
            now,
          );
      } else {
        // next_turn_handoff: mutatingToolCalls > 0 — switch provider/model + handoff note, NEVER replay!
        const handoffNote =
          `[Provider Failover Handoff] Turn ${sess.turnCount} on ${decision.payload.fromProvider}/${decision.payload.fromModel} ` +
          `failed with ${decision.payload.errorClass} after ${decision.payload.mutatingToolCalls} mutating tool call(s). ` +
          `Switched session to ${target.provider}/${target.model} for subsequent turns without replaying side effects.`;
        const nextBrief = sess.continuityBrief?.trim()
          ? `${sess.continuityBrief.trim()}\n\n${handoffNote}`.slice(-8192)
          : handoffNote;

        this.ctx.coreDb.db
          .prepare(
            `UPDATE sessions SET
               provider = ?,
               model = ?,
               effort = ?,
               context_window_tokens = ?,
               native_session_ref = CASE WHEN ? THEN NULL ELSE native_session_ref END,
               current_mode_id = CASE WHEN ? THEN NULL ELSE current_mode_id END,
               extra_config_options_json = CASE WHEN ? THEN '{}' ELSE extra_config_options_json END,
               continuity_brief = ?,
               generation = ?,
               status = CASE
                          WHEN archived = 1 OR status = 'closed' OR rolled_over_to IS NOT NULL THEN 'closed'
                          ELSE 'idle'
                        END,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(
            target.provider,
            target.model,
            nextEffort,
            resolvedContextWindow,
            providerChanged ? 1 : 0,
            providerChanged ? 1 : 0,
            providerChanged ? 1 : 0,
            nextBrief,
            nextGen,
            now,
            sess.id,
          );

        publishedEvent = this.ctx.appendEventInTx(
          sess.id,
          sess.turnCount,
          nextGen,
          "provider_failover",
          {
            type: "provider_failover",
            ...effectiveEventPayload,
          },
          now,
        );
      }
    });

    this.ctx.mutatingToolCallsByRun.delete(params.failedRunId);
    this.ctx.eventBus.emitDurable(publishedEvent);
    if (decision.action === "same_turn_retry") {
      this.ctx.notifyOutboxEnqueued("turn");
    }

    const updatedSession = this.deps.getSession(params.sessionId)!;
    return {
      mode: decision.action,
      session: updatedSession,
      generation: nextGen,
      event: publishedEvent,
      ...(retryRunId ? { retryRunId } : {}),
      ...(retryJobId ? { retryJobId } : {}),
    };
  }

  /**
   * Records an ACP extension event with defense-in-depth secret redaction, 8 KiB cap enforcement,
   * hot/cold split (ephemeral WS UI update vs durable SQLite `session_events`), and dedup.
   */
  public recordAcpExtensionEvent(params: RecordAcpExtensionParams): RecordAcpExtensionResult {
    const sess = this.deps.getSession(params.sessionId);
    if (!sess) {
      return { accepted: false, persisted: false, ephemeral: false, reason: "session_not_found" };
    }
    if (params.generation < sess.generation) {
      return { accepted: false, persisted: false, ephemeral: false, reason: "stale_generation" };
    }

    const now = params.now ?? Date.now();
    const sanitized = sanitizeAcpExtensionForPersistence(params.payload, {
      redactSecrets: this.ctx.options.redactSecrets,
      maxBytes: ACP_EXTENSION_MAX_PAYLOAD_BYTES,
    });

    // Hot path: ephemeral progress frames go ONLY to EventBus / WS UI (never persisted in SQLite)
    if (sanitized.ephemeral === true) {
      this.ctx.eventBus.emitDelta({
        sessionId: sess.id,
        rootSessionId: sess.rootSessionId,
        runId: params.runId,
        generation: params.generation,
        delta: { type: "acp_extension", ...sanitized, ephemeral: true },
        timestamp: now,
      });
      return { accepted: true, persisted: false, ephemeral: true };
    }

    // Cold path dedup: avoid SQLite log bloat for identical consecutive snapshots
    const dedupKey = `${sess.id}\0${sanitized.kind}\0${sanitized.method}\0${sanitized.compactionId ?? ""}`;
    const signature = buildExtensionDedupSignature(sanitized);
    if (this.lastExtSignatureBySessionAndKey.get(dedupKey) === signature) {
      return { accepted: true, persisted: false, ephemeral: false, deduplicated: true };
    }
    this.lastExtSignatureBySessionAndKey.set(dedupKey, signature);
    if (this.lastExtSignatureBySessionAndKey.size > 2048) {
      const oldest = this.lastExtSignatureBySessionAndKey.keys().next().value;
      if (oldest !== undefined) this.lastExtSignatureBySessionAndKey.delete(oldest);
    }

    let published: DurableEventBroadcast | null = null;
    let compactedSessionMetrics: {
      sessionId: string;
      rootSessionId: string;
      runId: string;
      totalInputTokens: number;
      totalCachedTokens: number;
      totalOutputTokens: number;
      lastTurnInputTokens: number;
      lastTurnContextTokens: number;
      peakContextTokens: number;
      stepCount: number;
      timestamp: number;
    } | null = null;
    const compactedTokensAfter =
      sanitized.kind === "compaction_update" &&
      sanitized.status === "completed" &&
      typeof sanitized.tokensAfter === "number" &&
      Number.isFinite(sanitized.tokensAfter) &&
      sanitized.tokensAfter >= 0
        ? Math.trunc(sanitized.tokensAfter)
        : null;

    this.ctx.coreDb.transaction(() => {
      const locked = this.deps.getSession(params.sessionId);
      if (!locked || params.generation < locked.generation) return;
      if (compactedTokensAfter !== null) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE sessions
             SET last_turn_context_tokens = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(compactedTokensAfter, now, locked.id);
        const live = this.ctx.liveStepUsageBySession.get(locked.id);
        if (live) {
          live.currentContextTokens = compactedTokensAfter;
          live.updatedAt = now;
        }
        compactedSessionMetrics = {
          sessionId: locked.id,
          rootSessionId: locked.rootSessionId,
          runId: params.runId,
          totalInputTokens: locked.totalInputTokens,
          totalCachedTokens: locked.totalCachedTokens,
          totalOutputTokens: locked.totalOutputTokens,
          lastTurnInputTokens: locked.lastTurnInputTokens,
          lastTurnContextTokens: compactedTokensAfter,
          peakContextTokens: locked.peakContextTokens,
          stepCount: locked.stepCount,
          timestamp: now,
        };
      }
      published = this.ctx.appendEventInTx(
        locked.id,
        locked.turnCount,
        params.generation,
        "acp_extension",
        {
          type: "acp_extension",
          ...sanitized,
        },
        now,
      );
    });

    if (!published) {
      return { accepted: false, persisted: false, ephemeral: false, reason: "stale_generation" };
    }

    if (compactedSessionMetrics) {
      this.ctx.emitSessionMetricsUpdated(compactedSessionMetrics);
    }
    this.ctx.eventBus.emitDurable(published);
    return {
      accepted: true,
      persisted: true,
      ephemeral: false,
      event: published,
    };
  }
}
