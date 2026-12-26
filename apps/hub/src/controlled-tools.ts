import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CoreEventBus, CoreOrchestrator } from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  isOptInMcpToolGroup,
  type ApprovalDecision,
  type ControlledToolSpec,
  type McpToolGroup,
  type PermissionLevel,
} from "@nous/protocol";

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
  level: PermissionLevel;
  approvalScopeKey?: string;
  denyAllowSession?: boolean;
  summary?: string;
}

export type ControlledToolLevelResolver = (
  args: Record<string, unknown>,
  ctx: ControlledToolContext,
) =>
  | PermissionLevel
  | ControlledToolLevelDecision
  | Promise<PermissionLevel | ControlledToolLevelDecision>;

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

const PERM_RANK: Record<PermissionLevel, number> = { L0: 0, L1: 1, L2: 2 };

/**
 * Hub-side Credential-Isolated L2 Tool & MCP-over-ACP Gateway:
 * - Credentials live ONLY inside Hub-side tool handlers — never inside NodeAgent or Agent child env
 * - Enforces session permission ceiling (L0 non-owner sessions cannot call L1/L2 tools)
 * - Synchronously suspends every L2 call via `approval_req` until the Owner clicks Approve/Reject
 * - Speaks standard MCP JSON-RPC 2.0 over HTTP (`/mcp/v1/sessions/:sessionId`) with session-scoped HMAC tokens
 */
export class ControlledToolGateway {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly pendingApprovals = new Map<string, PendingHubApproval>();
  private readonly sessionAllowedL2 = new Set<string>();
  private readonly unsubscribeBus: () => void;

  constructor(
    private readonly orchestrator: CoreOrchestrator,
    private readonly eventBus: CoreEventBus,
    private readonly hmacSecret: string,
    private readonly approvalTimeoutMs = 300_000,
  ) {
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

  public dispose(): void {
    this.unsubscribeBus();
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve("reject");
    }
    this.pendingApprovals.clear();
    this.sessionAllowedL2.clear();
  }

