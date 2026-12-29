import { createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { GuardrailError, type CoreOrchestrator } from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  DEFAULT_RECIPE_HOOK_COOLDOWN_MS,
  GuardHookDecisionSchema,
  HookDryRunRequestSchema,
  HubHookDefinitionSchema,
  HubHookUpdateInputSchema,
  type GuardHookDecision,
  type GuardHookEventName,
  type HookDryRunEffectiveDecision,
  type HookDryRunMatchAction,
  type HookDryRunMatchedHook,
  type HookDryRunRequestInput,
  type HookDryRunResponse,
  type HookEventName,
  type HookRunOutcome,
  type HookRunRecipeConfig,
  type HubHookDefinition,
  type HubHookDefinitionInput,
  type HubHookRunRecord,
  type HubHookSummaryStats,
  type HubHookUpdateInput,
  type NetworkBoundary,
  type PermissionLevel,
  type WorkflowRun,
} from "@nous/protocol";
import { assertSafeOutboundUrl, isAlwaysBlockedSsrfIp } from "./utils/outbound-url.js";

export interface GuardHookHandlerContext {
  eventName: GuardHookEventName;
  sessionId?: string;
  botId?: string;
  botSlug?: string | null;
  botName?: string | null;
  toolName?: string;
  args?: Record<string, unknown>;
  userPrompt?: string;
  currentLevel?: PermissionLevel;
  sessionPermission?: PermissionLevel;
}

export interface ObserverHookHandlerContext {
  eventName: HookEventName;
  sessionId?: string;
  botId?: string;
  botSlug?: string | null;
  botName?: string | null;
  toolName?: string;
  payload?: Record<string, unknown>;
}

export type GuardHookHandlerOutput =
  | GuardHookDecision
  | { decision: GuardHookDecision; reason?: string };

export type LocalGuardHookHandler = (
  ctx: GuardHookHandlerContext,
) => GuardHookHandlerOutput | Promise<GuardHookHandlerOutput>;

export type LocalObserverHookHandler = (
  ctx: ObserverHookHandlerContext,
) => void | Promise<void>;

export interface GuardEvaluationResult {
  decision: GuardHookDecision;
  hookId?: string;
  reason?: string;
  runs: HubHookRunRecord[];
}

export interface RegisteredHookSummary extends HubHookDefinition {
  stats: HubHookSummaryStats;
}

interface StoredHookEntry {
  def: HubHookDefinition;
  webhookSecret?: string | null;
  localGuard?: LocalGuardHookHandler;
  localObserver?: LocalObserverHookHandler;
}

function sanitizeHookDefForOutput(def: HubHookDefinition): HubHookDefinition {
  if (def.webhookSecret === undefined) return { ...def };
  const { webhookSecret: _secret, ...rest } = def;
  return rest;
}

function buildSignedWebhookHeaders(
  body: string,
  secret: string | null | undefined,
  timestampMs: number,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-nous-timestamp": String(timestampMs),
  };
  if (secret) {
    const sig = createHmac("sha256", secret)
      .update(`${timestampMs}.${body}`, "utf8")
      .digest("hex");
    headers["x-nous-signature"] = `sha256=${sig}`;
  }
  return headers;
}

class HookTimeoutError extends Error {
  constructor(
    public readonly hookId: string,
    public readonly timeoutMs: number,
  ) {
    super(`Hook "${hookId}" exceeded timeout of ${timeoutMs}ms`);
    this.name = "HookTimeoutError";
  }
}

