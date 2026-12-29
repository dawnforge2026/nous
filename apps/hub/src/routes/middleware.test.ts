import { Hono } from "hono";
import { computeWebhookSignature, WebhookChannelAdapter } from "@nous/channel-webhook";
import { describe, expect, it } from "vitest";
import type { HubContext } from "../context.js";
import { MAX_WEBHOOK_BODY_BYTES, registerMiddlewareAndPreAuthRoutes } from "./middleware.js";

function createTestWebhookApp(adapter: WebhookChannelAdapter): Hono {
  const app = new Hono();
  const minimalCtx = {
    apiToken: "test-token",
    cookieSecret: "test-cookie-secret",
    isOriginAllowed: () => false,
    channels: {
      getAdapter: (id: string) => (id === adapter.id ? adapter : undefined),
    },
    resolveControlAuth: () => ({ authorized: false, kind: "none", scopes: [] }),
    tools: {
      verifySessionToken: () => false,
      handleMcpJsonRpc: async () => ({}),
      getMcpSessionReadiness: () => ({ sessionExists: false }),
    },
  } as unknown as HubContext;

  registerMiddlewareAndPreAuthRoutes(app, minimalCtx);
  return app;
}

describe("Hub webhook middleware body cap", () => {
  it("rejects >1 MiB webhook bodies with HTTP 413 both via Content-Length and via streaming chunks without Content-Length", async () => {
    const secret = "mw-webhook-secret";
    const received: unknown[] = [];
    const adapter = new WebhookChannelAdapter({ id: "wh-mw", hmacSecret: secret });
    await adapter.start(async (env) => {
      received.push(env);
    });
    const app = createTestWebhookApp(adapter);

    // 1. Oversized Content-Length -> immediate 413
    const oversizedBuf = Buffer.alloc(MAX_WEBHOOK_BODY_BYTES + 64, 0x61);
    const resWithLength = await app.request("/api/v1/webhooks/wh-mw", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(oversizedBuf.byteLength),
        "x-hub-signature-256": computeWebhookSignature(oversizedBuf, secret),
      },
      body: oversizedBuf,
    });
    expect(resWithLength.status).toBe(413);
    expect((await resWithLength.json()) as { error?: string }).toMatchObject({
      error: "PAYLOAD_TOO_LARGE",
    });

    // 2. Oversized chunked stream WITHOUT Content-Length -> aborted before buffering excess bytes, returns 413
    let chunksPulled = 0;
    const chunkSize = 256 * 1024;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 20) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize));
      },
    });
    const streamReq = new Request("http://localhost/api/v1/webhooks/wh-mw", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      body: hugeStream,
      duplex: "half",
    } as RequestInit);
    const resStream = await app.request(streamReq);
    expect(resStream.status).toBe(413);
    expect((await resStream.json()) as { error?: string }).toMatchObject({
      error: "PAYLOAD_TOO_LARGE",
    });
    // Must abort promptly around 1 MiB (5 x 256 KiB = 1.25 MiB) instead of pulling all 20 chunks!
    expect(chunksPulled).toBeLessThanOrEqual(6);

    // 3. Valid body within 1 MiB -> accepted with 202
    const okBody = JSON.stringify({ conversationKey: "ci", senderId: "bot", text: "ok" });
    const resOk = await app.request("/api/v1/webhooks/wh-mw", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": computeWebhookSignature(okBody, secret),
      },
      body: okBody,
    });
    expect(resOk.status).toBe(202);
    expect(received).toHaveLength(1);

    await adapter.stop();
  });
});
