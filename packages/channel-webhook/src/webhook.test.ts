import { verifyChannelAdapterContract } from "@nous/channel-sdk";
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
        const raw = JSON.stringify(payload);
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
});