function emptyStats(): HubHookSummaryStats {
  return {
    totalRuns: 0,
    allowCount: 0,
    denyCount: 0,
    escalateL2Count: 0,
    observedCount: 0,
    timeoutCount: 0,
    errorCount: 0,
    lastRunAt: null,
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesPattern(pattern: string | undefined, value: string | undefined): boolean {
  if (!pattern) return true;
  if (!value) return false;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === "*") return true;

  // Explicit `/regex/flags` syntax
  if (trimmed.startsWith("/") && trimmed.length >= 2) {
    const lastSlash = trimmed.lastIndexOf("/");
    if (lastSlash > 0) {
      const body = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      try {
        const re = new RegExp(body, flags.replace(/[^gimsu]/g, ""));
        return re.test(value);
      } catch {
        return false;
      }
    }
  }

  // Glob syntax (`*` wildcard) -> anchored case-insensitive match
  if (trimmed.includes("*")) {
    const globRegex = new RegExp(
      `^${trimmed.split("*").map(escapeRegExp).join(".*")}$`,
      "i",
    );
    return globRegex.test(value);
  }

  return value.toLowerCase() === trimmed.toLowerCase();
}

function matchesInputFilter(pattern: string | undefined, text: string): boolean {
  if (!pattern) return true;
  const trimmed = pattern.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("/") && trimmed.length >= 2) {
    const lastSlash = trimmed.lastIndexOf("/");
    if (lastSlash > 0) {
      const body = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      try {
        const re = new RegExp(body, flags.replace(/[^gimsu]/g, ""));
        return re.test(text);
      } catch {
        return false;
      }
    }
  }
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

function matchesBotScope(
  filterBotId: string | undefined,
  ctx: { botId?: string; botSlug?: string | null; botName?: string | null },
): boolean {
  if (!filterBotId) return true;
  const target = filterBotId.trim().toLowerCase();
  if (!target) return true;
  if (ctx.botId && ctx.botId.toLowerCase() === target) return true;
  if (ctx.botSlug && ctx.botSlug.toLowerCase() === target) return true;
  if (ctx.botName && ctx.botName.toLowerCase() === target) return true;
  return false;
}

async function runWithTimeout<T>(
  hookId: string,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new HookTimeoutError(hookId, timeoutMs));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type HookRecipeTriggerFn = (params: {
  hookId: string;
  recipeConfig: HookRunRecipeConfig;
  ctx: ObserverHookHandlerContext;
}) => Promise<WorkflowRun>;

export interface HubHookRegistryOptions {
  webhookFetch?: typeof fetch;
  networkBoundary?: NetworkBoundary;
  webhookDnsLookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  onTriggerRecipe?: HookRecipeTriggerFn;
}

const DISALLOWED_TEMPLATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function resolveTemplatePath(source: Record<string, unknown>, path: string): unknown {
  const segments = path.split(".").filter(Boolean);
  if (segments.length === 0) return undefined;
  let current: unknown = source;
  for (const seg of segments) {
    if (DISALLOWED_TEMPLATE_KEYS.has(seg)) return undefined;
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, seg)) return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function stringifyTemplateValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return redactSecrets(val);
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    const allPrimitives = val.every(
      (item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean",
    );
    if (allPrimitives) {
      return redactSecrets(val.map((item) => String(item)).join(", "));
    }
    return redactSecrets(JSON.stringify(val));
  }
  return redactSecrets(JSON.stringify(val));
}

/**
 * Pure, safe `{{event.<field>}}` template interpolation for `run_recipe` observer hook inputs.
 * Only interpolates string values (preserving number/boolean values untouched), resolves fields
 * from redacted observer payload with top-level event metadata fallbacks, and blocks prototype keys.
 */
export function interpolateRecipeHookInputs(
  inputs: Record<string, string | number | boolean> | undefined,
  ctx: ObserverHookHandlerContext,
): Record<string, string | number | boolean> | undefined {
  if (!inputs) return undefined;
  const redactedPayload =
    ctx.payload && typeof ctx.payload === "object" && !Array.isArray(ctx.payload)
      ? (redactUnknownPayload(ctx.payload) as Record<string, unknown>)
      : {};
  const eventScope: Record<string, unknown> = {
    eventName: ctx.eventName,
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.botId !== undefined ? { botId: ctx.botId } : {}),
    ...(ctx.botSlug !== undefined ? { botSlug: ctx.botSlug } : {}),
    ...(ctx.botName !== undefined ? { botName: ctx.botName } : {}),
    ...(ctx.toolName !== undefined ? { toolName: ctx.toolName } : {}),
    ...redactedPayload,
  };

  const resolved: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(inputs)) {
    if (typeof value !== "string") {
      resolved[key] = value;
      continue;
    }
    resolved[key] = value.replace(
      /\{\{\s*event\.([a-zA-Z0-9_.-]+)\s*\}\}/g,
      (_fullMatch, rawPath: string) => {
        const resolvedVal = resolveTemplatePath(eventScope, rawPath.trim());
        return stringifyTemplateValue(resolvedVal);
      },
    );
  }
  return resolved;
}

function serializeObserverPayload(payload: Record<string, unknown> | undefined): string {
  if (payload === undefined) return "";
  try {
    return JSON.stringify(redactUnknownPayload(payload));
  } catch {
    return "";
  }
}

function describeMatchedPattern(def: HubHookDefinition): string {
  const parts: string[] = [];
  if (def.toolPattern) parts.push(`tool:${def.toolPattern}`);
  if (def.inputPattern) parts.push(`input:${def.inputPattern}`);
  if (def.botId) parts.push(`bot:${def.botId}`);
  if (parts.length === 0) return "*";
  if (parts.length === 1) {
    if (def.toolPattern) return def.toolPattern;
    if (def.inputPattern) return def.inputPattern;
    return parts[0]!;
  }
  return parts.join(" & ");
}

