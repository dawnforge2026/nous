import {
  ChannelCapabilitiesSchema,
  InboundEnvelopeSchema,
  OutboundResponseSchema,
  type ApprovalDecision,
  type ApprovalRequest,
  type InboundAttachment,
  type InboundEnvelope,
  type OutboundResponse,
  type PermissionLevel,
  type SkillDraft,
} from "@nous/protocol";
import { adaptOutboundForCapabilities } from "./degradation.js";
import type { ChannelAdapter } from "./types.js";

export type NonOwnerPolicyMode = "ignore" | "read_only_l0";

export interface ChannelGatewayHandlers {
  /**
   * Returns `true` if `(channelId, idempotencyKey)` was already processed (duplicate),
   * or atomically records it and returns `false` if this is the first delivery.
   */
  claimIdempotency(channelId: string, idempotencyKey: string): boolean;
  resolveOrCreateSession(params: {
    channelId: string;
    externalKey: string;
    conversationKey: string;
    threadKey?: string;
    envelope: InboundEnvelope;
  }): Promise<{ sessionId: string; cwd: string }>;
  submitTurn(params: {
    callerId: string;
    requestId: string;
    sessionId: string;
    cwd: string;
    userPrompt: string;
    attachments: InboundAttachment[];
    permissionLevel: PermissionLevel;
  }): Promise<void>;
  resolveApproval(params: {
    approvalId: string;
    sessionId: string;
    decision: ApprovalDecision;
    resolvedBy: string;
  }): Promise<void>;
  reviewSkillDraft(params: {
    draftId: string;
    approve: boolean;
    reviewedBy: string;
  }): Promise<{ status: string; commitOid?: string; error?: string }>;
  cancelSession(sessionId: string, reason: string): Promise<void>;
}

export interface InboundHandlingOutcome {
  status:
    | "duplicate_ignored"
    | "non_owner_ignored"
    | "non_owner_action_blocked"
    | "action_handled"
    | "turn_submitted";
  sessionId?: string;
  permissionLevel?: PermissionLevel;
}

export function buildExternalSessionKey(conversationKey: string, threadKey?: string): string {
  return threadKey ? `${conversationKey}::${threadKey}` : conversationKey;
}

export function buildApprovalCard(
  conversationKey: string,
  req: ApprovalRequest,
  threadKey?: string,
): OutboundResponse {
  const preview = req.commandPreview ? `\n\`\`\`\n${req.commandPreview}\n\`\`\`` : "";
  return {
    conversationKey,
    threadKey,
    markdown: [
      `### L2 Approval Required · \`${req.toolName}\``,
      `- **Session**: \`${req.sessionId}\``,
      `- **Source**: \`${req.source}\``,
      `- **Summary**: ${req.summary}`,
      preview,
    ]
      .filter(Boolean)
      .join("\n"),
    actions: [
      {
        id: `approve_once:${req.approvalId}`,
        label: "Allow Once",
        style: "primary",
        payload: {
          kind: "approval",
          approvalId: req.approvalId,
          sessionId: req.sessionId,
          decision: "allow_once",
        },
      },
      {
        id: `approve_session:${req.approvalId}`,
        label: "Allow Session",
        style: "default",
        payload: {
          kind: "approval",
          approvalId: req.approvalId,
          sessionId: req.sessionId,
          decision: "allow_session",
        },
      },
      {
        id: `reject:${req.approvalId}`,
        label: "Reject",
        style: "danger",
        payload: {
          kind: "approval",
          approvalId: req.approvalId,
          sessionId: req.sessionId,
          decision: "reject",
        },
      },
    ],
  };
}

export function buildSkillDraftCard(
  conversationKey: string,
  draft: SkillDraft,
  threadKey?: string,
): OutboundResponse {
  return {
    conversationKey,
    threadKey,
    markdown: [
      `### Knowledge Proposal (\`${draft.kind}\`) · \`${draft.title}\``,
      `- **Draft ID**: \`${draft.id}\``,
      `- **Source Session**: \`${draft.sourceSession}\``,
      "",
      "```markdown",
      draft.contentMd.trim().slice(0, 1500),
      "```",
    ].join("\n"),
    actions: [
      {
        id: `draft_approve:${draft.id}`,
        label: "Approve & Commit",
        style: "primary",
        payload: {
          kind: "skill_draft",
          action: "approve",
          draftId: draft.id,
        },
      },
      {
        id: `draft_reject:${draft.id}`,
        label: "Reject",
        style: "danger",
        payload: {
          kind: "skill_draft",
          action: "reject",
          draftId: draft.id,
        },
      },
    ],
  };
}

