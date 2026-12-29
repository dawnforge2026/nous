import { ChannelGateway } from "@nous/channel-sdk";
import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  computeWebhookSignature,
  computeWebhookSignatureV2,
  verifyWebhookSignature,
  verifyWebhookSignatureV2,
  WebhookChannelAdapter,
} from "./index.js";

describe("@nous/channel-webhook P1 outbound callback & anti-replay", () => {
  it("POSTs HMAC-signed outbound payloads with x-nous-signature, x-nous-signature-v2, and x-nous-timestamp when callbackUrl is configured", async () => {
    const secret = "webhook-outbound-secret";
    const fixedNowMs = 1_735_344_000_000;
    const captured: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];

    const adapter = new WebhookChannelAdapter({
      hmacSecret: secret,
      callbackUrl: "https://hooks.example.test/nous-reply",
      nowMs: () => fixedNowMs,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        captured.push({
          url: String(url),
          method: String(init?.method ?? "GET"),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ""),
        });
        return new Response(JSON.stringify({ externalMessageId: "ext_cb_99" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const res = await adapter.send({
      conversationKey: "repo/alerts",
      threadKey: "pr-42",
      markdown: "Build green!",
      isFinal: true,
    });

    expect(res.externalMessageId).toBe("ext_cb_99");
    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.url).toBe("https://hooks.example.test/nous-reply");
    expect(req.method).toBe("POST");
    expect(req.headers["x-nous-timestamp"]).toBe("1735344000");
    expect(verifyWebhookSignature(req.body, req.headers["x-nous-signature"], secret)).toBe(true);
    expect(
      verifyWebhookSignatureV2(
        req.headers["x-nous-timestamp"],
        req.body,
        req.headers["x-nous-signature-v2"],
        secret,
      ),
    ).toBe(true);
    expect(JSON.parse(req.body)).toMatchObject({
      channelId: "webhook",
      conversationKey: "repo/alerts",
      threadKey: "pr-42",
      markdown: "Build green!",
    });
  });

  it("enforces timestamp-bound HMAC v2 anti-replay and prevents tampered timestamp or x-delivery-id replay bypasses", async () => {
    const secret = "webhook-replay-secret";
    const nowSec = 1_735_344_000;
    const received: InboundEnvelope[] = [];

    const adapter = new WebhookChannelAdapter({
      hmacSecret: secret,
      maxReplaySkewSec: 300,
      nowMs: () => nowSec * 1000,
    });
    await adapter.start(async (env) => {
      received.push(env);
    });

    const rawBody = JSON.stringify({ conversationKey: "ci", senderId: "bot", text: "deploy" });
    const legacySig = computeWebhookSignature(rawBody, secret);

    // 1. Missing x-nous-timestamp -> rejected
    const missingTs = await adapter.handleHttpRequest({
      rawBody,
      headers: { "x-nous-signature": legacySig },
    });
    expect(missingTs).toEqual({ accepted: false, reason: "INVALID_TIMESTAMP" });

    // 2. Legacy body-only x-nous-signature with forged fresh timestamp -> REJECTED!
    const legacyReplay = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature": legacySig,
        "x-nous-timestamp": String(nowSec - 10),
      },
    });
    expect(legacyReplay).toEqual({ accepted: false, reason: "INVALID_HMAC_SIGNATURE" });

    // 3. Valid v2 signature over stale timestamp -> rejected with REPLAY_TIMESTAMP_SKEW
    const staleTs = String(nowSec - 600);
    const staleSigV2 = computeWebhookSignatureV2(staleTs, rawBody, secret);
    const stale = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature-v2": staleSigV2,
        "x-nous-timestamp": staleTs,
      },
    });
    expect(stale).toEqual({ accepted: false, reason: "REPLAY_TIMESTAMP_SKEW" });

    // 4. Replaying captured stale v2 signature with tampered fresh timestamp -> REJECTED!
    const tamperedTs = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature-v2": staleSigV2,
        "x-nous-timestamp": String(nowSec - 5),
      },
    });
    expect(tamperedTs).toEqual({ accepted: false, reason: "INVALID_HMAC_SIGNATURE" });

    // 5. Fresh timestamp with valid v2 signature -> accepted
    const freshTs = String(nowSec - 45);
    const freshSigV2 = computeWebhookSignatureV2(freshTs, rawBody, secret);
    const fresh = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature-v2": freshSigV2,
        "x-nous-timestamp": freshTs,
        "x-delivery-id": "unsigned-id-1",
      },
    });
    expect(fresh).toEqual({ accepted: true });
    expect(received).toHaveLength(1);

    // 6. Changing unsigned x-delivery-id produces the EXACT same idempotencyKey (cannot bypass dedupe)
    const freshMutatedDelivery = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature-v2": freshSigV2,
        "x-nous-timestamp": freshTs,
        "x-delivery-id": "unsigned-id-2-attacker",
      },
    });
    expect(freshMutatedDelivery).toEqual({ accepted: true });
    expect(received).toHaveLength(2);
    expect(received[0]?.idempotencyKey).toBe(received[1]?.idempotencyKey);
    expect(received[0]?.idempotencyKey).not.toContain("unsigned-id");

    await adapter.stop();
  });

  it("blocks x-delivery-id replay bypass end-to-end through ChannelGateway idempotency", async () => {
    const secret = "webhook-gw-secret";
    const nowSec = 1_735_344_000;
    const seen = new Set<string>();
    let submitted = 0;

    const adapter = new WebhookChannelAdapter({
      hmacSecret: secret,
      trustedSenderIds: ["ci-bot"],
      maxReplaySkewSec: 300,
      nowMs: () => nowSec * 1000,
    });
    const gateway = new ChannelGateway({
      claimIdempotency: (ch, key) => {
        const k = `${ch}:${key}`;
        if (seen.has(k)) return true;
        seen.add(k);
        return false;
      },
      resolveOrCreateSession: async () => ({ sessionId: "sess_1", cwd: "/tmp" }),
      submitTurn: async () => {
        submitted += 1;
      },
      resolveApproval: async () => undefined,
      reviewSkillDraft: async () => ({ status: "ok" }),
      cancelSession: async () => undefined,
    });
    gateway.register(adapter);
    await gateway.startAll();

    const ts = String(nowSec);
    const rawBody = JSON.stringify({ conversationKey: "ci", senderId: "ci-bot", text: "trigger build" });
    const sigV2 = computeWebhookSignatureV2(ts, rawBody, secret);

    await adapter.handleHttpRequest({
      rawBody,
      headers: { "x-nous-timestamp": ts, "x-nous-signature-v2": sigV2, "x-delivery-id": "d-1" },
    });
    await adapter.handleHttpRequest({
      rawBody,
      headers: { "x-nous-timestamp": ts, "x-nous-signature-v2": sigV2, "x-delivery-id": "d-2-spoofed" },
    });

    expect(submitted).toBe(1);
    await gateway.stopAll();
  });
});