function mapGuardDecisionToDryRunAction(
  decision: GuardHookDecision | undefined,
): HookDryRunMatchAction {
  if (decision === "deny") return "deny";
  if (decision === "escalate_l2") return "require_l2";
  return "allow";
}

/**
 * Hub Lifecycle Hook Registry & Runtime Dispatcher:
 * - **Guard hooks** (`before_tool_call`, `before_turn`): run synchronously in priority order,
 *   return `allow | deny | escalate_l2`, NEVER downgrade permissions, and respect `failPolicy`
 *   (default `fail_closed`) on timeouts/errors.
 * - **Observer hooks** (`after_tool_call`, `after_turn`, `session_created`, `session_closed`,
 *   `approval_requested`, `approval_decided`): strictly fire-and-forget, timeout-guarded,
 *   NEVER block or crash the main loop, and persist audit rows to SQLite `hub_hook_runs`.
 * - Durable persistence via SQLite `hub_hooks` table across Hub restarts; outbound webhook URLs
 *   are SSRF/networkBoundary-checked, payloads are secret-redacted, and requests are HMAC-signed.
 */
export class HubHookRegistry {
  private readonly entries = new Map<string, StoredHookEntry>();
  private readonly inFlightObservers = new Set<Promise<void>>();
  private readonly webhookFetch: typeof fetch;
  private readonly networkBoundary: NetworkBoundary;
  private readonly webhookDnsLookup?: (
    hostname: string,
  ) => Promise<Array<{ address: string; family?: number }>>;
  private readonly hasCustomWebhookFetch: boolean;
  private recipeTriggerHandler?: HookRecipeTriggerFn;
  private disposed = false;

  constructor(
    private readonly orchestrator: CoreOrchestrator,
    opts?: HubHookRegistryOptions,
  ) {
    this.hasCustomWebhookFetch = Boolean(opts?.webhookFetch);
    this.webhookFetch = opts?.webhookFetch ?? globalThis.fetch.bind(globalThis);
    this.networkBoundary = opts?.networkBoundary ?? "local_only";
    this.recipeTriggerHandler = opts?.onTriggerRecipe;
    this.webhookDnsLookup =
      opts?.webhookDnsLookup ??
      (this.hasCustomWebhookFetch
        ? undefined
        : async (hostname: string) => {
            const res = await dnsLookup(hostname, { all: true, verbatim: true });
            return res.map((r) => ({ address: r.address, family: r.family }));
          });
    this.hydratePersistedHooks();
  }

  public setRecipeTriggerHandler(handler: HookRecipeTriggerFn): void {
    this.recipeTriggerHandler = handler;
  }

  private hydratePersistedHooks(): void {
    try {
      const persisted = this.orchestrator.listHubHooks();
      for (const row of persisted) {
        let rawDef: unknown;
        try {
          rawDef = JSON.parse(row.definitionJson);
        } catch {
          continue;
        }
        const parsed = HubHookDefinitionSchema.safeParse(rawDef);
        if (!parsed.success || parsed.data.handlerType === "local") continue;
        const cleanDef = sanitizeHookDefForOutput(parsed.data);
        const secret =
          row.webhookSecret ??
          (cleanDef.handlerType === "webhook"
            ? `nous_hk_${randomBytes(24).toString("hex")}`
            : null);
        this.entries.set(cleanDef.id, {
          def: cleanDef,
          webhookSecret: secret,
        });
      }
    } catch {
      // Ignore hydration errors on empty/partially initialized stores
    }
  }

  private async assertSafeRuntimeWebhookUrl(rawUrl: string): Promise<string> {
    const safeUrl = assertSafeOutboundUrl(rawUrl, {
      networkBoundary: this.networkBoundary,
      label: "Hook webhookUrl",
    });
    if (!this.webhookDnsLookup) return safeUrl;
    const hostname = new URL(safeUrl).hostname.replace(/^\[|\]$/g, "");
    if (isIP(hostname) === 0) {
      const records = await this.webhookDnsLookup(hostname);
      if (records.length === 0) {
        throw new GuardrailError(
          "SSRF_URL_BLOCKED",
          `Webhook host "${hostname}" resolved to no IP addresses`,
        );
      }
      for (const rec of records) {
        if (isAlwaysBlockedSsrfIp(rec.address)) {
          throw new GuardrailError(
            "SSRF_URL_BLOCKED",
            `Webhook host "${hostname}" resolved to disallowed IP "${rec.address}" (SSRF protection)`,
          );
        }
      }
    }
    return safeUrl;
  }

