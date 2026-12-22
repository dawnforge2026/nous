import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { BrowserStreamFrame } from "@nous/protocol";
import { BrowserBridge, findExecutableOnPath } from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");

describe("@nous/node-runtimes BrowserBridge (agent-browser)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("manages 1-Profile Multi-Tab Lease Pool, SSO health probes, and STRICT end-to-end ack forwarding (offline)", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-mock-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true }));

    // Spin up a local fake agent-browser stream WS server that checks ack pacing!
    const receivedOnStream: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const streamPort = (wss.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

    wss.on("connection", (ws) => {
      // Send frame 1 immediately, wait for REAL ack before sending frame 2!
      ws.send(
        JSON.stringify({
          type: "frame",
          seq: 1,
          data: Buffer.from("fake-jpeg-1").toString("base64"),
          metadata: { deviceWidth: 1280, deviceHeight: 633 },
        }),
      );
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        receivedOnStream.push(msg);
        if (msg.type === "ack" && msg.seq === 1) {
          ws.send(
            JSON.stringify({
              type: "frame",
              seq: 2,
              data: Buffer.from("fake-jpeg-2").toString("base64"),
              metadata: { deviceWidth: 1280, deviceHeight: 633 },
            }),
          );
        }
      });
    });

    const recordedCalls: string[][] = [];
    let nextUrlResponse = "https://corp.example.com/dashboard";

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args) {
          recordedCalls.push(args);
          if (args.includes("stream") && args.includes("status")) {
            return { stdout: JSON.stringify({ success: true, data: { enabled: true, port: streamPort } }), stderr: "" };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: nextUrlResponse, stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    // 1. Two concurrent sessions share ONE profile -> two labeled tabs, ONE browser session
    const lease1 = await bridge.acquireTabLease({
      profileId: "work-sso",
      sessionId: "sess-a",
      initialUrl: "https://example.com/a",
      allowedDomains: ["example.com"],
    });
    const lease2 = await bridge.acquireTabLease({
      profileId: "work-sso",
      sessionId: "sess-b",
      initialUrl: "https://example.com/b",
      allowedDomains: ["example.com"],
    });
    expect(lease1.profileId).toBe("work-sso");
    expect(lease2.profileId).toBe("work-sso");
    expect(bridge.listLeases("work-sso")).toHaveLength(2);

    // Releasing lease1 closes ONLY its tab, does NOT close host browser while lease2 lives
    await bridge.releaseTabLease(lease1.leaseId, true);
    expect(bridge.listLeases("work-sso")).toHaveLength(1);
    expect(recordedCalls.some((c) => c.at(-1) === "close")).toBe(false);

    // 2. End-to-end REAL ack verification: Bridge MUST NOT send ack until caller calls forwardStreamAck
    const frames: BrowserStreamFrame[] = [];
    await bridge.startStream({
      profileId: "work-sso",
      maxFps: 10,
      onFrame: (f) => frames.push(f),
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.seq).toBe(1);
    expect(frames[0]?.metadata.deviceHeight).toBe(633);
    // No fake ack was fabricated!
    expect(receivedOnStream.filter((m) => m.type === "ack")).toHaveLength(0);

    // Now simulate Web <canvas> painting frame 1 and sending REAL ack + Chinese IME insert_text
    expect(bridge.forwardStreamAck("work-sso", 1)).toBe(true);
    await bridge.forwardStreamInput("work-sso", {
      type: "input_mouse",
      eventType: "mousePressed",
      x: 120,
      y: 240,
      button: "left",
      clickCount: 1,
    });
    await bridge.forwardStreamInput("work-sso", {
      type: "insert_text",
      text: "你好中文验证码8842",
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(frames).toHaveLength(2);
    expect(frames[1]?.seq).toBe(2);
    expect(receivedOnStream.some((m) => m.type === "ack" && m.seq === 1)).toBe(true);
    expect(receivedOnStream.some((m) => m.type === "input_mouse" && m.x === 120)).toBe(true);
    expect(
      recordedCalls.some(
        (c) => c.includes("keyboard") && c.includes("inserttext") && c.includes("你好中文验证码8842"),
      ),
    ).toBe(true);

    // 3. SSO health probe detects both healthy & expired redirects
    const healthy = await bridge.probeSsoHealth({
      profileId: "work-sso",
      checkUrl: "https://corp.example.com/dashboard",
      loginUrlPattern: "/login",
    });
    expect(healthy.status).toBe("healthy");

    nextUrlResponse = "https://sso.example.com/login?next=/dashboard";
    const expired = await bridge.probeSsoHealth({
      profileId: "work-sso",
      checkUrl: "https://corp.example.com/dashboard",
      loginUrlPattern: "/login",
    });
    expect(expired.status).toBe("expired");
  });

  it("drives real agent-browser + real Chrome multi-tab lease, Chinese insertText, and real ack stream when available", async () => {
    const abBin = findExecutableOnPath("agent-browser", [join(REPO_ROOT, "spikes", "node_modules", ".bin")]);
    const chromeBin =
      findExecutableOnPath("google-chrome") ??
      findExecutableOnPath("chromium") ??
      findExecutableOnPath("chromium-browser");
    if (!abBin || !chromeBin) return;

    const profilesDir = join(tmpdir(), `nous-bp-real-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true }));

    // Tiny local test page for real Chrome
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <input id="box" aria-label="Chinese Box" autofocus />
        <div id="out">READY</div>
        <script>
          const box = document.getElementById('box');
          box.addEventListener('input', () => { document.getElementById('out').textContent = 'VAL:' + box.value; });
        </script>
      </body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const pagePort = (server.address() as { port: number }).port;
    const pageUrl = `http://127.0.0.1:${pagePort}/`;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const bridge = new BrowserBridge({ binaryPath: abBin, profilesDir });
    cleanups.push(() => bridge.dispose());

    const profileId = `real_prof_${Date.now().toString(36)}`;
    const leaseA = await bridge.acquireTabLease({
      profileId,
      sessionId: "sess-1",
      initialUrl: pageUrl,
      allowedDomains: [],
    });
    const leaseB = await bridge.acquireTabLease({
      profileId,
      sessionId: "sess-2",
      initialUrl: "about:blank",
      allowedDomains: [],
    });
    expect(bridge.listLeases(profileId)).toHaveLength(2);

    // Focus input on leaseA and send Chinese text via insert_text (IME path!)
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "click", target: "#box", observe: false });
    await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "insert_text",
      value: "中文远程接管测试",
      observe: false,
    });
    const outText = await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "get_text",
      target: "#out",
      observe: false,
    });
    expect(outText.output).toContain("VAL:中文远程接管测试");

    // Start live stream with real ack pacing and confirm JPEG frame arrives
    const frames: BrowserStreamFrame[] = [];
    await bridge.startStream({
      profileId,
      maxFps: 10,
      onFrame: (f) => {
        frames.push(f);
        bridge.forwardStreamAck(profileId, f.seq);
      },
    });

    const deadline = Date.now() + 6000;
    while (frames.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(frames.length).toBeGreaterThanOrEqual(1);
    expect(Buffer.from(frames[0]!.data, "base64").byteLength).toBeGreaterThan(500);

    await bridge.releaseTabLease(leaseB.leaseId, false);
    await bridge.releaseTabLease(leaseA.leaseId, true);
  }, 30_000);
});
