import {
  isSilentNoReplyMarkdown,
  StreamingEditController,
} from "@nous/channel-sdk";
import { isSilentNoReply } from "@nous/core-engine";
import type { OutboundResponse } from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  extractBindingChannelMeta,
  truncateToUtf8Bytes,
} from "../utils/http-helpers.js";

export const DEFAULT_CHANNEL_STREAMING_INITIAL_DELAY_MS = 1_500;
export const DEFAULT_CHANNEL_STREAMING_THROTTLE_MS = 800;
const DEFAULT_CHANNEL_STREAMING_STATE_TTL_MS = 10 * 60_000;
const DEFAULT_CHANNEL_STREAMING_MAX_ENTRIES = 500;
const MAX_STREAMING_PREVIEW_BYTES = 18_000;
const MAX_TRACKED_TOOL_STEPS = 5;

export interface ChannelStreamingBridgeOptions {
  /** Delay (ms) before emitting the initial progress card so instant replies avoid flicker (default 1500ms). */
  initialDelayMs?: number;
  /** Minimum interval (ms) between non-terminal streaming card edits per target (default 800ms). */
  throttleMs?: number;
  /** Idle TTL (ms) for StreamingEditController state eviction. */
  stateTtlMs?: number;
  /** Hard cap on tracked StreamingEditController entries. */
  maxEntries?: number;
}

interface ToolStepRecord {
  name: string;
  status: "running" | "done" | "error";
}

interface StreamingBindingTarget {
  key: string;
  bindingKey: string;
  channelId: string;
  conversationKey: string;
  threadKey?: string;
  channelMeta?: Record<string, unknown>;
  maxMessageBytes: number;
  messageId: string | null;
  creating: Promise<string | null> | null;
  initialTimer: ReturnType<typeof setTimeout> | null;
  createFailed: boolean;
}

interface ActiveStreamingTurn {
  sessionId: string;
  generation: number;
  text: string;
  toolSteps: ToolStepRecord[];
  statusNote: string | null;
  finalized: boolean;
  targets: Map<string, StreamingBindingTarget>;
}

interface StreamingEditDispatchPayload {
  channelId: string;
  response: OutboundResponse;
  signature: string;
}

function formatProgressMarkdown(turn: ActiveStreamingTurn, maxBytes: number): string {
  const safeByteBudget = Math.max(512, Math.min(maxBytes - 512, MAX_STREAMING_PREVIEW_BYTES));
  const sections: string[] = [];

  if (turn.toolSteps.length > 0) {
    const stepLines = turn.toolSteps.map((step) => {
      const icon = step.status === "done" ? "✓" : step.status === "error" ? "✗" : "⏳";
      return `${icon} \`${step.name}\``;
    });
    sections.push(stepLines.join(" · "));
  }

  if (turn.statusNote) {
    sections.push(`*${turn.statusNote}*`);
  }

  const trimmedText = turn.text.trim();
  if (trimmedText && !isSilentNoReply(trimmedText) && !isSilentNoReplyMarkdown(trimmedText)) {
    sections.push(trimmedText);
  } else if (sections.length === 0) {
    sections.push("⏳ Thinking...");
  }

  const combined = sections.join("\n\n");
  if (Buffer.byteLength(combined, "utf-8") <= safeByteBudget) {
    return combined;
  }
  const truncated = truncateToUtf8Bytes(combined, Math.max(256, safeByteBudget - 16)).trimEnd();
  return `${truncated}\n…`;
}

/**
 * Coordinates progressive channel card streaming for sessions bound to channels declaring
 * `capabilities.streamingEdit === true` (e.g. Feishu Card 2.0 `im.message.patch`):
 * - Waits `initialDelayMs` (default 1.5s) before posting the initial progress card so instant
 *   replies avoid unnecessary card churn or flicker.
 * - Coalesces live `tool_call` / `tool_result` / `text_delta` updates via `StreamingEditController`.
 * - Finalizes in-place (`editMessageId`, `isFinal: true`) on `assistant_final` / `error` / `cancelled`,
 *   recalling transient placeholders on `NO_REPLY` and falling back gracefully to a new message if patch fails.
 */
export class ChannelStreamingBridge {
  private initialDelayMs: number;
  private readonly controller: StreamingEditController<StreamingEditDispatchPayload>;
  private readonly activeTurns = new Map<string, ActiveStreamingTurn>();
  private readonly pendingFinalizations = new Set<Promise<void>>();