  public registerHook(
    rawDef: HubHookDefinitionInput,
    opts?: {
      localGuard?: LocalGuardHookHandler;
      localObserver?: LocalObserverHookHandler;
      replace?: boolean;
    },
  ): HubHookDefinition {
    const inferredHandlerType =
      opts?.localGuard || opts?.localObserver ? "local" : rawDef.handlerType;
    const parsed = HubHookDefinitionSchema.parse({
      ...rawDef,
      ...(inferredHandlerType ? { handlerType: inferredHandlerType } : {}),
    });

    if (!opts?.replace && this.entries.has(parsed.id)) {
      throw new GuardrailError("HOOK_ALREADY_EXISTS", `Hook "${parsed.id}" is already registered`);
    }
    if (parsed.handlerType === "local") {
      if (parsed.kind === "guard" && !opts?.localGuard) {
        throw new GuardrailError(
          "INVALID_LOCAL_HOOK",
          `Local guard hook "${parsed.id}" requires a localGuard handler`,
        );
      }
      if (parsed.kind === "observer" && !opts?.localObserver) {
        throw new GuardrailError(
          "INVALID_LOCAL_HOOK",
          `Local observer hook "${parsed.id}" requires a localObserver handler`,
        );
      }
    }

    let safeWebhookUrl = parsed.webhookUrl;
    if (parsed.handlerType === "webhook" || parsed.webhookUrl) {
      if (!parsed.webhookUrl) {
        throw new GuardrailError("INVALID_WEBHOOK_URL", `Webhook hook "${parsed.id}" requires webhookUrl`);
      }
      safeWebhookUrl = assertSafeOutboundUrl(parsed.webhookUrl, {
        networkBoundary: this.networkBoundary,
        label: "Hook webhookUrl",
      });
    }

    const existing = this.entries.get(parsed.id);
    const webhookSecret =
      parsed.handlerType === "webhook"
        ? (parsed.webhookSecret ??
          existing?.webhookSecret ??
          `nous_hk_${randomBytes(24).toString("hex")}`)
        : null;

    const cleanDef = sanitizeHookDefForOutput({
      ...parsed,
      ...(safeWebhookUrl ? { webhookUrl: safeWebhookUrl } : {}),
    });

    this.entries.set(cleanDef.id, {
      def: cleanDef,
      webhookSecret,
      localGuard: opts?.localGuard,
      localObserver: opts?.localObserver,
    });

    if (cleanDef.handlerType !== "local") {
      this.orchestrator.upsertHubHook({
        id: cleanDef.id,
        definitionJson: JSON.stringify(cleanDef),
        webhookSecret,
      });
    }
    return cleanDef;
  }

  public updateHook(id: string, rawPatch: HubHookUpdateInput): HubHookDefinition | null {
    const existing = this.entries.get(id);
    if (!existing) return null;
    const patch = HubHookUpdateInputSchema.parse(rawPatch);

    const nextCandidate: Record<string, unknown> = {
      ...existing.def,
    };
    const assignNullable = (key: keyof HubHookUpdateInput) => {
      const val = patch[key];
      if (val === undefined) return;
      if (val === null) {
        delete nextCandidate[key];
      } else {
        nextCandidate[key] = val;
      }
    };

    assignNullable("name");
    assignNullable("description");
    assignNullable("reason");
    assignNullable("webhookUrl");
    assignNullable("webhookHeaders");
    assignNullable("recipeConfig");
    assignNullable("toolPattern");
    assignNullable("botId");
    assignNullable("inputPattern");

    if (patch.events !== undefined) nextCandidate.events = patch.events;
    if (patch.decision !== undefined) nextCandidate.decision = patch.decision;
    if (patch.timeoutMs !== undefined) nextCandidate.timeoutMs = patch.timeoutMs;
    if (patch.failPolicy !== undefined) nextCandidate.failPolicy = patch.failPolicy;
    if (patch.enabled !== undefined) nextCandidate.enabled = patch.enabled;
    if (patch.priority !== undefined) nextCandidate.priority = patch.priority;

    const validated = HubHookDefinitionSchema.parse(nextCandidate);
    let safeWebhookUrl = validated.webhookUrl;
    if (validated.handlerType === "webhook" || validated.webhookUrl) {
      if (!validated.webhookUrl) {
        throw new GuardrailError("INVALID_WEBHOOK_URL", `Webhook hook "${validated.id}" requires webhookUrl`);
      }
      safeWebhookUrl = assertSafeOutboundUrl(validated.webhookUrl, {
        networkBoundary: this.networkBoundary,
        label: "Hook webhookUrl",
      });
    }

    let nextSecret = existing.webhookSecret ?? null;
    if (patch.webhookSecret !== undefined) {
      nextSecret =
        patch.webhookSecret === null
          ? validated.handlerType === "webhook"
            ? `nous_hk_${randomBytes(24).toString("hex")}`
            : null
          : patch.webhookSecret;
    } else if (validated.handlerType === "webhook" && !nextSecret) {
      nextSecret = `nous_hk_${randomBytes(24).toString("hex")}`;
    }

    const cleanDef = sanitizeHookDefForOutput({
      ...validated,
      ...(safeWebhookUrl ? { webhookUrl: safeWebhookUrl } : {}),
    });
    existing.def = cleanDef;
    existing.webhookSecret = nextSecret;

    if (cleanDef.handlerType !== "local") {
      this.orchestrator.upsertHubHook({
        id: cleanDef.id,
        definitionJson: JSON.stringify(cleanDef),
        webhookSecret: nextSecret,
      });
    }
    return cleanDef;
  }

