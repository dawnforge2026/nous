import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { BotRecord, CoreEventBus, CoreOrchestrator } from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  isNonCacheableHubRedline,
  isOptInMcpToolGroup,
  resolveControlledToolAccessAndLevel,
  type ApprovalDecision,
  type ApprovalRiskTier,
  type ControlledToolAccess,
  type ControlledToolSpec,
  type ControlledToolSpecInput,
  type McpToolGroup,
  type PermissionLevel,
} from "@nous/protocol";
import type { HubHookRegistry } from "./hook-registry.js";

export interface ControlledToolContext {
  sessionId: string;
  botId: string;
  permissionLevel: PermissionLevel;
  /** True when the caller session's effective permission is locked to L0 read-only. */
  isReadOnlyL0: boolean;
}

export interface ControlledToolExecutionContext extends ControlledToolContext {
  approvalId?: string;
}

export interface ControlledToolLevelDecision {
  level?: PermissionLevel;
  access?: ControlledToolAccess;
  approvalScopeKey?: string;
  denyAllowSession?: boolean;
  allowSessionCache?: boolean;
  summary?: string;
  /** Optional canonical policy rule ID overriding `hub_tool:${toolName}:...` (e.g. `mobile_protected_device`). */
  matchedRule?: string;
  /** Optional higher-privilege rule IDs whose active in-memory session approval on the same `approvalScopeKey` also satisfies this call. */
  impliedByRules?: string[];
}

export type ControlledToolLevelResolver = (
  args: Record<string, unknown>,
  ctx: ControlledToolContext,
) =>
  | PermissionLevel
  | ControlledToolAccess
  | ControlledToolLevelDecision
  | Promise<PermissionLevel | ControlledToolAccess | ControlledToolLevelDecision>;

export type ControlledToolHandler = (
  args: Record<string, unknown>,
  ctx: ControlledToolExecutionContext,
) => Promise<unknown>;

export interface ControlledToolSummary {
  summary: string;
  commandPreview?: string;
  matchedRule?: string;
  matchedSnippet?: string;
}

/** Default maximum decoded image byte size allowed for inline MCP `image` content blocks (512 KiB). */
export const MCP_INLINE_IMAGE_MAX_BYTES = 512 * 1024;

export interface McpTextContentBlock {
  type: "text";
  text: string;
}

export interface McpImageContentBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export type McpToolContentBlock = McpTextContentBlock | McpImageContentBlock;

const MCP_RICH_RESULT_BRAND = Symbol.for("nous.mcpRichResult");

/**
 * Internal structured MCP tool response carrier allowing Hub MCP handlers to attach
 * additional MCP content blocks (such as native `{ type: "image", data, mimeType }` blocks)
 * without polluting the JSON metadata payload emitted in the primary `{ type: "text" }` block.
 */
export interface McpRichToolResult<T = unknown> {
  readonly [MCP_RICH_RESULT_BRAND]: true;
  readonly data: T;
  readonly extraContent: readonly McpToolContentBlock[];
}

export function createMcpRichToolResult<T>(
  data: T,
  extraContent: readonly McpToolContentBlock[],
): McpRichToolResult<T> {
  return {
    [MCP_RICH_RESULT_BRAND]: true,
    data,
    extraContent,
  };
}

export function isMcpRichToolResult(value: unknown): value is McpRichToolResult {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as Record<PropertyKey, unknown>)[MCP_RICH_RESULT_BRAND] === true
  );
}

/**
 * Wraps a materialized screenshot JSON payload (`data`, containing `ArtifactRef` and zero raw base64)
 * with an optional native MCP `{ type: "image", data, mimeType }` content block when `inlineImage`
 * is enabled (default `true`) and decoded image bytes fit within `maxBytes` (default 512 KiB).
 * When oversized, skips the inline image gracefully and attaches a compact `inlineImageNote`
 * while always preserving the 15-minute TTL `ArtifactRef` metadata.
 */
