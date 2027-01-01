import {
  buildBrowserTakeoverCard,
  ChannelGateway,
  verifyChannelAdapterContract,
} from "@nous/channel-sdk";
import type { OutboundResponse } from "@nous/protocol";
import { describe, expect, it } from "vitest";
import { computeWebhookSignature, WebhookChannelAdapter } from "./index.js";

describe("@nous/channel-webhook", () => {
  it("passes the @nous/channel-sdk offline contract suite and rejects tampered HMAC signatures", async () => {
    const secret = "test-webhook-hmac-secret";

    const res = await verifyChannelAdapterContract(() => {
      const sent: OutboundResponse[] = [];
      const adapter = new WebhookChannelAdapter({
        hmacSecret: secret,
        trustedSenderIds: ["ci-owner"],
        onOutbound: async (out) => {
          sent.push(out);
          return { externalMessageId: `wh_${sent.length}` };
        },
      });

      const sendSigned = async (payload: Record<string, unknown>, deliveryId: string) => {
        const raw = JSON.stringify({ ...payload, idempotencyKey: deliveryId });
        const r = await adapter.handleHttpRequest({
          rawBody: raw,
          headers: {
            "x-delivery-id": deliveryId,
            "x-hub-signature-256": computeWebhookSignature(raw, secret),
          },
        });
        expect(r.accepted).toBe(true);
      };

      return {
        adapter,
        emitOwnerInbound: (o) =>
          sendSigned(
            {
              conversationKey: o.conversationKey,
              threadKey: o.threadKey,
              senderId: "ci-owner",
              text: o.text,
            },
            o.idempotencyKey,
          ),
        emitNonOwnerInbound: (o) =>
          sendSigned(
            {
              conversationKey: o.conversationKey,
              senderId: "external-actor",
              text: o.text,
            },
            o.idempotencyKey,
          ),
        getSentOutbound: () => sent,
      };
    });

    expect(res.adapterId).toBe("webhook");
    expect(res.inboundVerified).toBe(2);

    // Verify forged signature is rejected
    const adapter = new WebhookChannelAdapter({ hmacSecret: secret });
    await adapter.start(async () => undefined);
    const bad = await adapter.handleHttpRequest({
      rawBody: JSON.stringify({ text: "forged" }),
      headers: { "x-hub-signature-256": "sha256=deadbeef" },
    });
    expect(bad.accepted).toBe(false);
    expect(bad.reason).toBe("INVALID_HMAC_SIGNATURE");

    // P1-3: Valid HMAC signature with malformed JSON returns INVALID_JSON cleanly instead of throwing
    const malformed = "{not valid json";
    const badJson = await adapter.handleHttpRequest({
      rawBody: malformed,
      headers: { "x-hub-signature-256": computeWebhookSignature(malformed, secret) },
    });
    expect(badJson.accepted).toBe(false);
    expect(badJson.reason).toBe("INVALID_JSON");

    const nonObj = "[]";
    const nonObjRes = await adapter.handleHttpRequest({
      rawBody: nonObj,
      headers: { "x-hub-signature-256": computeWebhookSignature(nonObj, secret) },
    });
    expect(nonObjRes.accepted).toBe(false);
    expect(nonObjRes.reason).toBe("INVALID_JSON");

    await adapter.stop();
  });

  it("degrades buildBrowserTakeoverCard with url action cleanly and enforces owner guard on inbound /takeover commands", async () => {
    const secret = "webhook-takeover-secret";
    const sent: OutboundResponse[] = [];
    const resolved: Array<{ takeoverId: string; decision: string; note?: string; resolvedBy: string }> = [];
    const seen = new Set<string>();

    const adapter = new WebhookChannelAdapter({
      hmacSecret: secret,
      trustedSenderIds: ["ci-owner"],
      onOutbound: async (out) => {
        sent.push(out);
        return { externalMessageId: `wh_tk_${sent.length}` };
      },
    });

    const gateway = new ChannelGateway({
      claimIdempotency: (ch, key) => {
        const k = `${ch}:${key}`;
        if (seen.has(k)) return true;
        seen.add(k);
        return false;
      },
      resolveOrCreateSession: async () => ({ sessionId: "sess_wh_1", cwd: "/tmp" }),
      submitTurn: async () => undefined,
      resolveApproval: async () => undefined,
      reviewSkillDraft: async () => ({ status: "ok" }),
      resolveBrowserTakeover: async (params) => {
        resolved.push({
          takeoverId: params.takeoverId,
          decision: params.decision,
          note: params.note,
          resolvedBy: params.resolvedBy,
        });
      },
      cancelSession: async () => undefined,
    });
    gateway.register(adapter);
    await gateway.startAll();

    const card = buildBrowserTakeoverCard(
      "ops-alerts",
      {
        id: "tk_wh_1",
        reason: "SSO MFA required",
        nodeId: "node-1",
        profileId: "work-sso",
        botName: "ops-bot",
        hintUrl: "https://sso.example.com/login?token=LEAK",
      },
      {
        takeoverUrl: "https://hub.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_wh_1&api_token=SECRET",
        threadKey: "th-1",
        artifactIds: ["art_thumb_1"],
      },
    );

    // 1. Sending via ChannelGateway degrades url + callback actions cleanly for webhook (interactiveButtons: false)
    await gateway.send("webhook", card);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.actions).toBeUndefined();
    expect(sent[0]?.artifactIds).toBeUndefined();
    expect(sent[0]?.markdown).toContain(
      "立即接管登录: https://hub.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_wh_1",
    );
    expect(sent[0]?.markdown).toContain("/takeover complete tk_wh_1");
    expect(sent[0]?.markdown).toContain("/takeover cancel tk_wh_1");
    expect(sent[0]?.markdown).not.toContain("SECRET");
    expect(sent[0]?.markdown).not.toContain("LEAK");

    // 2. Direct adapter.send with raw OutboundResponse containing url action succeeds cleanly
    const directRes = await adapter.send(card);
    expect(directRes.externalMessageId).toBe("wh_tk_2");
    expect(sent[1]?.actions?.[0]?.url).toBe(
      "https://hub.example.com/#/browser?node=node-1&profile=work-sso&takeover=tk_wh_1",
    );

    // 3. Untrusted sender sending /takeover complete is blocked; trusted owner succeeds
    const untrustedBody = JSON.stringify({
      conversationKey: "ops-alerts",
      senderId: "external-actor",
      text: "/takeover complete tk_wh_1 spoofed",
    });
    const rUntrusted = await adapter.handleHttpRequest({
      rawBody: untrustedBody,
      headers: {
        "x-delivery-id": "deliv-1",
        "x-hub-signature-256": computeWebhookSignature(untrustedBody, secret),
      },
    });
    expect(rUntrusted.accepted).toBe(true);
    expect(resolved).toHaveLength(0);

    const ownerBody = JSON.stringify({
      conversationKey: "ops-alerts",
      senderId: "ci-owner",
      text: "/takeover complete tk_wh_1 verified MFA",
    });
    const rOwner = await adapter.handleHttpRequest({
      rawBody: ownerBody,
      headers: {
        "x-delivery-id": "deliv-2",
        "x-hub-signature-256": computeWebhookSignature(ownerBody, secret),
      },
    });
    expect(rOwner.accepted).toBe(true);
    expect(resolved).toEqual([
      {
        takeoverId: "tk_wh_1",
        decision: "complete",
        note: "verified MFA",
        resolvedBy: "webhook:ci-owner",
      },
    ]);

    await gateway.stopAll();
  });

  it("exposes platform='webhook', getHealthSnapshot() lifecycle, and sendTestMessage() with error tracking", async () => {
    let now = 1_700_000_000_000;
    const secret = "wh-health-secret-abc";
    const outboundRequests: Array<{ url: string; body: string }> = [];
    let failCallback = false;

    const adapter = new WebhookChannelAdapter({
      id: "webhook-ci",
      hmacSecret: secret,
      trustedSenderIds: ["ci-owner"],
      callbackUrl: "https://hooks.example.com/nous-reply",
      nowMs: () => now,
      fetchImpl: (async (url, init) => {
        if (failCallback) {
          return new Response(`upstream error with ${secret}`, { status: 502 });
        }
        outboundRequests.push({ url: String(url), body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ externalMessageId: "cb_msg_42" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    expect(adapter.platform).toBe("webhook");
    expect(adapter.getHealthSnapshot()).toEqual({
      platform: "webhook",
      connected: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastError: null,
      configuredAuth: true,
    });

    await adapter.start(async () => undefined);
    expect(adapter.getHealthSnapshot().connected).toBe(true);

    // Inbound request updates lastInboundAt
    now += 1_000;
    const raw = JSON.stringify({ senderId: "ci-owner", text: "deploy check" });
    const inboundRes = await adapter.handleHttpRequest({
      rawBody: raw,
      headers: { "x-nous-signature": computeWebhookSignature(raw, secret) },
    });
    expect(inboundRes.accepted).toBe(true);
    expect(adapter.getHealthSnapshot().lastInboundAt).toBe(now);

    // sendTestMessage with default target & text delivers via callbackUrl and updates lastOutboundAt
    now += 2_000;
    const defaultPing = await adapter.sendTestMessage();
    expect(defaultPing).toEqual({
      ok: true,
      externalMessageId: "cb_msg_42",
      targetChatId: "webhook:test",
      message: "Webhook test message delivered",
    });
    expect(adapter.getHealthSnapshot().lastOutboundAt).toBe(now);
    expect(adapter.getHealthSnapshot().lastError).toBeNull();
    expect(JSON.parse(outboundRequests[0]!.body)).toMatchObject({
      channelId: "webhook-ci",
      conversationKey: "webhook:test",
      markdown: "Nous Webhook connectivity test ping",
      isFinal: true,
    });

    // Failed callback records redacted lastError
    failCallback = true;
    await expect(
      adapter.sendTestMessage({ targetChatId: "ops:alerts", text: "Custom ping" }),
    ).rejects.toThrow(/502/);
    expect(adapter.getHealthSnapshot().lastError).toContain("502");
    expect(adapter.getHealthSnapshot().lastError).not.toContain(secret);

    // Subsequent successful send clears lastError
    failCallback = false;
    now += 3_000;
    const recovered = await adapter.sendTestMessage({
      targetChatId: "ops:alerts",
      text: "Recovered ping",
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.targetChatId).toBe("ops:alerts");
    expect(adapter.getHealthSnapshot().lastError).toBeNull();
    expect(adapter.getHealthSnapshot().lastOutboundAt).toBe(now);

    await adapter.stop();
    expect(adapter.getHealthSnapshot().connected).toBe(false);

    // Default adapter without callbackUrl / onOutbound and empty secret reflects configuredAuth=false
    const minimal = new WebhookChannelAdapter({ hmacSecret: "" });
    expect(minimal.getHealthSnapshot().configuredAuth).toBe(false);
    const localPing = await minimal.sendTestMessage();
    expect(localPing).toEqual({
      ok: true,
      externalMessageId: "wh_out_1",
      targetChatId: "webhook:test",
      message: "Webhook test message delivered",
    });
  });
});