  public removeHook(id: string): boolean {
    const deleted = this.entries.delete(id);
    if (deleted) {
      try {
        this.orchestrator.deleteHubHook(id);
      } catch {
        // ignore if already removed
      }
    }
    return deleted;
  }

  public getHook(id: string): HubHookDefinition | null {
    const entry = this.entries.get(id);
    return entry ? sanitizeHookDefForOutput(entry.def) : null;
  }

  public listHooks(): RegisteredHookSummary[] {
    const statsByHook = this.orchestrator.getHookRunStatsByHook();
    return [...this.entries.values()]
      .map((entry) => ({
        ...sanitizeHookDefForOutput(entry.def),
        stats: statsByHook[entry.def.id] ?? emptyStats(),
      }))
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  }

  public getSummary(): {
    total: number;
    enabled: number;
    guardCount: number;
    observerCount: number;
    runStats: HubHookSummaryStats;
  } {
    let enabled = 0;
    let guardCount = 0;
    let observerCount = 0;
    for (const { def } of this.entries.values()) {
      if (def.enabled) enabled += 1;
      if (def.kind === "guard") guardCount += 1;
      else observerCount += 1;
    }
    return {
      total: this.entries.size,
      enabled,
      guardCount,
      observerCount,
      runStats: this.orchestrator.getHookRunStats(),
    };
  }

  private enrichBotIdentity<T extends { botId?: string; botSlug?: string | null; botName?: string | null }>(
    ctx: T,
  ): T {
    if (!ctx.botId || (ctx.botSlug !== undefined && ctx.botName !== undefined)) {
      return ctx;
    }
    const bot = this.orchestrator.getBot(ctx.botId);
    if (!bot) return ctx;
    return {
      ...ctx,
      botSlug: bot.slug,
      botName: bot.name,
    };
  }

  private getMatchingEntries(
    kind: "guard" | "observer",
    eventName: HookEventName,
    ctx: {
      botId?: string;
      botSlug?: string | null;
      botName?: string | null;
      toolName?: string;
      inputText?: string;
    },
  ): StoredHookEntry[] {
    const matched: StoredHookEntry[] = [];
    for (const entry of this.entries.values()) {
      const { def } = entry;
      if (!def.enabled) continue;
      if (def.kind !== kind) continue;
      if (!def.events.includes(eventName)) continue;
      if (!matchesBotScope(def.botId, ctx)) continue;
      if (def.toolPattern && !matchesPattern(def.toolPattern, ctx.toolName)) continue;
      if (def.inputPattern && !matchesInputFilter(def.inputPattern, ctx.inputText ?? "")) continue;
      matched.push(entry);
    }
    matched.sort((a, b) => a.def.priority - b.def.priority || a.def.id.localeCompare(b.def.id));
    return matched;
  }

  private safeRecordRun(params: {
    hookId: string;
    hookKind: "guard" | "observer";
    eventName: HookEventName;
    sessionId?: string;
    botId?: string;
    toolName?: string;
    outcome: HookRunOutcome;
    reason?: string;
    durationMs: number;
  }): HubHookRunRecord | null {
    if (this.disposed) return null;
    try {
      return this.orchestrator.recordHookRun({
        hookId: params.hookId,
        hookKind: params.hookKind,
        eventName: params.eventName,
        sessionId: params.sessionId ?? null,
        botId: params.botId ?? null,
        toolName: params.toolName ?? null,
        outcome: params.outcome,
        reason: params.reason ?? null,
        durationMs: params.durationMs,
      });
    } catch {
      return null;
    }
  }

