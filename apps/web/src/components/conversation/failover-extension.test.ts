import { describe, expect, it } from "vitest";
import type { DurableEventRecord } from "../../lib/api.js";
import { classifyDurableWsEvent } from "../../lib/app-routing.js";
import { buildConversationTimeline } from "../../lib/chat-stream.js";
import {
  formatAcpExtensionChipMeta,
  formatFailoverBannerMeta,
} from "./FailoverExtensionBadge.js";

describe("Web Wave 2A failover banners & ACP extension chips", () => {
  it("parses provider_failover and acp_extension durable events into ConversationTurn timeline items", () => {
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "evt_u1",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Check repo status", permissionLevel: "L1" },
        createdAt: 1000,
      },
      {
        seq: 2,
        eventId: "evt_fo_1",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 2,
        kind: "provider_failover",
        payload: {
          fromProvider: "codex-acp",
          fromModel: "gpt-5.4",
          toProvider: "claude-code-acp",
          toModel: "claude-sonnet-4-6",
          errorClass: "rate_limit",
          reason: "HTTP 429 Too Many Requests",
          mode: "same_turn_retry",
          mutatingToolCalls: 0,
          attempt: 1,
          maxAttempts: 2,
          timestamp: 1100,
        },
        createdAt: 1100,
      },
      {
        seq: 3,
        eventId: "evt_ext_comp",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 2,
        kind: "acp_extension",
        payload: {
          kind: "compaction_update",
          method: "compaction_update",
          status: "completed",
          tokensBefore: 120_000,
          tokensAfter: 24_000,
          summary: "Compacted context",
          timestamp: 1200,
        },
        createdAt: 1200,
      },
      {
        seq: 4,
        eventId: "evt_ext_quota",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 2,
        kind: "acp_extension",
        payload: {
          kind: "quota_status",
          method: "quota/status_update",
          status: "exhausted",
          quotaRemaining: 0,
          quotaLimit: 1000,
          quotaExhausted: true,
          timestamp: 1300,
        },
        createdAt: 1300,
      },
      {
        seq: 5,
        eventId: "evt_ext_auth",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 2,
        kind: "acp_extension",
        payload: {
          kind: "auth_status",
          method: "auth/status_update",
          authState: "reauth_required",
          timestamp: 1400,
        },
        createdAt: 1400,
      },
      {
        seq: 6,
        eventId: "evt_final",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 2,
        kind: "assistant_final",
        payload: { finalText: "All done on fallback." },
        createdAt: 1500,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.failovers).toHaveLength(1);
    expect(turn.acpExtensions).toHaveLength(3);

    const retryMeta = formatFailoverBannerMeta(turn.failovers[0]!);
    expect(retryMeta.mode).toBe("same_turn_retry");
    expect(retryMeta.tone).toBe("info");
    expect(retryMeta.routeLabel).toBe("codex-acp/gpt-5.4 → claude-code-acp/claude-sonnet-4-6");
    expect(retryMeta.safetyNote).toContain("0");

    const handoffMeta = formatFailoverBannerMeta({
      ...turn.failovers[0]!,
      mode: "next_turn_handoff",
      mutatingToolCalls: 2,
      errorClass: "service_unavailable",
    });
    expect(handoffMeta.mode).toBe("next_turn_handoff");
    expect(handoffMeta.tone).toBe("warn");
    expect(handoffMeta.modeBadge).toContain("Zero-Mutation Gate");
    expect(handoffMeta.safetyNote).toContain("2");

    const compChip = formatAcpExtensionChipMeta(turn.acpExtensions[0]!);
    expect(compChip.categoryLabel).toBe("Compaction");
    expect(compChip.tone).toBe("ok");
    expect(compChip.summaryText).toContain("→");

    const quotaChip = formatAcpExtensionChipMeta(turn.acpExtensions[1]!);
    expect(quotaChip.categoryLabel).toBe("Quota");
    expect(quotaChip.tone).toBe("danger");

    const authChip = formatAcpExtensionChipMeta(turn.acpExtensions[2]!);
    expect(authChip.categoryLabel).toBe("Auth");
    expect(authChip.tone).toBe("danger");
    expect(authChip.summaryText).toBe("reauth_required");
  });

  it("routes provider_failover, acp_extension, and provider_health_updated cleanly in WS event classifier", () => {
    expect(classifyDurableWsEvent({ kind: "provider_failover", sessionId: "sess_1" })).toEqual({
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
    expect(classifyDurableWsEvent({ kind: "acp_extension", sessionId: "sess_1" })).toEqual({
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
    expect(classifyDurableWsEvent({ kind: "provider_health_updated" })).toEqual({
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });
});
