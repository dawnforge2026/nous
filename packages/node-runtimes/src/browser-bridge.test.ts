import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { BrowserStreamFrame } from "@nous/protocol";
import { BrowserBridge, findExecutableOnPath, unwrapWindowsCommandShim } from "./index.js";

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

  it("P0-3: unwraps Windows .cmd shims with shell=false, preserves & in URLs, rejects non-Node .bat, locks probeSsoHealth with tab switch, and guards leading-hyphen args", async () => {
    const workDir = join(tmpdir(), `nous-bp-p03-${Date.now()}`);
    mkdirSync(join(workDir, "node_modules", "agent-browser", "bin"), { recursive: true });
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    // 1. Windows .cmd shim unwrapping -> direct node <entry.js> (never shell: true)
    const fakeEntryJs = join(workDir, "node_modules", "agent-browser", "bin", "cli.js");
    writeFileSync(
      fakeEntryJs,
      `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
      "utf-8",
    );
    const fakeCmdShim = join(workDir, "agent-browser.cmd");
    writeFileSync(
      fakeCmdShim,
      `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\agent-browser\\bin\\cli.js" %*\r\n`,
      "utf-8",
    );

    const unwrapped = unwrapWindowsCommandShim(fakeCmdShim, {
      platform: "win32",
      nodeExecPath: process.execPath,
      rejectUnwrappedBatch: true,
    });
    expect(unwrapped.command).toBe(process.execPath);
    expect(unwrapped.argsPrefix).toEqual([fakeEntryJs]);

    // Non-Node raw .bat file MUST be rejected when rejectUnwrappedBatch=true (never fall back to cmd.exe!)
    const rawBat = join(workDir, "unsafe.bat");
    writeFileSync(rawBat, "@echo off\r\necho dangerous %*\r\n", "utf-8");
    expect(() =>
      unwrapWindowsCommandShim(rawBat, { platform: "win32", rejectUnwrappedBatch: true }),
    ).toThrow(/Refusing to execute non-Node Windows batch shim/);

    // 2. Real subprocess execution (without custom executor!) preserves `&` query parameters verbatim
    if (process.platform === "win32") {
      const realShimBridge = new BrowserBridge({
        binaryPath: fakeCmdShim,
        profilesDir: join(workDir, "profiles-win"),
      });
      const urlWithAmpersand = "https://example.com/app?a=1&b=2&token=xyz";
      const lease = await realShimBridge.acquireTabLease({
        profileId: "win-amp",
        sessionId: "s-amp",
        initialUrl: urlWithAmpersand,
      });
      const openRes = await realShimBridge.executeAction({
        leaseId: lease.leaseId,
        action: "open",
        target: urlWithAmpersand,
        observe: false,
      });
      const argv = JSON.parse(openRes.output) as string[];
      expect(argv).toContain(urlWithAmpersand);
      expect(argv).toContain("--");
    }

    // 3. probeSsoHealth MUST acquire withProfileLock and focus ["tab", lease.label] BEFORE ["get", "url"]
    //    so concurrent sibling actions on the same profile NEVER cause cross-tab URL misreads!
    let focusedTab = "";
    const tabUrls = new Map<string, string>();
    const trace: string[] = [];

    const concurrentBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: join(workDir, "profiles-conc"),
      executor: {
        async run(args) {
          const tabNewIdx = args.indexOf("--label");
          if (args.includes("tab") && args.includes("new") && tabNewIdx !== -1) {
            const label = args[tabNewIdx + 1]!;
            const url = args[args.length - 1]!;
            tabUrls.set(label, url);
            focusedTab = label;
            trace.push(`tab:new:${label}`);
            return { stdout: "OK", stderr: "" };
          }
          const tabIdx = args.indexOf("tab");
          if (tabIdx !== -1 && args[tabIdx + 1] !== "new" && args[tabIdx + 1] !== "close") {
            const label = args[tabIdx + 1]!;
            focusedTab = label;
            trace.push(`tab:focus:${label}`);
            // Small delay inside lock to prove sibling action waits until probeSsoHealth completes!
            await new Promise((r) => setTimeout(r, 25));
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("get") && args.includes("url")) {
            trace.push(`get:url:${focusedTab}`);
            return { stdout: tabUrls.get(focusedTab) ?? "about:blank", stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => concurrentBridge.dispose());

    const activeLease = await concurrentBridge.acquireTabLease({
      profileId: "shared-sso",
      sessionId: "sess-active",
      initialUrl: "https://sso.example.com/login?other-tab",
    });

    // Launch probeSsoHealth AND a concurrent sibling action targeting the expired-looking tab simultaneously
    const [probeRes] = await Promise.all([
      concurrentBridge.probeSsoHealth({
        profileId: "shared-sso",
        checkUrl: "https://corp.example.com/dashboard?a=1&b=2",
        loginUrlPattern: "/login",
      }),
      concurrentBridge.executeAction({
        leaseId: activeLease.leaseId,
        action: "snapshot",
      }),
    ]);

    expect(probeRes.status).toBe("healthy");
    expect(probeRes.currentUrl).toBe("https://corp.example.com/dashboard?a=1&b=2");
    // Verify the trace shows tab:focus:<probeLabel> immediately followed by get:url:<probeLabel>
    const getUrlIdx = trace.findIndex((t) => t.startsWith("get:url:"));
    expect(getUrlIdx).toBeGreaterThan(0);
    const probedLabel = trace[getUrlIdx]!.slice("get:url:".length);
    expect(trace[getUrlIdx - 1]).toBe(`tab:focus:${probedLabel}`);

    // 4. Reject leading-hyphen target args to prevent CLI flag confusion
    await expect(
      concurrentBridge.executeAction({
        leaseId: activeLease.leaseId,
        action: "open",
        target: "--session=evil",
      }),
    ).rejects.toThrow(/must not start with "-"/);
  });
});