  /**
   * Synchronously evaluates all matching Guard hooks for `before_tool_call` or `before_turn`.
   * Security narrowing order: `deny` > `escalate_l2` > `allow`.
   * Timeout or error respects each hook's `failPolicy` (defaults to `fail_closed` -> `deny`).
   */
  public async evaluateGuard(
    eventName: GuardHookEventName,
    rawCtx: Omit<GuardHookHandlerContext, "eventName">,
  ): Promise<GuardEvaluationResult> {
    const ctx: GuardHookHandlerContext = this.enrichBotIdentity({
      ...rawCtx,
      eventName,
    });
    const inputText =
      ctx.userPrompt ?? (ctx.args !== undefined ? JSON.stringify(ctx.args) : "");
    const matching = this.getMatchingEntries("guard", eventName, {
      botId: ctx.botId,
      botSlug: ctx.botSlug,
      botName: ctx.botName,
      toolName: ctx.toolName,
      inputText,
    });

    if (matching.length === 0) {
      return { decision: "allow", runs: [] };
    }

    const runs: HubHookRunRecord[] = [];
    let escalated: { hookId: string; reason?: string } | null = null;

    for (const entry of matching) {
      const { def } = entry;
      const startedAt = Date.now();
      try {
        const result = await runWithTimeout(def.id, def.timeoutMs, async (signal) => {
          if (def.handlerType === "declarative") {
            return {
              decision: def.decision ?? "allow",
              reason: def.reason ?? `Matched declarative guard hook "${def.id}"`,
            };
          }
          if (def.handlerType === "local" && entry.localGuard) {
            const raw = await entry.localGuard(ctx);
            if (typeof raw === "string") {
              return { decision: GuardHookDecisionSchema.parse(raw), reason: def.reason };
            }
            return {
              decision: GuardHookDecisionSchema.parse(raw.decision),
              reason: raw.reason ?? def.reason,
            };
          }
          if (def.handlerType === "webhook" && def.webhookUrl) {
            const safeUrl = await this.assertSafeRuntimeWebhookUrl(def.webhookUrl);
            const bodyStr = JSON.stringify(
              redactUnknownPayload({
                hookId: def.id,
                kind: "guard",
                ...ctx,
              }),
            );
            const signedHeaders = buildSignedWebhookHeaders(bodyStr, entry.webhookSecret, Date.now());
            const headers = {
              ...(def.webhookHeaders ?? {}),
              ...signedHeaders,
            };
            const res = await this.webhookFetch(safeUrl, {
              method: "POST",
              headers,
              body: bodyStr,
              redirect: "error",
              signal,
            });
            if (!res.ok) {
              throw new Error(`Webhook HTTP ${res.status}`);
            }
            const body = (await res.json()) as { decision?: unknown; reason?: unknown };
            return {
              decision: GuardHookDecisionSchema.parse(body.decision),
              reason: typeof body.reason === "string" ? body.reason : def.reason,
            };
          }
          throw new Error(`Unsupported guard hook handlerType: ${def.handlerType}`);
        });

        const durationMs = Math.max(0, Date.now() - startedAt);
        const rec = this.safeRecordRun({
          hookId: def.id,
          hookKind: "guard",
          eventName,
          sessionId: ctx.sessionId,
          botId: ctx.botId,
          toolName: ctx.toolName,
          outcome: result.decision,
          reason: result.reason,
          durationMs,
        });
        if (rec) runs.push(rec);

        if (result.decision === "deny") {
          return {
            decision: "deny",
            hookId: def.id,
            reason: result.reason ?? `Denied by guard hook "${def.id}"`,
            runs,
          };
        }
        if (result.decision === "escalate_l2" && !escalated) {
          escalated = {
            hookId: def.id,
            reason: result.reason ?? `Escalated to L2 by guard hook "${def.id}"`,
          };
        }
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - startedAt);
        const isTimeout =
          err instanceof HookTimeoutError ||
          (err instanceof Error && err.name === "AbortError");
        const outcome: HookRunOutcome = isTimeout ? "timeout" : "error";
        const errMsg = err instanceof Error ? err.message : String(err);
        const reason = isTimeout
          ? `Guard hook "${def.id}" timed out after ${def.timeoutMs}ms (${def.failPolicy})`
          : `Guard hook "${def.id}" failed: ${errMsg} (${def.failPolicy})`;

        const rec = this.safeRecordRun({
          hookId: def.id,
          hookKind: "guard",
          eventName,
          sessionId: ctx.sessionId,
          botId: ctx.botId,
          toolName: ctx.toolName,
          outcome,
          reason,
          durationMs,
        });
        if (rec) runs.push(rec);

        if (def.failPolicy === "fail_closed") {
          return {
            decision: "deny",
            hookId: def.id,
            reason,
            runs,
          };
        }
      }
    }

    if (escalated) {
      return {
        decision: "escalate_l2",
        hookId: escalated.hookId,
        reason: escalated.reason,
        runs,
      };
    }