  constructor(
    private readonly ctx: HubContext,
    opts: ChannelStreamingBridgeOptions = {},
  ) {
    this.initialDelayMs = Math.max(
      0,
      Math.trunc(opts.initialDelayMs ?? DEFAULT_CHANNEL_STREAMING_INITIAL_DELAY_MS),
    );
    this.controller = new StreamingEditController<StreamingEditDispatchPayload>({
      throttleMs: opts.throttleMs ?? DEFAULT_CHANNEL_STREAMING_THROTTLE_MS,
      stateTtlMs: opts.stateTtlMs ?? DEFAULT_CHANNEL_STREAMING_STATE_TTL_MS,
      maxEntries: opts.maxEntries ?? DEFAULT_CHANNEL_STREAMING_MAX_ENTRIES,
      getSignature: (payload) => payload.signature,
      dispatch: async (_key, payload) => {
        await this.ctx.channels.send(payload.channelId, payload.response);
      },
    });
  }

  public setInitialDelayMs(ms: number): void {
    this.initialDelayMs = Math.max(0, Math.trunc(ms));
  }

  public get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  public async waitForPendingFinalizations(): Promise<void> {
    if (this.pendingFinalizations.size === 0) return;
    await Promise.allSettled([...this.pendingFinalizations]);
  }

  private ensureTurn(
    sessionId: string,
    generation: number,
    opts: { resetIfExisting?: boolean } = {},
  ): ActiveStreamingTurn | null {
    const sess = this.ctx.orchestrator.getSession(sessionId);
    if (sess?.edgeKind === "sidechat" || sess?.edgeKind === "room_lane") {
      return null;
    }

    const bindings = this.ctx.orchestrator.listChannelBindingsBySession(sessionId);
    if (bindings.length === 0) {
      return null;
    }

    const streamingBindings = bindings
      .map((b) => ({ binding: b, adapter: this.ctx.channels.getAdapter(b.channelId) }))
      .filter((item) => Boolean(item.adapter?.capabilities.streamingEdit));
    if (streamingBindings.length === 0) {
      return null;
    }

    let turn = this.activeTurns.get(sessionId);
    if (turn && (turn.finalized || opts.resetIfExisting || turn.generation !== generation)) {
      this.cancelTurnTimers(turn);
      this.activeTurns.delete(sessionId);
      turn = undefined;
    }

    if (!turn) {
      turn = {
        sessionId,
        generation,
        text: "",
        toolSteps: [],
        statusNote: null,
        finalized: false,
        targets: new Map(),
      };
      this.activeTurns.set(sessionId, turn);
    }

    for (const { binding: b, adapter } of streamingBindings) {
      const bindingKey = `${b.channelId}::${b.externalKey}`;
      if (turn.targets.has(bindingKey)) continue;
      const convKey = String(
        b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey,
      );
      const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
      const channelMeta = extractBindingChannelMeta(b.meta);
      const target: StreamingBindingTarget = {
        key: `${sessionId}::${bindingKey}`,
        bindingKey,
        channelId: b.channelId,
        conversationKey: convKey,
        threadKey,
        channelMeta,
        maxMessageBytes: adapter!.capabilities.maxMessageBytes,
        messageId: null,
        creating: null,
        initialTimer: null,
        createFailed: false,
      };
      turn.targets.set(bindingKey, target);

      if (this.initialDelayMs <= 0) {
        void this.ensureInitialCard(turn, target);
      } else {
        target.initialTimer = setTimeout(() => {
          target.initialTimer = null;
          if (!turn!.finalized && this.activeTurns.get(sessionId) === turn) {
            void this.ensureInitialCard(turn!, target);
          }
        }, this.initialDelayMs);
        target.initialTimer.unref?.();
      }
    }

    return turn;
  }

  private cancelTurnTimers(turn: ActiveStreamingTurn): void {
    for (const target of turn.targets.values()) {
      if (target.initialTimer) {
        clearTimeout(target.initialTimer);
        target.initialTimer = null;
      }
    }
  }

