import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChannelAdapter } from "@nous/channel-sdk";
import type {
  ChannelCapabilities,
  InboundEnvelope,
  OutboundResponse,
} from "@nous/protocol";
import { HubServer } from "./hub-server.js";

const STREAMING_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: true,
  richCards: true,
  interactiveButtons: true,
  threads: true,
  attachments: true,
  recall: true,
  maxMessageBytes: 24_000,
};

class MockStreamingChannelAdapter implements ChannelAdapter {
  public readonly id: string;
  public readonly platform = "feishu";
  public readonly capabilities: ChannelCapabilities;
  public readonly sent: Array<{ externalMessageId: string; res: OutboundResponse }> = [];
  public readonly patched: Array<{ externalMessageId: string; res: OutboundResponse }> = [];
  public readonly recalled: string[] = [];
  private onInbound?: (env: InboundEnvelope) => Promise<unknown>;
  private failPatch?: (res: OutboundResponse) => boolean;

  constructor(opts?: {
    id?: string;
    maxMessageBytes?: number;
    failPatch?: (res: OutboundResponse) => boolean;
  }) {
    this.id = opts?.id ?? "feishu";
    this.capabilities = {
      ...STREAMING_CAPABILITIES,
      ...(opts?.maxMessageBytes ? { maxMessageBytes: opts.maxMessageBytes } : {}),
    };
    this.failPatch = opts?.failPatch;
  }

  async start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void> {
    this.onInbound = onInbound;
  }

  async stop(): Promise<void> {
    this.onInbound = undefined;
  }

  async send(res: OutboundResponse): Promise<{ externalMessageId: string }> {
    if (res.editMessageId) {
      if (this.failPatch?.(res)) {
        throw new Error("Simulated patch failure");
      }
      this.patched.push({ externalMessageId: res.editMessageId, res });
      return { externalMessageId: res.editMessageId };
    }
    const id = `om_out_${this.sent.length + 1}`;
    this.sent.push({ externalMessageId: id, res });
    return { externalMessageId: id };
  }

  async recall(externalMessageId: string): Promise<void> {
    this.recalled.push(externalMessageId);
  }

  async emitInbound(env: InboundEnvelope): Promise<unknown> {
    if (!this.onInbound) throw new Error("Adapter not started");
    return await this.onInbound(env);
  }
}