    return { decision: "allow", runs };
  }

  /**
   * Alias for `dispatchObserver` for observer lifecycle hook emitters.
   */
  public emitObserverEvent(
    eventName: HookEventName,
    rawCtx: Omit<ObserverHookHandlerContext, "eventName">,
  ): void {
    this.dispatchObserver(eventName, rawCtx);
  }

  /**
   * Fires all matching Observer hooks asynchronously without blocking or throwing into callers.
   */
  public dispatchObserver(
    eventName: HookEventName,
    rawCtx: Omit<ObserverHookHandlerContext, "eventName">,
  ): void {
    if (this.disposed) return;
    const ctx: ObserverHookHandlerContext = this.enrichBotIdentity({
      ...rawCtx,
      eventName,
    });
    const inputText = serializeObserverPayload(ctx.payload);
    const matching = this.getMatchingEntries("observer", eventName, {
      botId: ctx.botId,
      botSlug: ctx.botSlug,
      botName: ctx.botName,
      toolName: ctx.toolName,
      inputText,
    });
    if (matching.length === 0) return;

    for (const entry of matching) {
      const task = this.executeSingleObserver(entry, ctx).finally(() => {
        this.inFlightObservers.delete(task);
      });
      this.inFlightObservers.add(task);
    }
  }

  private async executeSingleObserver(
    entry: StoredHookEntry,
    ctx: ObserverHookHandlerContext,
  ): Promise<void> {
    const { def } = entry;
    const startedAt = Date.now();
    let customReason: string | undefined;
    try {
      await runWithTimeout(def.id, def.timeoutMs, async (signal) => {
        if (def.handlerType === "declarative") {
          return;
        }
        if (def.handlerType === "local" && entry.localObserver) {
          await entry.localObserver(ctx);
          return;
        }
        if (def.handlerType === "run_recipe" && def.recipeConfig) {
          const payloadWorkstreamId =
            typeof ctx.payload?.workstreamId === "string" ? ctx.payload.workstreamId : undefined;
          const payloadOrigin =
            typeof ctx.payload?.origin === "string" ? ctx.payload.origin : undefined;

          // Strict maxDepth: 1 infinite-loop breaker: events from `origin === "hook_recipe"`
          // sessions or workstreams MUST NEVER recursively trigger `run_recipe` hooks.
          if (
            payloadOrigin === "hook_recipe" ||
            this.orchestrator.isHookRecipeOrigin({
              sessionId: ctx.sessionId,
              workstreamId: payloadWorkstreamId,
            })
          ) {
            customReason = `Blocked by maxDepth=1 loop breaker (origin=hook_recipe)`;
            return;
          }

          const cooldownMs = def.recipeConfig.cooldownMs ?? DEFAULT_RECIPE_HOOK_COOLDOWN_MS;
          const cooldown = this.orchestrator.tryAcquireWorkflowHookCooldown(def.id, cooldownMs);
          if (!cooldown.allowed) {
            customReason = `Skipped by cooldownMs (${cooldown.remainingMs}ms remaining)`;
            return;
          }

          if (!this.recipeTriggerHandler) {
            throw new Error("Recipe trigger handler is not configured on HubHookRegistry");
          }
          const interpolatedInputs = interpolateRecipeHookInputs(def.recipeConfig.inputs, ctx);
          const resolvedRecipeConfig: HookRunRecipeConfig =
            interpolatedInputs !== undefined
              ? { ...def.recipeConfig, inputs: interpolatedInputs }
              : def.recipeConfig;
          const run = await this.recipeTriggerHandler({
            hookId: def.id,
            recipeConfig: resolvedRecipeConfig,
            ctx,
          });
          customReason = `Triggered recipe "${def.recipeConfig.recipeSlug}" (run ${run.id})`;
          return;
        }
        if (def.handlerType === "webhook" && def.webhookUrl) {
          const safeUrl = await this.assertSafeRuntimeWebhookUrl(def.webhookUrl);
          const bodyStr = JSON.stringify(
            redactUnknownPayload({
              hookId: def.id,
              kind: "observer",
              ...ctx,
            }),
          );
          const signedHeaders = buildSignedWebhookHeaders(bodyStr, entry.webhookSecret, Date.now());
          const headers = {
            ...(def.webhookHeaders ?? {}),
            ...signedHeaders,
          };
          const res = await this.webhookFetch(safeUrl, {
            method: "POST",
            headers,
            body: bodyStr,
            redirect: "error",
            signal,
          });
          if (!res.ok) {
            throw new Error(`Webhook HTTP ${res.status}`);
          }
          return;
        }
      });

      this.safeRecordRun({
        hookId: def.id,
        hookKind: "observer",
        eventName: ctx.eventName,
        sessionId: ctx.sessionId,
        botId: ctx.botId,
        toolName: ctx.toolName,
        outcome: "observed",
        reason: customReason ?? def.reason,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch (err) {
      const isTimeout =
        err instanceof HookTimeoutError ||
        (err instanceof Error && err.name === "AbortError");
      const errMsg = err instanceof Error ? err.message : String(err);
      this.safeRecordRun({
        hookId: def.id,
        hookKind: "observer",
        eventName: ctx.eventName,
        sessionId: ctx.sessionId,
        botId: ctx.botId,
        toolName: ctx.toolName,
        outcome: isTimeout ? "timeout" : "error",
        reason: isTimeout
          ? `Observer hook "${def.id}" timed out after ${def.timeoutMs}ms`
          : `Observer hook "${def.id}" error: ${errMsg}`,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    }
  }

  /**
   * Strictly read-only dry-run evaluation against registered hooks, a single `hookId`,
   * or an inline candidate `hook` definition.
   * Guarantees ZERO side effects, ZERO webhook network calls, ZERO local handler invocations,
   * and ZERO writes to SQLite `hub_hook_runs`.
   */
  public dryRun(rawInput: HookDryRunRequestInput): HookDryRunResponse {
    const req = HookDryRunRequestSchema.parse(rawInput);

    let candidates: HubHookDefinition[];
    if (req.hook) {
      if (req.hook.handlerType === "webhook" || req.hook.webhookUrl) {
        if (!req.hook.webhookUrl) {
          throw new GuardrailError(
            "INVALID_WEBHOOK_URL",
            "Candidate webhook hook requires a valid http(s) webhookUrl",
          );
        }
        assertSafeOutboundUrl(req.hook.webhookUrl, {
          networkBoundary: this.networkBoundary,
          label: "Hook webhookUrl",
        });
      }
      candidates = [req.hook];
    } else if (req.hookId) {
      const entry = this.entries.get(req.hookId);
      if (!entry) {
        throw new GuardrailError("HOOK_NOT_FOUND", `Unknown hook: ${req.hookId}`);
      }
      candidates = [entry.def];
    } else {
      candidates = [...this.entries.values()]
        .map((e) => e.def)
        .filter((def) => def.enabled)
        .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    }

    const enrichedBot = this.enrichBotIdentity({
      botId: req.botId,
      botSlug: undefined as string | null | undefined,
      botName: undefined as string | null | undefined,
    });
    const inputParts: string[] = [];
    if (req.userPrompt !== undefined) inputParts.push(req.userPrompt);
    if (req.args !== undefined) inputParts.push(JSON.stringify(req.args));
    const inputText = inputParts.join("\n");

    const matchedHooks: HookDryRunMatchedHook[] = [];
    let effectiveDecision: HookDryRunEffectiveDecision = "allow";

    for (const def of candidates) {
      const startedAt = performance.now();
      if (!def.events.includes(req.event)) continue;
      if (!matchesBotScope(def.botId, enrichedBot)) continue;
      if (def.toolPattern && !matchesPattern(def.toolPattern, req.toolName)) continue;
      if (def.inputPattern && !matchesInputFilter(def.inputPattern, inputText)) continue;

      let action: HookDryRunMatchAction;
      let reason: string | undefined;

      if (def.kind === "guard") {
        if (def.handlerType === "declarative") {
          action = mapGuardDecisionToDryRunAction(def.decision);
          reason = def.reason ?? `Matched declarative guard hook "${def.id}"`;
          if (action === "deny") {
            effectiveDecision = "deny";
          } else if (action === "require_l2" && effectiveDecision === "allow") {
            effectiveDecision = "require_l2";
          }
        } else if (def.handlerType === "webhook") {
          action = "webhook_skipped";
          reason = "Webhook guard matched (network call skipped in dry-run mode)";
        } else {
          action = "local_skipped";
          reason = "Local guard hook matched (callback skipped in dry-run mode)";
        }
      } else {
        action = "observe";
        reason =
          def.handlerType === "webhook"
            ? "Webhook observer matched (network call skipped in dry-run mode)"
            : def.handlerType === "run_recipe"
              ? `Recipe observer matched (recipe "${def.recipeConfig?.recipeSlug ?? "unknown"}" skipped in dry-run mode)`
              : (def.reason ?? `Matched observer hook "${def.id}"`);
      }

      const durationMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
      matchedHooks.push({
        id: def.id,
        name: def.name ?? def.id,
        kind: def.kind,
        action,
        reason,
        matchedPattern: describeMatchedPattern(def),
        durationMs,
      });
    }

    return {
      event: req.event,
      matchedHooks,
      effectiveDecision,
      dryRun: true,
    };
  }

  public async flushObservers(): Promise<void> {
    if (this.inFlightObservers.size === 0) return;
    await Promise.allSettled([...this.inFlightObservers]);
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.flushObservers();
  }
}