  private async ensureInitialCard(
    turn: ActiveStreamingTurn,
    target: StreamingBindingTarget,
  ): Promise<string | null> {
    if (turn.finalized || target.createFailed) return target.messageId;
    if (target.messageId) return target.messageId;
    if (target.creating) return target.creating;

    if (target.initialTimer) {
      clearTimeout(target.initialTimer);
      target.initialTimer = null;
    }

    const initialMarkdown = formatProgressMarkdown(turn, target.maxMessageBytes);
    let p: Promise<string | null> | null = null;
    p = (async (): Promise<string | null> => {
      try {
        const sent = await this.ctx.channels.send(target.channelId, {
          conversationKey: target.conversationKey,
          threadKey: target.threadKey,
          markdown: initialMarkdown,
          isFinal: false,
          ...(target.channelMeta ? { channelMeta: target.channelMeta } : {}),
        });
        const msgId = sent[0]?.externalMessageId;
        if (!msgId || msgId === "suppressed_no_reply") {
          target.createFailed = true;
          return null;
        }
        target.messageId = msgId;
        if (!turn.finalized) {
          const latestMarkdown = formatProgressMarkdown(turn, target.maxMessageBytes);
          if (latestMarkdown !== initialMarkdown) {
            this.enqueueTargetProgress(turn, target, latestMarkdown);
          }
        }
        return msgId;
      } catch {
        target.createFailed = true;
        return null;
      } finally {
        if (target.creating === p) {
          target.creating = null;
        }
      }
    })();

    target.creating = p;
    return p;
  }

  private enqueueTargetProgress(
    turn: ActiveStreamingTurn,
    target: StreamingBindingTarget,
    markdown: string,
  ): void {
    if (turn.finalized || !target.messageId) return;
    const response: OutboundResponse = {
      conversationKey: target.conversationKey,
      threadKey: target.threadKey,
      markdown,
      editMessageId: target.messageId,
      isFinal: false,
      ...(target.channelMeta ? { channelMeta: target.channelMeta } : {}),
    };
    void this.controller
      .enqueue(
        target.key,
        {
          channelId: target.channelId,
          response,
          signature: `progress:${target.messageId}:${markdown}`,
        },
        false,
      )
      .catch(() => undefined);
  }

  private scheduleProgressUpdates(turn: ActiveStreamingTurn): void {
    if (turn.finalized) return;
    for (const target of turn.targets.values()) {
      if (!target.messageId) continue;
      const md = formatProgressMarkdown(turn, target.maxMessageBytes);
      this.enqueueTargetProgress(turn, target, md);
    }
  }

  public onTurnStarted(sessionId: string, generation: number): void {
    this.ensureTurn(sessionId, generation, { resetIfExisting: true });
  }