let eventSeq = 1;
function emitDurableEvent(
  hub: HubServer,
  evt: {
    sessionId: string;
    turnIndex: number;
    generation: number;
    kind: string;
    payload: unknown;
    createdAt?: number;
  },
): void {
  const seq = eventSeq++;
  hub.eventBus.emitDurable({
    seq,
    eventId: `evt_test_${seq}`,
    sessionId: evt.sessionId,
    turnIndex: evt.turnIndex,
    generation: evt.generation,
    kind: evt.kind,
    payload: evt.payload,
    createdAt: evt.createdAt ?? Date.now(),
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Wave 1B Hub channel streaming, decision cards, and approval card patching", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  async function startHubWithAdapter(opts?: {
    initialDelayMs?: number;
    throttleMs?: number;
    maxMessageBytes?: number;
    failPatch?: (res: OutboundResponse) => boolean;
  }) {
    const dir = join(
      tmpdir(),
      `nous-ch-parity-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const token = "ch-parity-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 15,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      channelStreamingInitialDelayMs: opts?.initialDelayMs ?? 30,
      channelStreamingThrottleMs: opts?.throttleMs ?? 40,
    });

    const adapter = new MockStreamingChannelAdapter({
      id: "feishu",
      maxMessageBytes: opts?.maxMessageBytes,
      failPatch: opts?.failPatch,
    });
    hub.channels.register(adapter);

    const started = await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Node 1",
      platform: "linux",
      arch: "x64",
      status: "online",
      publicKey: "pub-node-1",
      allowedRoots: [dir],
      capabilities: {
        acpProviders: ["mock-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "ParityBot",
      defaultNodeId: "node-1",
      defaultProvider: "mock-acp",
      defaultModel: "mock-m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      entityKey: "feishu:oc_chat_1",
      source: "channel:feishu",
    });
    hub.orchestrator.upsertChannelBinding("feishu", "oc_chat_1", session.id, {
      conversationKey: "oc_chat_1",
    });

    return { hub, baseUrl: started.baseUrl, token, adapter, bot, session };
  }

  it("streams progressive tool_call/text_delta updates via editMessageId, avoids flicker on instant replies, handles NO_REPLY recall, error finalization, code-block splitting, and patch fallback", async () => {
    // 1. Instant reply before initialDelayMs avoids placeholder card creation
    const instantEnv = await startHubWithAdapter({ initialDelayMs: 500, throttleMs: 50 });
    emitDurableEvent(instantEnv.hub, {
      sessionId: instantEnv.session.id,
      turnIndex: 1,
      generation: 1,
      kind: "user_msg",
      payload: { text: "ping" },
    });
    emitDurableEvent(instantEnv.hub, {
      sessionId: instantEnv.session.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "pong" },
    });
    await waitFor(() => instantEnv.adapter.sent.length === 1);
    expect(instantEnv.adapter.patched).toHaveLength(0);
    expect(instantEnv.adapter.sent[0]!.res.markdown).toBe("pong");
    expect(instantEnv.adapter.sent[0]!.res.isFinal).toBe(true);

    // 2. Slow turn creates initial card after delay, coalesces tool_call + text_delta, and finalizes in-place
    const env = await startHubWithAdapter({ initialDelayMs: 20, throttleMs: 30 });
    const { hub, adapter, session } = env;

    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 1,
      generation: 1,
      kind: "user_msg",
      payload: { text: "Check repo status" },
    });

    await waitFor(() => adapter.sent.length === 1);
    const streamMsgId = adapter.sent[0]!.externalMessageId;
    expect(adapter.sent[0]!.res.isFinal).toBe(false);
    expect(adapter.sent[0]!.res.markdown).toContain("Thinking");

    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 1,
      generation: 1,
      kind: "tool_call",
      payload: { name: "git_status" },
    });
    hub.eventBus.emitDelta({
      sessionId: session.id,
      runId: "run_1",
      generation: 1,
      delta: { type: "text_delta", text: "Checking " },
      timestamp: Date.now(),
    });
    hub.eventBus.emitDelta({
      sessionId: session.id,
      runId: "run_1",
      generation: 1,
      delta: { type: "text_delta", text: "branch..." },
      timestamp: Date.now(),
    });

    await waitFor(() => adapter.patched.length >= 1);
    expect(adapter.patched[0]!.externalMessageId).toBe(streamMsgId);
    expect(adapter.patched[0]!.res.isFinal).toBe(false);
    expect(adapter.patched.at(-1)!.res.markdown).toContain("git_status");

    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "All clean on `main`." },
    });

    await waitFor(() =>
      adapter.patched.some(
        (p) =>
          p.externalMessageId === streamMsgId &&
          p.res.isFinal === true &&
          p.res.markdown === "All clean on `main`.",
      ),
    );
    expect(adapter.sent).toHaveLength(1);

    // 3. Error finalizes streaming card in-place
    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 2,
      generation: 1,
      kind: "user_msg",
      payload: { text: "Trigger error" },
    });
    await waitFor(() => adapter.sent.length === 2);
    const errMsgId = adapter.sent[1]!.externalMessageId;
    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 2,
      generation: 1,
      kind: "error",
      payload: { message: "Provider timeout" },
    });
    await waitFor(() =>
      adapter.patched.some(
        (p) =>
          p.externalMessageId === errMsgId &&
          p.res.isFinal === true &&
          p.res.markdown.includes("Provider timeout"),
      ),
    );

    // 4. NO_REPLY recalls transient placeholder cleanly without leaking NO_REPLY
    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 3,
      generation: 1,
      kind: "user_msg",
      payload: { text: "Silent ack" },
    });
    await waitFor(() => adapter.sent.length === 3);
    const noReplyMsgId = adapter.sent[2]!.externalMessageId;
    emitDurableEvent(hub, {
      sessionId: session.id,
      turnIndex: 3,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "NO_REPLY" },
    });
    await waitFor(() => adapter.recalled.includes(noReplyMsgId));
    expect(adapter.patched.some((p) => p.res.markdown.includes("NO_REPLY"))).toBe(false);

    // 5. Patch failure on finalization gracefully falls back to a fresh message
    const fallbackEnv = await startHubWithAdapter({
      initialDelayMs: 15,
      throttleMs: 20,
      failPatch: (res) => res.markdown.includes("Final fallback answer"),
    });
    emitDurableEvent(fallbackEnv.hub, {
      sessionId: fallbackEnv.session.id,
      turnIndex: 1,
      generation: 1,
      kind: "user_msg",
      payload: { text: "Hello" },
    });
    await waitFor(() => fallbackEnv.adapter.sent.length === 1);
    emitDurableEvent(fallbackEnv.hub, {
      sessionId: fallbackEnv.session.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: "Final fallback answer" },
    });
    await waitFor(() =>
      fallbackEnv.adapter.sent.some((c) => c.res.markdown === "Final fallback answer"),
    );

    // 6. Code-block splitting stays intact on oversized finalization (chunk 0 patches in-place, chunk 1+ sent new)
    const splitEnv = await startHubWithAdapter({
      initialDelayMs: 15,
      throttleMs: 20,
      maxMessageBytes: 180,
    });
    emitDurableEvent(splitEnv.hub, {
      sessionId: splitEnv.session.id,
      turnIndex: 1,
      generation: 1,
      kind: "user_msg",
      payload: { text: "Print code" },
    });
    await waitFor(() => splitEnv.adapter.sent.length === 1);
    const splitMsgId = splitEnv.adapter.sent[0]!.externalMessageId;
    const bigCode = `${"```ts\n"}${"const line = 'value-12345';\n".repeat(12)}${"```"}`;
    emitDurableEvent(splitEnv.hub, {
      sessionId: splitEnv.session.id,
      turnIndex: 1,
      generation: 1,
      kind: "assistant_final",
      payload: { finalText: bigCode },
    });
    await waitFor(
      () =>
        splitEnv.adapter.patched.some(
          (p) => p.externalMessageId === splitMsgId && p.res.isFinal === true,
        ) && splitEnv.adapter.sent.length >= 2,
    );
    const firstChunk = splitEnv.adapter.patched.find(
      (p) => p.externalMessageId === splitMsgId && p.res.isFinal === true,
    )!;
    const nextChunk = splitEnv.adapter.sent[1]!;
    expect((firstChunk.res.markdown.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect((nextChunk.res.markdown.match(/^```/gm) ?? []).length % 2).toBe(0);
  });

  it("pushes decision_requests, enforces owner-only callback guard, resolves via DecisionService, and patches in-place on both IM and external REST resolution", async () => {
    const { hub, baseUrl, token, adapter, session } = await startHubWithAdapter({
      initialDelayMs: 5_000,
    });

    // 1. Create a multi-select + customText decision request -> pushed to channel
    const dec1 = hub.orchestrator.createDecisionRequest({
      sessionId: session.id,
      title: "Select CI Targets",
      contextMd: "Need owner sign-off before running matrix.",
      question: "Which platforms should we verify?",
      options: [
        { id: "linux", label: "Linux", recommended: true },
        { id: "macos", label: "macOS" },
      ],
      multiSelect: true,
      allowCustomText: true,
    });

    await waitFor(() => adapter.sent.length === 1);
    const card1 = adapter.sent[0]!;
    expect(card1.res.markdown).toContain("Select CI Targets");
    expect((card1.res.channelMeta as Record<string, unknown>)?.decisionCard).toMatchObject({
      decisionId: dec1.id,
      multiSelect: true,
      allowCustomText: true,
    });

    // 2. Non-owner attempt -> blocked, decision remains pending
    const blocked = (await adapter.emitInbound({
      channelId: "feishu",
      idempotencyKey: "cb_dec_nonowner",
      conversationKey: "oc_chat_1",
      sender: { id: "ou_guest_99", name: "Guest", isOwner: false },
      text: "",
      attachments: [],
      actionCallback: {
        actionId: `decision_submit:${dec1.id}`,
        payload: {
          kind: "decision",
          action: "answer",
          decisionId: dec1.id,
          formValue: { selected_options: ["linux"] },
        },
      },
      timestamp: Date.now(),
    })) as { status?: string };
    expect(blocked.status).toBe("non_owner_action_blocked");
    expect(hub.orchestrator.getDecisionRequest(dec1.id)?.status).toBe("pending");

    // 3. Owner submits multi-select + customText via callback -> resolved + patched in-place without buttons!
    const accepted = (await adapter.emitInbound({
      channelId: "feishu",
      idempotencyKey: "cb_dec_owner",
      conversationKey: "oc_chat_1",
      sender: { id: "ou_owner_1", name: "Owner", isOwner: true },
      text: "",
      attachments: [],
      actionCallback: {
        actionId: `decision_submit:${dec1.id}`,
        payload: {
          kind: "decision",
          action: "answer",
          decisionId: dec1.id,
          formValue: { selected_options: ["linux", "macos"], custom_text: "Skip Windows" },
        },
      },
      timestamp: Date.now(),
    })) as { status?: string };
    expect(accepted.status).toBe("action_handled");

    const answered1 = hub.orchestrator.getDecisionRequest(dec1.id);
    expect(answered1?.status).toBe("answered");
    expect(answered1?.selectedOptionIds).toEqual(["linux", "macos"]);
    expect(answered1?.customText).toBe("Skip Windows");

    await waitFor(() => adapter.patched.some((p) => p.externalMessageId === card1.externalMessageId));
    const patched1 = adapter.patched.find((p) => p.externalMessageId === card1.externalMessageId)!;
    expect(patched1.res.actions).toBeUndefined();
    expect(patched1.res.isFinal).toBe(true);
    expect(patched1.res.markdown).toContain("Linux");
    expect(patched1.res.markdown).toContain("Skip Windows");

    // 4. External REST dismiss (Web/Desktop/iOS) patches card in-place!
    const dec2 = hub.orchestrator.createDecisionRequest({
      sessionId: session.id,
      title: "Migrate Legacy Table?",
      question: "Proceed with cleanup?",
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
      multiSelect: false,
      allowCustomText: false,
    });
    await waitFor(() => adapter.sent.length === 2);
    const card2 = adapter.sent[1]!;

    const dismissRes = await fetch(`${baseUrl}/api/v1/decisions/${dec2.id}/dismiss`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Handled on Web UI", dismissedBy: "web:owner" }),
    });
    expect(dismissRes.status).toBe(200);

    await waitFor(() => adapter.patched.some((p) => p.externalMessageId === card2.externalMessageId));
    const patched2 = adapter.patched.find((p) => p.externalMessageId === card2.externalMessageId)!;
    expect(patched2.res.actions).toBeUndefined();
    expect(patched2.res.isFinal).toBe(true);
    expect(patched2.res.markdown).toContain("Dismissed");
    expect(patched2.res.markdown).toContain("Handled on Web UI");
  });

  it("patches pushed approval cards in-place on external resolution and timeout (allow_once, allow_session, allow_tree, reject, timeout)", async () => {
    const { hub, adapter, session } = await startHubWithAdapter({ initialDelayMs: 5_000 });

    const cases: Array<{
      approvalId: string;
      decision: "allow_once" | "allow_session" | "allow_tree" | "reject";
      reason?: string;
      resolvedBy: string;
      expectedText: string;
    }> = [
      {
        approvalId: "appr_ext_once",
        decision: "allow_once",
        resolvedBy: "web:owner",
        expectedText: "allow_once",
      },
      {
        approvalId: "appr_ext_session",
        decision: "allow_session",
        resolvedBy: "ios:owner",
        expectedText: "allow_session",
      },
      {
        approvalId: "appr_ext_tree",
        decision: "allow_tree",
        resolvedBy: "desktop:owner",
        expectedText: "allow_tree",
      },
      {
        approvalId: "appr_ext_reject",
        decision: "reject",
        resolvedBy: "web:owner",
        expectedText: "reject",
      },
      {
        approvalId: "appr_ext_timeout",
        decision: "reject",
        reason: "timeout",
        resolvedBy: "system:timeout",
        expectedText: "timeout",
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      emitDurableEvent(hub, {
        sessionId: session.id,
        turnIndex: i + 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: c.approvalId,
          sessionId: session.id,
          runId: `run_${i + 1}`,
          generation: 1,
          source: "hub_controlled_tool",
          level: "L2",
          toolName: "nous_channel_send",
          summary: `Action ${c.approvalId}`,
          createdAt: Date.now(),
        },
      });

      await waitFor(() => adapter.sent.length === i + 1);
      const sentCard = adapter.sent[i]!;
      expect(sentCard.res.actions && sentCard.res.actions.length > 0).toBe(true);

      emitDurableEvent(hub, {
        sessionId: session.id,
        turnIndex: i + 1,
        generation: 1,
        kind: "approval_res",
        payload: {
          approvalId: c.approvalId,
          sessionId: session.id,
          generation: 1,
          decision: c.decision,
          resolvedBy: c.resolvedBy,
          ...(c.reason ? { reason: c.reason } : {}),
          resolvedAt: Date.now(),
        },
      });

      await waitFor(() =>
        adapter.patched.some((p) => p.externalMessageId === sentCard.externalMessageId),
      );
      const patched = adapter.patched.find((p) => p.externalMessageId === sentCard.externalMessageId)!;
      expect(patched.res.actions).toBeUndefined();
      expect(patched.res.isFinal).toBe(true);
      expect(patched.res.markdown).toContain(c.expectedText);
      expect(patched.res.markdown).toContain("nous_channel_send");
    }
  });
});