/**
 * Platform-agnostic Channel Gateway:
 * - Zero `if (platform === ...)` branching anywhere in core!
 * - Enforces hard `isOwner` security boundary (non-owner locked to L0 or ignored, never allowed actions)
 * - Deduplicates inbound `idempotencyKey` (`message_id`) via Hub receipts
 * - Negotiates outbound capabilities (lossless code-block splitting + button degradation)
 */
export class ChannelGateway {
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly nonOwnerMode: NonOwnerPolicyMode;

  constructor(
    private readonly handlers: ChannelGatewayHandlers,
    opts: { nonOwnerMode?: NonOwnerPolicyMode } = {},
  ) {
    this.nonOwnerMode = opts.nonOwnerMode ?? "ignore";
  }

  public register(adapter: ChannelAdapter): void {
    ChannelCapabilitiesSchema.parse(adapter.capabilities);
    this.adapters.set(adapter.id, adapter);
  }

  public getAdapter(channelId: string): ChannelAdapter | undefined {
    return this.adapters.get(channelId);
  }

  public listAdapters(): ChannelAdapter[] {
    return [...this.adapters.values()];
  }

  public async startAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.start(async (env) => {
        await this.handleInbound(env);
      });
    }
  }

  public async stopAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }
  }

  public async handleInbound(rawEnv: InboundEnvelope): Promise<InboundHandlingOutcome> {
    const env = InboundEnvelopeSchema.parse(rawEnv);

    // 1. Strict idempotency dedupe by platform message_id / callback_id
    if (this.handlers.claimIdempotency(env.channelId, env.idempotencyKey)) {
      return { status: "duplicate_ignored" };
    }

    const externalKey = buildExternalSessionKey(env.conversationKey, env.threadKey);

    // 2. Hard isOwner security gate for interactive callbacks & privileged slash commands
    if (env.actionCallback) {
      if (!env.sender.isOwner) {
        return { status: "non_owner_action_blocked" };
      }
      await this.dispatchAction(env, env.actionCallback.payload);
      return { status: "action_handled" };
    }

    const parsedCmd = this.parseTextSlashCommand(env.text);
    if (parsedCmd) {
      if (!env.sender.isOwner) {
        return { status: "non_owner_action_blocked" };
      }
      if (parsedCmd.kind === "cancel") {
        const { sessionId } = await this.handlers.resolveOrCreateSession({
          channelId: env.channelId,
          externalKey,
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          envelope: env,
        });
        await this.handlers.cancelSession(sessionId, `cancelled_by_${env.sender.id}`);
        return { status: "action_handled", sessionId };
      }
      await this.dispatchAction(env, parsedCmd);
      return { status: "action_handled" };
    }

    // 3. Hard isOwner gate for normal conversational messages
    if (!env.sender.isOwner) {
      if (this.nonOwnerMode === "ignore") {
        return { status: "non_owner_ignored" };
      }
      // nonOwnerMode === 'read_only_l0': strictly locked to L0 read-only context
      const { sessionId, cwd } = await this.handlers.resolveOrCreateSession({
        channelId: env.channelId,
        externalKey,
        conversationKey: env.conversationKey,
        threadKey: env.threadKey,
        envelope: env,
      });
      const prompt = this.formatInboundPrompt(env, true);
      await this.handlers.submitTurn({
        callerId: `channel:${env.channelId}`,
        requestId: env.idempotencyKey,
        sessionId,
        cwd,
        userPrompt: prompt,
        attachments: env.attachments,
        permissionLevel: "L0",
      });
      return { status: "turn_submitted", sessionId, permissionLevel: "L0" };
    }

    // 4. Owner message -> isolate per (conversationKey, threadKey) session at L1 default
    const { sessionId, cwd } = await this.handlers.resolveOrCreateSession({
      channelId: env.channelId,
      externalKey,
      conversationKey: env.conversationKey,
      threadKey: env.threadKey,
      envelope: env,
    });

    await this.handlers.submitTurn({
      callerId: `channel:${env.channelId}`,
      requestId: env.idempotencyKey,
      sessionId,
      cwd,
      userPrompt: this.formatInboundPrompt(env, false),
      attachments: env.attachments,
      permissionLevel: "L1",
    });
    return { status: "turn_submitted", sessionId, permissionLevel: "L1" };
  }

  /**
   * Sends an outbound response through the registered channel adapter with automatic
   * capability negotiation (code-block-aware lossless chunking + button degradation).
   */
  public async send(
    channelId: string,
    rawResponse: OutboundResponse,
  ): Promise<Array<{ externalMessageId: string }>> {
    const adapter = this.adapters.get(channelId);
    if (!adapter) {
      throw new Error(`Channel adapter "${channelId}" is not registered`);
    }
    const response = OutboundResponseSchema.parse(rawResponse);
    const chunks = adaptOutboundForCapabilities(response, adapter.capabilities);
    const sent: Array<{ externalMessageId: string }> = [];
    for (const chunk of chunks) {
      sent.push(await adapter.send(chunk));
    }
    return sent;
  }

  public async recall(channelId: string, externalMessageId: string): Promise<boolean> {
    const adapter = this.adapters.get(channelId);
    if (!adapter || !adapter.capabilities.recall || !adapter.recall) {
      return false;
    }
    await adapter.recall(externalMessageId);
    return true;
  }

  private formatInboundPrompt(env: InboundEnvelope, readOnlyNonOwner: boolean): string {
    const parts: string[] = [];
    if (readOnlyNonOwner) {
      parts.push(`[NON-OWNER READ-ONLY L0 CONTEXT from ${env.sender.name}]`);
    }
    if (env.quotedMessage) {
      parts.push(`> Quoted (${env.quotedMessage.senderName ?? "unknown"}): ${env.quotedMessage.text}`);
    }
    parts.push(env.text);
    if (env.attachments.length > 0) {
      const list = env.attachments
        .map((a) => `- [${a.kind}] artifactId=${a.artifactId} mime=${a.mime}${a.filename ? ` file=${a.filename}` : ""}`)
        .join("\n");
      parts.push(`\nAttachments (stored in Hub Artifact Store):\n${list}`);
    }
    return parts.join("\n");
  }

  private parseTextSlashCommand(text: string): Record<string, unknown> | null {
    const trimmed = text.trim();
    const approveMatch = /^\/approve\s+(\S+)(?:\s+(allow_once|allow_session))?(?:\s+(\S+))?$/i.exec(trimmed);
    if (approveMatch) {
      return {
        kind: "approval",
        approvalId: approveMatch[1],
        decision: (approveMatch[2] ?? "allow_once") as ApprovalDecision,
        sessionId: approveMatch[3],
      };
    }
    const rejectMatch = /^\/reject\s+(\S+)(?:\s+(\S+))?$/i.exec(trimmed);
    if (rejectMatch) {
      return {
        kind: "approval",
        approvalId: rejectMatch[1],
        decision: "reject" as ApprovalDecision,
        sessionId: rejectMatch[2],
      };
    }
    const draftMatch = /^\/draft\s+(approve|reject)\s+(\S+)$/i.exec(trimmed);
    if (draftMatch) {
      return {
        kind: "skill_draft",
        action: draftMatch[1]!.toLowerCase(),
        draftId: draftMatch[2],
      };
    }
    if (/^\/cancel\b/i.test(trimmed)) {
      return { kind: "cancel" };
    }
    return null;
  }

  private async dispatchAction(
    env: InboundEnvelope,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (payload.kind === "approval" && typeof payload.approvalId === "string") {
      let sessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
      if (!sessionId) {
        const bound = await this.handlers.resolveOrCreateSession({
          channelId: env.channelId,
          externalKey: buildExternalSessionKey(env.conversationKey, env.threadKey),
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          envelope: env,
        });
        sessionId = bound.sessionId;
      }
      const decision = (payload.decision as ApprovalDecision | undefined) ?? "reject";
      await this.handlers.resolveApproval({
        approvalId: payload.approvalId,
        sessionId,
        decision,
        resolvedBy: `${env.channelId}:${env.sender.id}`,
      });
      return;
    }

    if (payload.kind === "skill_draft" && typeof payload.draftId === "string") {
      const approve = payload.action === "approve";
      const res = await this.handlers.reviewSkillDraft({
        draftId: payload.draftId,
        approve,
        reviewedBy: `${env.channelId}:${env.sender.id}`,
      });

      if (this.adapters.has(env.channelId)) {
        const msg = approve
          ? res.error
            ? `Draft \`${payload.draftId}\` rejected by validator: ${res.error}`
            : `Draft \`${payload.draftId}\` approved & committed (\`${res.commitOid ?? "ok"}\`).`
          : `Draft \`${payload.draftId}\` rejected.`;
        await this.send(env.channelId, {
          conversationKey: env.conversationKey,
          threadKey: env.threadKey,
          markdown: msg,
          ...(env.channelMeta ? { channelMeta: env.channelMeta } : {}),
        });
      }
    }
  }
}