  public onToolCall(sessionId: string, generation: number, toolName: string): void {
    const turn = this.ensureTurn(sessionId, generation);
    if (!turn || turn.finalized) return;
    const cleanName = toolName.trim().replace(/`/g, "'").slice(0, 64) || "tool";
    for (const step of turn.toolSteps) {
      if (step.status === "running") {
        step.status = "done";
      }
    }
    turn.toolSteps.push({ name: cleanName, status: "running" });
    while (turn.toolSteps.length > MAX_TRACKED_TOOL_STEPS) {
      turn.toolSteps.shift();
    }
    turn.statusNote = null;
    this.scheduleProgressUpdates(turn);
  }

  public onToolResult(sessionId: string, generation: number, isError: boolean): void {
    const turn = this.activeTurns.get(sessionId);
    if (!turn || turn.finalized || turn.generation !== generation) return;
    for (let i = turn.toolSteps.length - 1; i >= 0; i -= 1) {
      if (turn.toolSteps[i]!.status === "running") {
        turn.toolSteps[i]!.status = isError ? "error" : "done";
        break;
      }
    }
    this.scheduleProgressUpdates(turn);
  }

  public onTextDelta(sessionId: string, generation: number, deltaText: string): void {
    if (!deltaText) return;
    const turn = this.ensureTurn(sessionId, generation);
    if (!turn || turn.finalized) return;
    const currentBytes = Buffer.byteLength(turn.text, "utf-8");
    if (currentBytes < MAX_STREAMING_PREVIEW_BYTES) {
      const combined = turn.text + deltaText;
      turn.text =
        Buffer.byteLength(combined, "utf-8") <= MAX_STREAMING_PREVIEW_BYTES
          ? combined
          : truncateToUtf8Bytes(combined, MAX_STREAMING_PREVIEW_BYTES);
    }
    turn.statusNote = null;
    this.scheduleProgressUpdates(turn);
  }

  public onThinkingDelta(sessionId: string, generation: number): void {
    this.ensureTurn(sessionId, generation);
  }

  public onWaitingExternal(sessionId: string, note: string): void {
    const turn = this.activeTurns.get(sessionId);
    if (!turn || turn.finalized) return;
    turn.statusNote = note;
    this.scheduleProgressUpdates(turn);
  }

  /**
   * Finalizes any active progressive streaming cards for `sessionId`.
   *
   * Returns the set of `bindingKey` (`${channelId}::${externalKey}`) values whose terminal delivery
   * is handled in-place by the streaming bridge (including `NO_REPLY` recall). Bindings NOT in the
   * returned set had no streaming card created yet (e.g. instant reply before `initialDelayMs` or
   * non-streaming channel) and should proceed through the standard outbox `enqueueChannelOutbound` path.
   */
  public finalizeTurn(params: {
    sessionId: string;
    generation: number;
    kind: "assistant_final" | "error" | "cancelled";
    finalText?: string;
    errorMessage?: string;
  }): Set<string> {
    const handledBindingKeys = new Set<string>();
    const turn = this.activeTurns.get(params.sessionId);
    if (!turn) {
      return handledBindingKeys;
    }

    turn.finalized = true;
    this.cancelTurnTimers(turn);
    this.activeTurns.delete(params.sessionId);

    const activeTargets: StreamingBindingTarget[] = [];
    for (const target of turn.targets.values()) {
      if (target.messageId || target.creating) {
        handledBindingKeys.add(target.bindingKey);
        activeTargets.push(target);
      }
    }

    if (activeTargets.length === 0) {
      return handledBindingKeys;
    }

    const isNoReplyFinal =
      params.kind === "assistant_final" &&
      (!params.finalText?.trim() ||
        isSilentNoReply(params.finalText) ||
        isSilentNoReplyMarkdown(params.finalText));

    const terminalMarkdown =
      params.kind === "assistant_final"
        ? (params.finalText ?? "")
        : params.kind === "error"
          ? `⚠️ Turn failed: ${params.errorMessage ?? "Turn failed"}`
          : "⏹️ Turn cancelled.";

    const task = (async () => {
      for (const target of activeTargets) {
        let messageId = target.messageId;
        if (!messageId && target.creating) {
          messageId = await target.creating.catch(() => null);
        }

        if (isNoReplyFinal) {
          if (messageId) {
            // Cancel/flush any pending non-terminal patch before recalling so stale edits don't race
            await this.controller.flush(target.key).catch(() => undefined);
            await this.ctx.channels.recall(target.channelId, messageId).catch(() => undefined);
          }
          continue;
        }

        if (messageId) {
          const finalResponse: OutboundResponse = {
            conversationKey: target.conversationKey,
            threadKey: target.threadKey,
            markdown: terminalMarkdown,
            editMessageId: messageId,
            isFinal: true,
            ...(target.channelMeta ? { channelMeta: target.channelMeta } : {}),
          };
          try {
            await this.controller.enqueue(
              target.key,
              {
                channelId: target.channelId,
                response: finalResponse,
                signature: `final:${messageId}:${terminalMarkdown}`,
              },
              true,
            );
            continue;
          } catch {
            // Patch failed -> gracefully fall back to delivering a new message without editMessageId
          }
        }

        if (params.kind !== "cancelled") {
          try {
            this.ctx.orchestrator.enqueueChannelOutbound(
              params.sessionId,
              target.channelId,
              params.generation,
              {
                conversationKey: target.conversationKey,
                threadKey: target.threadKey,
                markdown: terminalMarkdown,
                isFinal: true,
                ...(target.channelMeta ? { channelMeta: target.channelMeta } : {}),
              },
            );
          } catch {
            // Best-effort fallback if session was already closed
          }
        }
      }
    })();

    this.pendingFinalizations.add(task);
    void task.finally(() => {
      this.pendingFinalizations.delete(task);
    });

    return handledBindingKeys;
  }

  public clearSession(sessionId: string): void {
    const turn = this.activeTurns.get(sessionId);
    if (!turn) return;
    turn.finalized = true;
    this.cancelTurnTimers(turn);
    this.activeTurns.delete(sessionId);
  }

  public async stop(): Promise<void> {
    for (const turn of this.activeTurns.values()) {
      turn.finalized = true;
      this.cancelTurnTimers(turn);
    }
    this.activeTurns.clear();
    await this.waitForPendingFinalizations();
    await this.controller.stop();
  }
}