export function buildMcpImageToolResult<T extends Record<string, unknown>>(
  data: T,
  image: {
    base64: string;
    mimeType: string;
    byteSize?: number;
  },
  opts?: {
    inlineImage?: boolean;
    maxBytes?: number;
  },
): T | McpRichToolResult<T> {
  if (opts?.inlineImage === false) {
    return data;
  }
  const base64 = image.base64.trim();
  if (!base64) {
    return data;
  }
  const maxBytes = opts?.maxBytes ?? MCP_INLINE_IMAGE_MAX_BYTES;
  const byteSize =
    typeof image.byteSize === "number" && Number.isFinite(image.byteSize) && image.byteSize >= 0
      ? image.byteSize
      : Buffer.byteLength(base64, "base64");
  if (byteSize > maxBytes) {
    return {
      ...data,
      inlineImageNote: `Inline image omitted (${byteSize} bytes exceeds ${maxBytes} byte inline limit); fetch via artifact.downloadUrl.`,
    };
  }
  return createMcpRichToolResult(data, [
    {
      type: "image",
      data: base64,
      mimeType: image.mimeType || "image/jpeg",
    },
  ]);
}

interface RegisteredTool {
  spec: ControlledToolSpec;
  handler: ControlledToolHandler;
  summarize?: (args: Record<string, unknown>) => ControlledToolSummary;
  resolveLevel?: ControlledToolLevelResolver;
}

interface PendingHubApproval {
  approvalId: string;
  sessionId: string;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

interface McpSessionReadinessState {
  initializedAt: number | null;
  toolsListedAt: number | null;
  toolCount: number;
}

const PERM_RANK: Record<PermissionLevel, number> = { L0: 0, L1: 1, L2: 2 };
const DEFAULT_SESSION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const SESSION_TOKEN_ROTATE_MARGIN_MS = 6 * 60 * 60 * 1000; // rotate when <6h remains
const MAX_CACHED_SESSION_TOKENS = 2048;

/**
 * Hub-side Credential-Isolated Tool & MCP-over-ACP Gateway:
 * - Supports clean 3-value `access: "read" | "write" | "confirm"` semantics (bi-directionally compatible with legacy `L0 | L1 | L2`)
 * - Credentials live ONLY inside Hub-side tool handlers — never inside NodeAgent or Agent child env
 * - Enforces ONLY the 3 non-bypassable Hub-side redlines even under `full_access`:
 *   1. `nous_channel_send` (`access: "confirm"`, `allowSessionCache: false`)
 *   2. CUA personal `protectedDevices`, credential/password-manager app denylists, and Browser upload credential denylist
 *   3. Explicit Hub Lifecycle Guard Hooks (`before_tool_call`, monotonic narrowing on Hub MCP calls only — NOT local shell)
 * - Uses a lightweight in-memory per-session `Set<string>` cache for cacheable `allow_session` confirmations (cleared on session close/restart)
 */
export class ControlledToolGateway {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly pendingApprovals = new Map<string, PendingHubApproval>();
  private readonly sessionAllowedL2 = new Set<string>();
  private readonly cachedSessionTokens = new Map<string, { token: string; exp: number }>();
  private readonly mcpSessionReadiness = new Map<string, McpSessionReadinessState>();
  private readonly unsubscribeBus: () => void;
  private hooks: HubHookRegistry | null = null;