  /**
   * Releases per-session cached L2 allow_session entries and rejects any pending Hub approvals
   * belonging to a deleted or closed session.
   */
  public clearSessionState(sessionId: string): void {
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
    spec: ControlledToolSpec,
    handler: ControlledToolHandler,
    summarize?: (args: Record<string, unknown>) => ControlledToolSummary,
    opts?: { resolveLevel?: ControlledToolLevelResolver },
  ): void {
    const normalizedSpec: ControlledToolSpec = {
      ...spec,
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
   * Returns the cache-safe, session-frozen, deterministically ASCII-sorted MCP tool list
   * for `sessionId` (intersecting frozen `effectiveToolGroups` with `L0` read-only filtering).
   */
  public listToolsForSession(sessionId: string): ControlledToolSpec[] {
    const sess = this.orchestrator.getSession(sessionId);
    if (!sess) return [];
    const isReadOnlyL0 = this.orchestrator.getSessionEffectivePermission(sessionId) === "L0";
    const allowedGroups: ReadonlySet<McpToolGroup> | null =
      sess.effectiveToolGroups !== null ? new Set(sess.effectiveToolGroups) : null;

    const visible: ControlledToolSpec[] = [];
    for (const { spec } of this.tools.values()) {
      const toolGroup: McpToolGroup = spec.group ?? "core";
      if (isOptInMcpToolGroup(toolGroup)) {
        if (allowedGroups === null || !allowedGroups.has(toolGroup)) {
          continue;
        }
      } else if (allowedGroups !== null && !allowedGroups.has(toolGroup)) {
        continue;
      }
      if (isReadOnlyL0 && PERM_RANK[spec.level] > 0) {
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

  public signSessionToken(sessionId: string, ttlMs = 3_600_000): string {
    const exp = Date.now() + ttlMs;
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
  ): Promise<{ ok: boolean; result?: unknown; error?: string; approvalId?: string }> {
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

    // Double defense: reject calls to tools outside the session's frozen effectiveToolGroups
    // (opt-in groups like `lifecycle` are NEVER enabled for legacy null sessions either!)
    const toolGroup: McpToolGroup = registered.spec.group ?? "core";
    if (
      isOptInMcpToolGroup(toolGroup)
        ? sess.effectiveToolGroups === null || !sess.effectiveToolGroups.includes(toolGroup)
        : sess.effectiveToolGroups !== null && !sess.effectiveToolGroups.includes(toolGroup)
    ) {
      return {
        ok: false,
        error: `TOOL_NOT_ENABLED_FOR_SESSION: Tool "${toolName}" (group "${toolGroup}") is not enabled for session "${sessionId}"`,
      };
    }

    let effectiveLevel: PermissionLevel = registered.spec.level;
    let approvalScopeKey: string | undefined;
    let denyAllowSession = false;
    let resolvedSummary: string | undefined;

    if (registered.resolveLevel) {
      try {
        const resolved = await registered.resolveLevel(args, resolverCtx);
        const resolvedLevel = typeof resolved === "string" ? resolved : resolved.level;
        if (PERM_RANK[resolvedLevel] > PERM_RANK[effectiveLevel]) {
          effectiveLevel = resolvedLevel;
        }
        if (typeof resolved !== "string") {
          if (typeof resolved.approvalScopeKey === "string" && resolved.approvalScopeKey.trim().length > 0) {
            approvalScopeKey = resolved.approvalScopeKey.trim();
          }
          if (resolved.denyAllowSession === true) {
            denyAllowSession = true;
          }
          if (typeof resolved.summary === "string" && resolved.summary.trim().length > 0) {
            resolvedSummary = resolved.summary.trim();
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

    let approvalId: string | undefined;

    if (effectiveLevel === "L2") {
      const scopeKey = approvalScopeKey ?? "*";
      const sessionKey = `${sessionId}:${toolName}:${scopeKey}`;
      if (denyAllowSession || !this.sessionAllowedL2.has(sessionKey)) {
        approvalId = `hub_appr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const defaultMatchedRule = approvalScopeKey
          ? `hub_tool:${toolName}:${approvalScopeKey}`
          : `hub_tool:${toolName}`;
        const baseDetails: ControlledToolSummary = registered.summarize?.(args) ?? {
          summary: `Execute Hub-controlled L2 tool ${toolName}`,
          commandPreview: redactSecrets(JSON.stringify(args)).slice(0, 400),
          matchedRule: defaultMatchedRule,
        };
        const details: ControlledToolSummary = resolvedSummary
          ? { ...baseDetails, summary: resolvedSummary }
          : baseDetails;
        const safeSummary = redactSecrets(details.summary);
        const safeCommandPreview =
          typeof details.commandPreview === "string"
            ? redactSecrets(details.commandPreview).slice(0, 400)
            : undefined;
        const matchedRule = details.matchedRule?.trim() || defaultMatchedRule;
        const rawSnippet = details.matchedSnippet ?? details.commandPreview;
        const matchedSnippet =
          typeof rawSnippet === "string" && rawSnippet.trim().length > 0
            ? redactSecrets(rawSnippet.trim()).slice(0, 240)
            : undefined;
        const safeRawInput = redactUnknownPayload(args);

        const decision = await new Promise<ApprovalDecision>((resolve) => {
          const timer = setTimeout(() => {
            this.pendingApprovals.delete(approvalId!);
            resolve("reject");
          }, this.approvalTimeoutMs);
          timer.unref?.();

          this.pendingApprovals.set(approvalId!, {
            approvalId: approvalId!,
            sessionId,
            resolve,
            timer,
          });

          this.orchestrator.recordApprovalRequest({
            approvalId: approvalId!,
            sessionId,
            runId: `hub_tool_${approvalId!}`,
            generation: sess.generation,
            source: "hub_controlled_tool",
            level: "L2",
            toolName,
            summary: safeSummary,
            ...(safeCommandPreview !== undefined ? { commandPreview: safeCommandPreview } : {}),
            matchedRule,
            ...(matchedSnippet ? { matchedSnippet } : {}),
            rawInput: safeRawInput,
            createdAt: Date.now(),
          });
        });

        if (decision === "reject") {
          return {
            ok: false,
            error: `L2_APPROVAL_REJECTED: Owner rejected Hub-controlled tool "${toolName}"`,
            approvalId,
          };
        }
        if (decision === "allow_session" && !denyAllowSession) {
          this.sessionAllowedL2.add(sessionKey);
        }
      }
    }

    try {
      const result = await registered.handler(args, {
        ...resolverCtx,
        approvalId,
      });
      return { ok: true, result, approvalId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), approvalId };
    }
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
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: this.listToolsForSession(sessionId).map((t) => ({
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
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: false,
          content: [
            {
              type: "text",
              text:
                typeof outcome.result === "string"
                  ? outcome.result
                  : JSON.stringify(outcome.result ?? { ok: true }),
            },
          ],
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
