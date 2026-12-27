import type { InboundEnvelope } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import {
  computeWebhookSignature,
  verifyWebhookSignature,
  WebhookChannelAdapter,
} from "./index.js";

describe("@nous/channel-webhook P1 outbound callback & anti-replay", () => {
  it("POSTs HMAC-signed outbound payloads with x-nous-signature and x-nous-timestamp when callbackUrl is configured", async () => {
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
    expect(JSON.parse(req.body)).toMatchObject({
      channelId: "webhook",
      conversationKey: "repo/alerts",
      threadKey: "pr-42",
      markdown: "Build green!",
    });
  });

  it("enforces optional maxReplaySkewSec anti-replay validation on inbound x-nous-timestamp", async () => {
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
    const sig = computeWebhookSignature(rawBody, secret);

    // 1. Missing x-nous-timestamp -> rejected
    const missingTs = await adapter.handleHttpRequest({
      rawBody,
      headers: { "x-nous-signature": sig },
    });
    expect(missingTs).toEqual({ accepted: false, reason: "INVALID_TIMESTAMP" });

    // 2. Stale timestamp (>300s old) -> rejected
    const stale = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature": sig,
        "x-nous-timestamp": String(nowSec - 600),
      },
    });
    expect(stale).toEqual({ accepted: false, reason: "REPLAY_TIMESTAMP_SKEW" });

    // 3. Fresh timestamp within skew window -> accepted
    const fresh = await adapter.handleHttpRequest({
      rawBody,
      headers: {
        "x-nous-signature": sig,
        "x-nous-timestamp": String(nowSec - 45),
      },
    });
    expect(fresh).toEqual({ accepted: true });
    expect(received).toHaveLength(1);

    await adapter.stop();
  });
});