  constructor(
    private readonly orchestrator: CoreOrchestrator,
    private readonly eventBus: CoreEventBus,
    private readonly hmacSecret: string,
    private readonly approvalTimeoutMs = 300_000,
    hooks?: HubHookRegistry,
  ) {
    this.hooks = hooks ?? null;
    this.unsubscribeBus = this.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_res") {
        const p = evt.payload as { approvalId?: string; decision?: ApprovalDecision };
        if (p.approvalId && p.decision) {
          this.settlePendingApproval(p.approvalId, p.decision);
        }
      } else if (
        evt.kind === "cancelled" ||
        evt.kind === "rollback" ||
        (evt.kind === "job_state" && (evt.payload as { state?: string } | undefined)?.state === "cancelled")
      ) {
        for (const pending of this.pendingApprovals.values()) {
          if (pending.sessionId === evt.sessionId) {
            this.settlePendingApproval(pending.approvalId, "reject");
          }
        }
      }
    });
  }

  public setHookRegistry(hooks: HubHookRegistry | null): void {
    this.hooks = hooks;
  }

  public dispose(): void {
    this.unsubscribeBus();
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve("reject");
    }
    this.pendingApprovals.clear();
    this.sessionAllowedL2.clear();
    this.cachedSessionTokens.clear();
    this.mcpSessionReadiness.clear();
  }

  /**
   * Releases per-session cached in-memory `allow_session` entries, MCP readiness state, and rejects
   * any pending Hub approvals belonging to a deleted or closed session.
   */
  public clearSessionState(sessionId: string): void {
    if (!sessionId) return;
    this.mcpSessionReadiness.delete(sessionId);
    this.cachedSessionTokens.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of [...this.sessionAllowedL2]) {
      if (key.startsWith(prefix)) {
        this.sessionAllowedL2.delete(key);
      }
    }
    for (const pending of [...this.pendingApprovals.values()]) {
      if (pending.sessionId === sessionId) {
        this.settlePendingApproval(pending.approvalId, "reject");
      }
    }
  }

  public registerTool(
    spec: ControlledToolSpecInput,
    handler: ControlledToolHandler,
    summarize?: (args: Record<string, unknown>) => ControlledToolSummary,
    opts?: { resolveLevel?: ControlledToolLevelResolver },
  ): void {
    const resolved = resolveControlledToolAccessAndLevel(spec);
    const normalizedSpec: ControlledToolSpec = {
      ...spec,
      access: resolved.access,
      level: resolved.level,
      group: spec.group ?? "core",
    };
    this.tools.set(normalizedSpec.name, {
      spec: normalizedSpec,
      handler,
      summarize,
      resolveLevel: opts?.resolveLevel,
    });
  }

  public listTools(): ControlledToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec);
  }

  /**
   * Resolves the static standard-group allowlist for a Bot:
   * - When `bot.toolGroups` is non-empty, returns the configured non-opt-in groups plus `"core"`
   *   (always retained so knowledge/memory/session status tools never break).
   * - When `bot.toolGroups` is empty or undefined, returns `null` (backward-compatible default:
   *   all 10 standard groups enabled).
   */
  private resolveBotAllowedStandardGroups(
    bot: BotRecord | null | undefined,
  ): Set<McpToolGroup> | null {
    const configured = bot?.toolGroups;
    if (!Array.isArray(configured) || configured.length === 0) {
      return null;
    }
    const allowed = new Set<McpToolGroup>(["core"]);
    for (const grp of configured) {
      if (!isOptInMcpToolGroup(grp)) {
        allowed.add(grp);
      }
    }
    return allowed;
  }

  /**
   * Returns the cache-safe, deterministically ASCII-sorted MCP tool list for `sessionId`:
   * - When `bot.toolGroups` is explicitly configured (non-empty), restricts standard groups to
   *   `bot.toolGroups` plus `"core"` (always retained). Because `bot.toolGroups` is static per Bot,
   *   this preserves 100% LLM Prompt Prefix KV Cache stability across turns.
   * - When `bot.toolGroups` is empty or undefined, all 10 standard MCP groups are exposed by default.
   * - Toggling `read_only` on an Owner session NEVER mutates `listToolsForSession()` (and legacy
   *   `sessions.effective_tool_groups_json` is still ignored for the 10 standard groups).
   * - Write tools (`L1`/`L2`) are filtered out ONLY for permanently-locked non-owner guest
   *   sessions (`isNonOwnerLockedSession`).
   * - Opt-in privileged groups (`lifecycle`) require `bot.allowLifecycleTools === true`
   *   (or backward-compat `bot.toolGroups?.includes("lifecycle")`).
   */
  public listToolsForSession(sessionId: string): ControlledToolSpec[] {
    const sess = this.orchestrator.getSession(sessionId);
    if (!sess) return [];
    const isNonOwnerLocked = this.orchestrator.isNonOwnerLockedSession(sessionId);
    const bot = this.orchestrator.getBot(sess.botId);
    const allowedStandardGroups = this.resolveBotAllowedStandardGroups(bot);
    const allowLifecycle = Boolean(
      bot?.allowLifecycleTools === true ||
        bot?.toolGroups?.includes("lifecycle") ||
        sess.effectiveToolGroups?.includes("lifecycle"),
    );

    const visible: ControlledToolSpec[] = [];
    for (const { spec } of this.tools.values()) {
      const toolGroup: McpToolGroup = spec.group ?? "core";
      if (isOptInMcpToolGroup(toolGroup)) {
        if (!allowLifecycle) continue;
      } else if (allowedStandardGroups && !allowedStandardGroups.has(toolGroup)) {
        continue;
      }
      if (isNonOwnerLocked && PERM_RANK[spec.level] > 0) {
        continue;
      }
      visible.push(spec);
    }
    visible.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return visible;
  }

  public isPendingHubApproval(approvalId: string): boolean {
    return this.pendingApprovals.has(approvalId);
  }

  public signSessionToken(sessionId: string, ttlMs?: number): string {
    const now = Date.now();
    if (ttlMs === undefined) {
      const cached = this.cachedSessionTokens.get(sessionId);
      if (cached && cached.exp - now >= SESSION_TOKEN_ROTATE_MARGIN_MS) {
        return cached.token;
      }
      const exp = now + DEFAULT_SESSION_TOKEN_TTL_MS;
      const sig = createHmac("sha256", this.hmacSecret)
        .update(`mcp:${sessionId}:${exp}`)
        .digest("hex");
      const token = `${exp}.${sig}`;
      this.cachedSessionTokens.delete(sessionId);
      this.cachedSessionTokens.set(sessionId, { token, exp });
      while (this.cachedSessionTokens.size > MAX_CACHED_SESSION_TOKENS) {
        const oldest = this.cachedSessionTokens.keys().next().value;
        if (oldest === undefined) break;
        this.cachedSessionTokens.delete(oldest);
      }
      return token;
    }
    const exp = now + ttlMs;
    const sig = createHmac("sha256", this.hmacSecret)
      .update(`mcp:${sessionId}:${exp}`)
      .digest("hex");
    return `${exp}.${sig}`;
  }

  public verifySessionToken(sessionId: string, token: string): boolean {
    const [expStr, sigHex] = token.split(".");
    if (!expStr || !sigHex) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp) return false;
    const expected = createHmac("sha256", this.hmacSecret)
      .update(`mcp:${sessionId}:${exp}`)
      .digest("hex");
    const a = Buffer.from(sigHex);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  public async invokeTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    result?: unknown;
    extraContent?: readonly McpToolContentBlock[];
    error?: string;
    approvalId?: string;
  }> {
    const registered = this.tools.get(toolName);
    if (!registered) {
      return { ok: false, error: `UNKNOWN_TOOL: ${toolName}` };
    }

    const sess = this.orchestrator.getSession(sessionId);
    if (!sess) {
      return { ok: false, error: `SESSION_NOT_FOUND: ${sessionId}` };
    }

    const sessionPerm = this.orchestrator.getSessionEffectivePermission(sessionId);
    const resolverCtx: ControlledToolContext = {
      sessionId,
      botId: sess.botId,
      permissionLevel: sessionPerm,
      isReadOnlyL0: sessionPerm === "L0",
    };

    // Hard L0 ceiling (e.g., non-owner group messages) CANNOT invoke base L1 or L2 tools
    if (sessionPerm === "L0" && PERM_RANK[registered.spec.level] > 0) {
      return {
        ok: false,
        error: `FORBIDDEN_BY_L0_POLICY: Tool "${toolName}" (${registered.spec.level}) is blocked in L0 read-only session`,
      };
    }

    // Opt-in privileged groups (`lifecycle`) require explicit `allowLifecycleTools` opt-in;
    // standard groups honor static per-Bot `bot.toolGroups` (always retaining `"core"`), while
    // ignoring legacy frozen `effective_tool_groups_json` for the 10 standard groups.
    const bot = this.orchestrator.getBot(sess.botId);
    const toolGroup: McpToolGroup = registered.spec.group ?? "core";
    if (isOptInMcpToolGroup(toolGroup)) {
      const allowLifecycle = Boolean(
        bot?.allowLifecycleTools === true ||
          bot?.toolGroups?.includes("lifecycle") ||
          sess.effectiveToolGroups?.includes("lifecycle"),
      );
      if (!allowLifecycle) {
        return {
          ok: false,
          error: `TOOL_NOT_ENABLED_FOR_SESSION: Tool "${toolName}" (group "${toolGroup}") is not enabled for session "${sessionId}"`,
        };
      }
    } else {
      const allowedStandardGroups = this.resolveBotAllowedStandardGroups(bot);
      if (allowedStandardGroups && !allowedStandardGroups.has(toolGroup)) {
        return {
          ok: false,
          error: `TOOL_GROUP_DISABLED: Tool "${toolName}" (group "${toolGroup}") is disabled for bot "${sess.botId}"`,
        };
      }
    }

    let effectiveLevel: PermissionLevel = registered.spec.level;
    let approvalScopeKey: string | undefined;
    let denyAllowSession = registered.spec.allowSessionCache === false;
    let resolvedSummary: string | undefined;
    let resolvedMatchedRule: string | undefined;
    let resolvedImpliedByRules: string[] | undefined;

    if (registered.resolveLevel) {
      try {
        const resolved = await registered.resolveLevel(args, resolverCtx);
        const resolvedLevel: PermissionLevel =
          typeof resolved === "string"
            ? resolved === "read" || resolved === "write" || resolved === "confirm"
              ? resolveControlledToolAccessAndLevel({ access: resolved }).level
              : resolved
            : resolveControlledToolAccessAndLevel({
                access: resolved.access,
                level: resolved.level ?? effectiveLevel,
              }).level;
        if (PERM_RANK[resolvedLevel] > PERM_RANK[effectiveLevel]) {
          effectiveLevel = resolvedLevel;
        }
        if (typeof resolved !== "string") {
          if (typeof resolved.approvalScopeKey === "string" && resolved.approvalScopeKey.trim().length > 0) {
            approvalScopeKey = resolved.approvalScopeKey.trim();
          }
          if (resolved.denyAllowSession === true || resolved.allowSessionCache === false) {
            denyAllowSession = true;
          }
          if (typeof resolved.summary === "string" && resolved.summary.trim().length > 0) {
            resolvedSummary = resolved.summary.trim();
          }
          if (typeof resolved.matchedRule === "string" && resolved.matchedRule.trim().length > 0) {
            resolvedMatchedRule = resolved.matchedRule.trim();
          }
          if (Array.isArray(resolved.impliedByRules) && resolved.impliedByRules.length > 0) {
            resolvedImpliedByRules = resolved.impliedByRules
              .map((r) => r.trim())
              .filter(Boolean);
          }
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // Hard L0 ceiling (e.g., non-owner group messages) CANNOT invoke L1 or L2 tools
    if (sessionPerm === "L0" && PERM_RANK[effectiveLevel] > 0) {
      return {
        ok: false,
        error: `FORBIDDEN_BY_L0_POLICY: Tool "${toolName}" (${effectiveLevel}) is blocked in L0 read-only session`,
      };
    }

    const toolStartedAt = Date.now();
    let hookEscalationReason: string | undefined;
    let hookEscalationId: string | undefined;

    // Hub Lifecycle Guard hooks (`before_tool_call`):
    // Strictly monotonic security narrowing ONLY — can deny or escalate L0/L1 -> L2,
    // NEVER downgrade L2 -> L1 or bypass L0 read-only ceiling!
    if (this.hooks) {
      const guardResult = await this.hooks.evaluateGuard("before_tool_call", {
        sessionId,
        botId: sess.botId,
        toolName,
        args,
        currentLevel: effectiveLevel,
        sessionPermission: sessionPerm,
      });
      if (guardResult.decision === "deny") {
        const denyError = `HOOK_DENIED: ${guardResult.reason ?? `Blocked by guard hook "${guardResult.hookId ?? "unknown"}"`}`;
        this.hooks.dispatchObserver("after_tool_call", {
          sessionId,
          botId: sess.botId,
          toolName,
          payload: {
            ok: false,
            error: denyError,
            blockedByHook: guardResult.hookId ?? null,
            durationMs: Math.max(0, Date.now() - toolStartedAt),
          },
        });
        return { ok: false, error: denyError };
      }
      if (guardResult.decision === "escalate_l2") {
        if (PERM_RANK["L2"] > PERM_RANK[effectiveLevel]) {
          effectiveLevel = "L2";
        }
        denyAllowSession = true;
        hookEscalationId = guardResult.hookId;
        hookEscalationReason =
          guardResult.reason ?? `Escalated to L2 by guard hook "${guardResult.hookId ?? "unknown"}"`;
      }
      // Note: `allow` NEVER lowers `effectiveLevel` or overrides `L0` ceiling!
    }

    // Re-enforce hard L0 ceiling AFTER guard hooks (e.g. if guard escalated an L0 tool to L2)
    if (sessionPerm === "L0" && PERM_RANK[effectiveLevel] > 0) {
      return {
        ok: false,
        error: `FORBIDDEN_BY_L0_POLICY: Tool "${toolName}" (${effectiveLevel}) is blocked in L0 read-only session`,
      };
    }

    let approvalId: string | undefined;

    if (effectiveLevel === "L2") {
      const scopeKey = approvalScopeKey ?? "*";
      const defaultMatchedRule = hookEscalationId
        ? `hub_hook:${hookEscalationId}`
        : resolvedMatchedRule
          ? resolvedMatchedRule
          : approvalScopeKey
            ? `hub_tool:${toolName}:${approvalScopeKey}`
            : `hub_tool:${toolName}`;
      const baseDetails: ControlledToolSummary = registered.summarize?.(args) ?? {
        summary: `Execute Hub-controlled L2 tool ${toolName}`,
        commandPreview: redactSecrets(JSON.stringify(args)).slice(0, 400),
        matchedRule: defaultMatchedRule,
      };
      const mergedSummary = hookEscalationReason
        ? `${resolvedSummary ?? baseDetails.summary} (${hookEscalationReason})`
        : (resolvedSummary ?? baseDetails.summary);
      const details: ControlledToolSummary = {
        ...baseDetails,
        summary: mergedSummary,
        ...(hookEscalationId
          ? { matchedRule: `hub_hook:${hookEscalationId}` }
          : resolvedMatchedRule
            ? { matchedRule: resolvedMatchedRule }
            : {}),
      };
      const matchedRule = details.matchedRule?.trim() || defaultMatchedRule;
      const sessionKey = resolvedMatchedRule
        ? `${sessionId}:${resolvedMatchedRule}:${scopeKey}`
        : `${sessionId}:${toolName}:${scopeKey}`;
      const baseToolRule = `hub_tool:${toolName}`;
      const isImmutableRedline =
        Boolean(hookEscalationId) ||
        isNonCacheableHubRedline(matchedRule) ||
        isNonCacheableHubRedline(baseToolRule) ||
        isNonCacheableHubRedline(toolName);
      const effectiveDenyAllowSession = denyAllowSession || isImmutableRedline;
      const riskTier: ApprovalRiskTier = effectiveDenyAllowSession ? "hard_l2" : "soft_l2";

      const hasInMemoryGrant =
        this.sessionAllowedL2.has(sessionKey) ||
        Boolean(
          resolvedImpliedByRules?.some((impliedRule) =>
            this.sessionAllowedL2.has(`${sessionId}:${impliedRule}:${scopeKey}`),
          ),
        );
      const hasPersistedGrant =
        !effectiveDenyAllowSession &&
        (this.orchestrator.hasMatchingApprovalGrant(sessionId, matchedRule, scopeKey) ||
          (Boolean(approvalScopeKey) &&
            baseToolRule !== matchedRule &&
            !isNonCacheableHubRedline(baseToolRule) &&
            this.orchestrator.hasMatchingApprovalGrant(sessionId, baseToolRule, scopeKey)) ||
          Boolean(
            resolvedImpliedByRules?.some((impliedRule) =>
              this.orchestrator.hasMatchingApprovalGrant(sessionId, impliedRule, scopeKey),
            ),
          ));
      const hasCachedGrant = !effectiveDenyAllowSession && (hasInMemoryGrant || hasPersistedGrant);

      if (!hasCachedGrant) {
        const safeSummary = redactSecrets(details.summary);
        const safeCommandPreview =
          typeof details.commandPreview === "string"
            ? redactSecrets(details.commandPreview).slice(0, 400)
            : undefined;
        const rawSnippet = details.matchedSnippet ?? details.commandPreview;
        const matchedSnippet =
          typeof rawSnippet === "string" && rawSnippet.trim().length > 0
            ? redactSecrets(rawSnippet.trim()).slice(0, 240)
            : undefined;
        const safeRawInput = redactUnknownPayload(args);

        const approvalResult = await this.requestDirectL2Approval({
          sessionId,
          toolName,
          summary: safeSummary,
          ...(safeCommandPreview !== undefined ? { commandPreview: safeCommandPreview } : {}),
          matchedRule,
          ...(matchedSnippet ? { matchedSnippet } : {}),
          denyAllowSession: effectiveDenyAllowSession,
          riskTier,
          rawInput: safeRawInput,
        });
        approvalId = approvalResult.approvalId;

        if (approvalResult.decision === "reject") {
          const rejectErr = `L2_APPROVAL_REJECTED: Owner rejected Hub-controlled tool "${toolName}"`;
          this.hooks?.dispatchObserver("after_tool_call", {
            sessionId,
            botId: sess.botId,
            toolName,
            payload: {
              ok: false,
              error: rejectErr,
              approvalId,
              durationMs: Math.max(0, Date.now() - toolStartedAt),
            },
          });
          return {
            ok: false,
            error: rejectErr,
            approvalId,
          };
        }
        if (
          (approvalResult.decision === "allow_session" ||
            approvalResult.decision === "allow_tree") &&
          !effectiveDenyAllowSession
        ) {
          this.sessionAllowedL2.add(sessionKey);
        }
      }
    }

    try {
      const rawResult = await registered.handler(args, {
        ...resolverCtx,
        approvalId,
      });
      this.hooks?.dispatchObserver("after_tool_call", {
        sessionId,
        botId: sess.botId,
        toolName,
        payload: {
          ok: true,
          approvalId,
          durationMs: Math.max(0, Date.now() - toolStartedAt),
        },
      });
      if (isMcpRichToolResult(rawResult)) {
        return {
          ok: true,
          result: rawResult.data,
          extraContent: rawResult.extraContent,
          approvalId,
        };
      }
      return { ok: true, result: rawResult, approvalId };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.hooks?.dispatchObserver("after_tool_call", {
        sessionId,
        botId: sess.botId,
        toolName,
        payload: {
          ok: false,
          error: errMsg,
          approvalId,
          durationMs: Math.max(0, Date.now() - toolStartedAt),
        },
      });
      return { ok: false, error: errMsg, approvalId };
    }
  }

  /**
   * Synchronously suspends execution via a Hub `approval_req` until the owner approves or rejects
   * (or the approval timeout fires). Used both by standard `invokeTool` L2 gating and by mid-execution
   * live Hard L2 escalations (e.g. Mobile CUA `POLICY_ESCALATION_REQUIRED` on sensitive app shift).
   */
  public async requestDirectL2Approval(params: {
    sessionId: string;
    toolName: string;
    summary: string;
    commandPreview?: string;
    matchedRule: string;
    matchedSnippet?: string;
    denyAllowSession: boolean;
    riskTier?: ApprovalRiskTier;
    rawInput?: unknown;
  }): Promise<{ approvalId: string; decision: ApprovalDecision }> {
    const sess = this.orchestrator.getSession(params.sessionId);
    if (!sess) {
      throw new Error(`SESSION_NOT_FOUND: ${params.sessionId}`);
    }
    const effectiveDeny = params.denyAllowSession || isNonCacheableHubRedline(params.matchedRule);
    const effectiveRiskTier: ApprovalRiskTier =
      effectiveDeny ? "hard_l2" : (params.riskTier ?? "soft_l2");
    const approvalId = `hub_appr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const safeSummary = redactSecrets(params.summary);
    const safeCommandPreview =
      typeof params.commandPreview === "string"
        ? redactSecrets(params.commandPreview).slice(0, 400)
        : undefined;
    const safeSnippet =
      typeof params.matchedSnippet === "string" && params.matchedSnippet.trim().length > 0
        ? redactSecrets(params.matchedSnippet.trim()).slice(0, 240)
        : undefined;
    const safeRawInput =
      params.rawInput !== undefined ? redactUnknownPayload(params.rawInput) : undefined;

    const decision = await new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(approvalId);
        try {
          this.orchestrator.resolveApproval({
            approvalId,
            sessionId: params.sessionId,
            decision: "reject",
            resolvedBy: "system:timeout",
            reason: "timeout",
            dispatchToNode: false,
          });
        } catch {
          // Session may already be closed/deleted
        }
        resolve("reject");
      }, this.approvalTimeoutMs);
      timer.unref?.();

      this.pendingApprovals.set(approvalId, {
        approvalId,
        sessionId: params.sessionId,
        resolve,
        timer,
      });

      const createdAt = Date.now();
      const activeRunId =
        this.orchestrator.getActiveJobRunId(params.sessionId) ?? `hub_tool_${approvalId}`;
      this.orchestrator.recordApprovalRequest({
        approvalId,
        sessionId: params.sessionId,
        runId: activeRunId,
        generation: sess.generation,
        source: "hub_controlled_tool",
        level: "L2",
        toolName: params.toolName,
        summary: safeSummary,
        ...(safeCommandPreview !== undefined ? { commandPreview: safeCommandPreview } : {}),
        matchedRule: params.matchedRule,
        ...(safeSnippet ? { matchedSnippet: safeSnippet } : {}),
        denyAllowSession: effectiveDeny,
        riskTier: effectiveRiskTier,
        ...(safeRawInput !== undefined ? { rawInput: safeRawInput } : {}),
        createdAt,
        expiresAt: createdAt + this.approvalTimeoutMs,
      });
    });

    return { approvalId, decision };
  }

  public getMcpSessionReadiness(
    sessionId: string,
    opts?: { sinceMs?: number },
  ): {
    sessionExists: boolean;
    initialized: boolean;
    toolsListed: boolean;
    toolCount: number;
    initializedAt: number | null;
    toolsListedAt: number | null;
  } {
    const sess = this.orchestrator.getSession(sessionId);
    const state = this.mcpSessionReadiness.get(sessionId);
    const availableCount = sess ? this.listToolsForSession(sessionId).length : 0;
    const sinceMs =
      typeof opts?.sinceMs === "number" && Number.isFinite(opts.sinceMs) && opts.sinceMs > 0
        ? Math.trunc(opts.sinceMs)
        : null;
    const initialized = Boolean(
      state?.initializedAt !== null &&
        state?.initializedAt !== undefined &&
        (sinceMs === null || state.initializedAt >= sinceMs),
    );
    const toolsListed = Boolean(
      state?.toolsListedAt !== null &&
        state?.toolsListedAt !== undefined &&
        (sinceMs === null || state.toolsListedAt >= sinceMs),
    );
    return {
      sessionExists: Boolean(sess),
      initialized,
      toolsListed,
      toolCount: toolsListed && state ? state.toolCount : availableCount,
      initializedAt: state?.initializedAt ?? null,
      toolsListedAt: state?.toolsListedAt ?? null,
    };
  }

  private touchMcpReadiness(sessionId: string): McpSessionReadinessState {
    let state = this.mcpSessionReadiness.get(sessionId);
    if (!state) {
      if (this.mcpSessionReadiness.size >= 1024) {
        const oldest = this.mcpSessionReadiness.keys().next().value;
        if (oldest !== undefined) this.mcpSessionReadiness.delete(oldest);
      }
      state = { initializedAt: null, toolsListedAt: null, toolCount: 0 };
      this.mcpSessionReadiness.set(sessionId, state);
    }
    return state;
  }

  /**
   * Standard MCP JSON-RPC 2.0 over HTTP dispatcher (`initialize`, `tools/list`, `tools/call`).
   */
  public async handleMcpJsonRpc(
    sessionId: string,
    body: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> },
  ): Promise<Record<string, unknown>> {
    const id = body.id ?? null;
    const method = body.method ?? "";

    if (method === "initialize") {
      const state = this.touchMcpReadiness(sessionId);
      state.initializedAt = Date.now();
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "nous-hub-mcp", version: "0.2.0" },
        },
      };
    }

    if (method === "ping" || method.startsWith("notifications/")) {
      if (method === "notifications/initialized") {
        const state = this.touchMcpReadiness(sessionId);
        state.initializedAt = Date.now();
      }
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      const sessionTools = this.listToolsForSession(sessionId);
      const state = this.touchMcpReadiness(sessionId);
      const now = Date.now();
      if (!state.initializedAt) state.initializedAt = now;
      state.toolsListedAt = now;
      state.toolCount = sessionTools.length;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: sessionTools.map((t) => ({
            name: t.name,
            description: `[${t.level}] ${t.description}`,
            inputSchema: t.inputSchema,
          })),
        },
      };
    }

    if (method === "tools/call") {
      const name = String(body.params?.name ?? "");
      const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
      const outcome = await this.invokeTool(sessionId, name, args);
      if (!outcome.ok) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: outcome.error ?? "Tool call failed" }],
          },
        };
      }
      const content: McpToolContentBlock[] = [
        {
          type: "text",
          text:
            typeof outcome.result === "string"
              ? outcome.result
              : JSON.stringify(outcome.result ?? { ok: true }),
        },
        ...(outcome.extraContent ?? []),
      ];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: false,
          content,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` },
    };
  }

  private settlePendingApproval(approvalId: string, decision: ApprovalDecision): void {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return;
    this.pendingApprovals.delete(approvalId);
    clearTimeout(pending.timer);
    pending.resolve(decision);
  }
}
