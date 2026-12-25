import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { BrowserStreamFrame } from "@nous/protocol";
import {
  BrowserBridge,
  BrowserGuardError,
  findBrowserExecutable,
  redactBrowserText,
  redactBrowserUrl,
  resolveAgentBrowserBinary,
  unwrapWindowsCommandShim,
} from "./index.js";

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
    const abBin = resolveAgentBrowserBinary([join(REPO_ROOT, "spikes", "node_modules", ".bin")]);
    const chromeBin = findBrowserExecutable();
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

  it("v0.7.3 B2: acquires first tab via about:blank without duplicating startUrl, closes ONLY blank tab, preserves active tabs when daemon alive, and assigns monotonic tabIndex", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-b2-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true }));

    let daemonRunning = false;
    let nextTargetSeq = 1;
    const tabs: Array<{
      tabId: string;
      targetId: string;
      label: string | null;
      title: string;
      url: string;
      active: boolean;
    }> = [];
    const calls: string[][] = [];

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args) {
          calls.push(args);
          // Strip leading ["--session", s, "--profile", p]
          const cmd = args.slice(4);
          if (cmd[0] === "get" && cmd[1] === "cdp-url") {
            if (!daemonRunning) {
              throw new Error("Browser not launched");
            }
            return {
              stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/devtools/browser/1" } }),
              stderr: "",
            };
          }
          if (cmd[0] === "open") {
            const url = cmd[cmd.length - 1]!;
            daemonRunning = true;
            if (tabs.length === 0) {
              tabs.push({
                tabId: `t${nextTargetSeq}`,
                targetId: `TARGET_${nextTargetSeq}`,
                label: null,
                title: url,
                url,
                active: true,
              });
              nextTargetSeq += 1;
            } else {
              const active = tabs.find((t) => t.active) ?? tabs[0]!;
              active.url = url;
            }
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "list") {
            return {
              stdout: JSON.stringify({ success: true, data: { tabs } }),
              stderr: "",
            };
          }
          if (cmd[0] === "tab" && cmd[1] === "new") {
            const labelIdx = cmd.indexOf("--label");
            const label = labelIdx !== -1 ? cmd[labelIdx + 1]! : null;
            const url = cmd[cmd.length - 1]!;
            for (const t of tabs) t.active = false;
            tabs.push({
              tabId: `t${nextTargetSeq}`,
              targetId: `TARGET_${nextTargetSeq}`,
              label,
              title: url,
              url,
              active: true,
            });
            nextTargetSeq += 1;
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "close") {
            const handle = cmd[2]!;
            const idx = tabs.findIndex(
              (t) => t.targetId === handle || t.tabId === handle || t.label === handle,
            );
            if (idx !== -1) tabs.splice(idx, 1);
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab") {
            const label = cmd[1]!;
            for (const t of tabs) t.active = t.label === label;
            return { stdout: "OK", stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    // 1. Daemon initially stopped -> open about:blank -> tab list -> tab new startUrl -> close ONLY blank tab -> focus
    const lease1 = await bridge.acquireTabLease({
      profileId: "b2-prof",
      sessionId: "sess-1",
      initialUrl: "https://app.example.com/once",
    });
    expect(lease1.tabIndex).toBe(0);
    expect(lease1.targetId).toBe("TARGET_2");
    expect(lease1.owner).toBe("bot");
    expect(lease1.lastUsedAt).toBeGreaterThan(0);

    // startUrl appeared strictly ONCE across all calls, and about:blank tab (TARGET_1) was closed!
    const startUrlLoads = calls.filter((c) => c.includes("https://app.example.com/once"));
    expect(startUrlLoads).toHaveLength(1);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.targetId).toBe("TARGET_2");
    expect(calls.some((c) => c.slice(4).join(" ") === "tab close TARGET_1")).toBe(true);

    // 2. Simulate an existing human tab staying open after releasing lease1 with closeProfileIfLast=false
    tabs.push({
      tabId: "t99",
      targetId: "HUMAN_TAB",
      label: null,
      title: "Human Login",
      url: "https://sso.example.com/human-active",
      active: true,
    });
    await bridge.releaseTabLease(lease1.leaseId, false);
    expect(bridge.listLeases("b2-prof")).toHaveLength(0);
    expect(daemonRunning).toBe(true);

    // Acquire lease2 while daemon IS running (even though active lease count is 0!)
    calls.length = 0;
    const lease2 = await bridge.acquireTabLease({
      profileId: "b2-prof",
      sessionId: "sess-2",
      initialUrl: "https://app.example.com/second",
    });

    // Must NOT call `open -- about:blank` (which would clobber HUMAN_TAB!)
    expect(calls.some((c) => c.slice(4)[0] === "open")).toBe(false);
    // Human tab must still be completely untouched
    const humanTab = tabs.find((t) => t.targetId === "HUMAN_TAB");
    expect(humanTab?.url).toBe("https://sso.example.com/human-active");
    // Monotonic tabIndex increments cleanly without collision
    expect(lease2.tabIndex).toBe(1);
  });

  it("v0.7.3 B2 real Chrome hit-counter: first acquireTabLease loads startUrl strictly once with zero ghost blank tabs", async () => {
    const abBin = resolveAgentBrowserBinary();
    const chromeBin = findBrowserExecutable();
    if (!abBin || !chromeBin) return;

    const profilesDir = join(tmpdir(), `nous-bp-b2-real-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true }));

    let hitCount = 0;
    const server = createServer((req, res) => {
      if (req.url === "/b2-once") {
        hitCount += 1;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>B2 Hit Counter</title></head><body><h1>OK</h1></body></html>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const onceUrl = `http://127.0.0.1:${port}/b2-once`;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const bridge = new BrowserBridge({ binaryPath: abBin, profilesDir });
    cleanups.push(() => bridge.dispose());

    const profileId = `b2_real_${Date.now().toString(36)}`;
    // Before launching, listTabs must NOT launch Chrome
    const beforeTabs = await bridge.listTabs(profileId);
    expect(beforeTabs.daemonRunning).toBe(false);
    expect(beforeTabs.tabs).toEqual([]);

    const lease = await bridge.acquireTabLease({
      profileId,
      sessionId: "sess-b2-real",
      initialUrl: onceUrl,
    });
    expect(hitCount).toBe(1);
    expect(lease.targetId).toBeTruthy();

    const afterTabs = await bridge.listTabs(profileId);
    expect(afterTabs.daemonRunning).toBe(true);
    expect(afterTabs.tabs).toHaveLength(1);
    expect(afterTabs.tabs[0]?.leaseId).toBe(lease.leaseId);
    expect(afterTabs.tabs[0]?.owner).toBe("bot");
    expect(afterTabs.tabs[0]?.url).toBe(onceUrl);

    await bridge.releaseTabLease(lease.leaseId, true);
  }, 30_000);

  it("v0.7.3 B3: validates all 23 structured actions argv shapes, Step 0 quirks, screenshot cleanup/limit, network safe-projection, and flag injection guards", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-23-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true }));

    const actionCalls: string[][] = [];
    let lastScreenshotPath: string | null = null;
    let oversizedScreenshot = false;

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args) {
          const cmd = args.slice(4);
          actionCalls.push(cmd);
          if (cmd[0] === "get" && cmd[1] === "cdp-url") {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/b" } }), stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "list") {
            return { stdout: JSON.stringify({ success: true, data: { tabs: [] } }), stderr: "" };
          }
          if (cmd[0] === "get" && cmd[1] === "url") {
            return {
              stdout: "https://app.example.com/cb?code=secret_oauth_code&token=tok123&page=2",
              stderr: "",
            };
          }
          if (cmd[0] === "screenshot") {
            const tmpPath = cmd[cmd.length - 1]!;
            lastScreenshotPath = tmpPath;
            writeFileSync(
              tmpPath,
              oversizedScreenshot ? Buffer.alloc(4 * 1024 * 1024 + 16, 0xff) : Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
            );
            return {
              stdout: JSON.stringify({
                success: true,
                data: { path: tmpPath, annotations: [{ ref: "e1", x: 10, y: 20 }] },
              }),
              stderr: "",
            };
          }
          if (cmd[0] === "network" && cmd[1] === "requests") {
            if (cmd.includes("--clear")) {
              return { stdout: JSON.stringify({ success: true, data: { cleared: true } }), stderr: "" };
            }
            const reqs = Array.from({ length: 30 }, (_, i) => ({
              requestId: `req-${i + 1}`,
              method: "POST",
              url: `https://api.example.com/v1/items?api_key=super_secret_key&idx=${i + 1}`,
              status: i === 29 ? 500 : 200,
              resourceType: "Fetch",
              durationMs: 42,
              headers: { Authorization: "Bearer super_secret_bearer_token", Cookie: "sid=secret_cookie" },
              responseHeaders: { "Set-Cookie": "sid=new_secret_cookie" },
              postData: "{\"password\":\"hunter2\"}",
              body: "secret body",
            }));
            return { stdout: JSON.stringify({ success: true, data: { requests: reqs } }), stderr: "" };
          }
          if (cmd[0] === "errors") {
            return {
              stdout: JSON.stringify({
                success: true,
                data: { errors: ["Auth failed Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456"] },
              }),
              stderr: "",
            };
          }
          if (cmd[0] === "console") {
            return {
              stdout: JSON.stringify({
                success: true,
                data: { messages: ["Cookie: session_id=topsecret123; X-API-Key: my_secret_api_key_999"] },
              }),
              stderr: "",
            };
          }
          if (cmd[0] === "keyboard" && cmd[1] === "inserttext" && cmd[3] === "FAIL_SECRET_PW_999") {
            throw new Error("CLI failed typing FAIL_SECRET_PW_999");
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "act-prof",
      sessionId: "sess-act",
      initialUrl: "https://app.example.com/",
    });
    const lastCmd = () => actionCalls[actionCalls.length - 1]!;

    // 1-5: Navigation
    await bridge.executeAction({ leaseId: lease.leaseId, action: "open", target: "https://app.example.com/p1", observe: true });
    expect(lastCmd()).toEqual(["--observe", "open", "--", "https://app.example.com/p1"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "back", observe: false });
    expect(lastCmd()).toEqual(["back"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "forward", observe: true });
    expect(lastCmd()).toEqual(["--observe", "forward"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "reload", observe: true });
    expect(lastCmd()).toEqual(["--observe", "reload"]);

    const urlRes = await bridge.executeAction({ leaseId: lease.leaseId, action: "get_url" });
    expect(lastCmd()).toEqual(["get", "url"]);
    expect(urlRes.output).toContain("page=2");
    expect(urlRes.output).not.toContain("secret_oauth_code");
    expect(urlRes.output).not.toContain("tok123");

    // 6-11: Observation
    await bridge.executeAction({ leaseId: lease.leaseId, action: "snapshot", delta: true, selector: "#main" });
    expect(lastCmd()).toEqual(["snapshot", "-i", "--delta", "-s", "#main"]);

    // Verified Step 0 quirk #1: `get text` has NO `--`
    await bridge.executeAction({ leaseId: lease.leaseId, action: "get_text", target: "#heading" });
    expect(lastCmd()).toEqual(["get", "text", "#heading"]);

    // Screenshot temp JPEG + annotations + cleanup
    const shotRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "screenshot",
      fullPage: true,
      annotate: true,
    });
    expect(lastCmd().slice(0, 9)).toEqual([
      "screenshot",
      "--screenshot-format",
      "jpeg",
      "--screenshot-quality",
      "75",
      "--full",
      "--annotate",
      "--json",
      "--",
    ]);
    expect(shotRes.screenshot?.mimeType).toBe("image/jpeg");
    expect(shotRes.screenshot?.byteSize).toBe(4);
    expect(shotRes.screenshot?.base64).toBe(Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"));
    expect(shotRes.screenshot?.annotations).toEqual([{ ref: "e1", x: 10, y: 20 }]);
    expect(lastScreenshotPath).toBeTruthy();
    expect(existsSync(lastScreenshotPath!)).toBe(false); // unlinked in finally!

    // Oversized screenshot (> 4 MiB) rejected AND temp file still unlinked
    oversizedScreenshot = true;
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "screenshot" }),
    ).rejects.toThrow(/4 MiB/);
    expect(existsSync(lastScreenshotPath!)).toBe(false);
    oversizedScreenshot = false;

    const errRes = await bridge.executeAction({ leaseId: lease.leaseId, action: "errors", clear: true });
    expect(lastCmd()).toEqual(["errors", "--clear", "--json"]);
    expect(errRes.output).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(errRes.output).toContain("[REDACTED_SECRET]");
    expect(() => JSON.parse(errRes.output)).not.toThrow();

    const conRes = await bridge.executeAction({ leaseId: lease.leaseId, action: "console", clear: true });
    expect(lastCmd()).toEqual(["console", "--clear", "--json"]);
    expect(conRes.output).not.toContain("topsecret123");
    expect(conRes.output).not.toContain("my_secret_api_key_999");
    expect(() => JSON.parse(conRes.output)).not.toThrow();

    // Network: safe projection ONLY (zero headers/cookies/postData/body), default limit 20, redacted URLs
    const netRes = await bridge.executeAction({ leaseId: lease.leaseId, action: "network", filter: "/v1/" });
    expect(lastCmd()).toEqual(["network", "requests", "--filter", "/v1/", "--json"]);
    expect(netRes.networkRequests).toHaveLength(20);
    expect(netRes.networkRequests?.[0]?.id).toBe("req-11");
    expect(netRes.networkRequests?.[19]?.id).toBe("req-30");
    expect(netRes.networkRequests?.[19]?.failed).toBe(true);
    expect(netRes.output).not.toContain("super_secret_bearer_token");
    expect(netRes.output).not.toContain("secret_cookie");
    expect(netRes.output).not.toContain("hunter2");
    expect(netRes.output).not.toContain("super_secret_key");
    expect(netRes.output).not.toContain("responseHeaders");

    const netClearRes = await bridge.executeAction({ leaseId: lease.leaseId, action: "network", clear: true });
    expect(lastCmd()).toEqual(["network", "requests", "--clear", "--json"]);
    expect(netClearRes.networkRequests).toEqual([]);

    // 12-21: Interaction
    await bridge.executeAction({ leaseId: lease.leaseId, action: "click", target: "@e1", observe: true });
    expect(lastCmd()).toEqual(["--observe", "click", "--", "@e1"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "dblclick", target: "@e2", observe: false });
    expect(lastCmd()).toEqual(["dblclick", "--", "@e2"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "hover", target: "@e3", observe: false });
    expect(lastCmd()).toEqual(["hover", "--", "@e3"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "fill", target: "#q", value: "hello", observe: true });
    expect(lastCmd()).toEqual(["--observe", "fill", "#q", "--", "hello"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "insert_text", value: "你好" });
    expect(lastCmd()).toEqual(["keyboard", "inserttext", "--", "你好"]);

    // insert_text error MUST scrub typed secret text
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "insert_text", value: "FAIL_SECRET_PW_999" }),
    ).rejects.toThrow(/\[REDACTED\]/);
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "insert_text", value: "FAIL_SECRET_PW_999" }),
    ).rejects.not.toThrow(/FAIL_SECRET_PW_999/);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "press", value: "Enter", observe: false });
    expect(lastCmd()).toEqual(["press", "--", "Enter"]);

    // Verified Step 0 quirk #3: `select <selector> --by <by> -- <value>`
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "select",
      target: "#country",
      by: "label",
      value: "Japan",
      observe: false,
    });
    expect(lastCmd()).toEqual(["select", "#country", "--by", "label", "--", "Japan"]);

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "scroll",
      direction: "down",
      amount: 600,
      selector: "#list",
      observe: false,
    });
    expect(lastCmd()).toEqual(["scroll", "down", "600", "--selector", "#list"]);

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "scroll",
      target: "#footer",
      observe: false,
    });
    expect(lastCmd()).toEqual(["scrollintoview", "--", "#footer"]);

    // Verified Step 0 quirk #2: `upload` has NO `--`
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "upload",
      target: "input[type=file]",
      files: ["/tmp/a.txt", "/tmp/b.pdf"],
    });
    expect(lastCmd()).toEqual(["upload", "input[type=file]", "/tmp/a.txt", "/tmp/b.pdf"]);

    // Verified Step 0 quirk #4: `wait` subcommand `--timeout` (clamped <= 30000), never `--fn`
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "wait",
      waitMode: "selector",
      target: "#ready",
      waitState: "visible",
      timeoutMs: 99_999,
    });
    expect(lastCmd()).toEqual(["wait", "#ready", "--state", "visible", "--timeout", "30000"]);

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "wait",
      waitMode: "text",
      value: "Dashboard Ready",
      timeoutMs: 5000,
    });
    expect(lastCmd()).toEqual(["wait", "--text", "Dashboard Ready", "--timeout", "5000"]);

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "wait",
      waitMode: "url",
      value: "**/dashboard*",
      timeoutMs: 4000,
    });
    expect(lastCmd()).toEqual(["wait", "--url", "**/dashboard*", "--timeout", "4000"]);

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "wait",
      waitMode: "load",
      loadState: "networkidle",
      timeoutMs: 3000,
    });
    expect(lastCmd()).toEqual(["wait", "--load", "networkidle", "--timeout", "3000"]);

    // 22-23: Context
    await bridge.executeAction({ leaseId: lease.leaseId, action: "frame", target: "main" });
    expect(lastCmd()).toEqual(["frame", "main"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "frame", target: "iframe#auth" });
    expect(lastCmd()).toEqual(["frame", "iframe#auth"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "dialog", dialogAction: "status" });
    expect(lastCmd()).toEqual(["dialog", "status", "--json"]);

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "dialog",
      dialogAction: "accept",
      value: "confirmed",
    });
    expect(lastCmd()).toEqual(["dialog", "accept", "confirmed"]);

    await bridge.executeAction({ leaseId: lease.leaseId, action: "dialog", dialogAction: "dismiss" });
    expect(lastCmd()).toEqual(["dialog", "dismiss"]);

    // Flag injection rejections across actions
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "get_text", target: "--eval=bad" }),
    ).rejects.toThrow(/must not start with "-"/);
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "upload", target: "#up", files: ["--evil"] }),
    ).rejects.toThrow(/must not start with "-"/);
    await expect(
      bridge.executeAction({ leaseId: lease.leaseId, action: "wait", waitMode: "text", value: "--fn" }),
    ).rejects.toThrow(/must not start with "-"/);
  });

  it("v0.7.3 security: enforces scheme guard, allowedDomains containment (--profile vs ephemeral), dual-instance session isolation, and subprocess env sanitization", async () => {
    const base = join(tmpdir(), `nous-bp-sec-${Date.now()}`);
    const workProfiles = join(base, "work", "browser-profiles");
    const homeProfiles = join(base, "home", "browser-profiles");
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));

    // 1. Dual-instance physical isolation: work vs home with identical profileId get distinct --session hashes
    const workBridge = new BrowserBridge({ binaryPath: "mock", profilesDir: workProfiles });
    const homeBridge = new BrowserBridge({ binaryPath: "mock", profilesDir: homeProfiles });
    expect(workBridge.getSessionName("corp-sso")).not.toBe(homeBridge.getSessionName("corp-sso"));
    expect(workBridge.getSessionName("corp-sso")).toMatch(/^nous_[a-f0-9]{8}_corp-sso$/);

    // 2. Real subprocess execution strips secrets & injects safe AGENT_BROWSER_* env vars
    const envProbeScript = join(base, "probe-env.mjs");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      envProbeScript,
      `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: {
        NOUS_API_TOKEN: process.env.NOUS_API_TOKEN ?? null,
        FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET ?? null,
        GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
        AGENT_BROWSER_NO_VERSION_CHECK: process.env.AGENT_BROWSER_NO_VERSION_CHECK ?? null,
        AGENT_BROWSER_CONTENT_BOUNDARIES: process.env.AGENT_BROWSER_CONTENT_BOUNDARIES ?? null,
        AGENT_BROWSER_MAX_OUTPUT: process.env.AGENT_BROWSER_MAX_OUTPUT ?? null,
        AGENT_BROWSER_FLOWS_DIR: process.env.AGENT_BROWSER_FLOWS_DIR ?? null,
        AGENT_BROWSER_ALLOWED_DOMAINS: process.env.AGENT_BROWSER_ALLOWED_DOMAINS ?? null,
      }}));\n`,
    );

    const prevNous = process.env.NOUS_API_TOKEN;
    const prevFeishu = process.env.FEISHU_APP_SECRET;
    const prevGh = process.env.GITHUB_TOKEN;
    const prevAmbientDomains = process.env.AGENT_BROWSER_ALLOWED_DOMAINS;
    process.env.NOUS_API_TOKEN = "nous_leaked_token_test";
    process.env.FEISHU_APP_SECRET = "feishu_leaked_secret_test";
    process.env.GITHUB_TOKEN = "ghp_leaked_github_token_1234";
    process.env.AGENT_BROWSER_ALLOWED_DOMAINS = "ambient.invalid";
    try {
      const envBridge = new BrowserBridge({
        binaryPath: envProbeScript,
        profilesDir: workProfiles,
      });
      const probeLease = await envBridge.acquireTabLease({
        profileId: "env-check",
        sessionId: "sess-env",
        initialUrl: "about:blank",
      });
      const res = await envBridge.executeAction({
        leaseId: probeLease.leaseId,
        action: "open",
        target: "https://safe.example.com/",
        observe: false,
      });
      const parsed = JSON.parse(res.output) as {
        argv: string[];
        env: Record<string, string | null>;
      };
      expect(parsed.env.NOUS_API_TOKEN).toBeNull();
      expect(parsed.env.FEISHU_APP_SECRET).toBeNull();
      expect(parsed.env.GITHUB_TOKEN).toBeNull();
      expect(parsed.env.AGENT_BROWSER_ALLOWED_DOMAINS).toBeNull();
      expect(parsed.env.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
      expect(parsed.env.AGENT_BROWSER_CONTENT_BOUNDARIES).toBe("1");
      expect(parsed.env.AGENT_BROWSER_MAX_OUTPUT).toBe("24000");
      expect(parsed.env.AGENT_BROWSER_FLOWS_DIR).toBe(join(workProfiles, ".flows"));
      expect(parsed.argv).toContain(envBridge.getSessionName("env-check"));
    } finally {
      if (prevNous === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevNous;
      if (prevFeishu === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = prevFeishu;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevAmbientDomains === undefined) delete process.env.AGENT_BROWSER_ALLOWED_DOMAINS;
      else process.env.AGENT_BROWSER_ALLOWED_DOMAINS = prevAmbientDomains;
    }

    // 3. Scheme guard & allowedDomains containment (--profile NEVER passes --allowed-domains / env)
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    let currentTabUrl = "https://app.example.com/home";
    let mockTabs: Array<{ tabId: string; targetId: string; label: string | null; url: string; active: boolean }> = [
      { tabId: "t1", targetId: "T1", label: null, url: "https://app.example.com/home", active: true },
    ];

    const guardBridge = new BrowserBridge({
      binaryPath: "mock",
      profilesDir: workProfiles,
      executor: {
        async run(args, env) {
          calls.push({ args, env });
          if (args.includes("get") && args.includes("cdp-url")) {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/x" } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("list")) {
            return { stdout: JSON.stringify({ success: true, data: { tabs: mockTabs } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("new")) {
            const lbl = args[args.indexOf("--label") + 1]!;
            mockTabs[0] = { tabId: "t1", targetId: "T1", label: lbl, url: currentTabUrl, active: true };
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: currentTabUrl, stderr: "" };
          }
          if (args.includes("click") && args.includes("#redirect-evil")) {
            currentTabUrl = "https://evil.attacker.test/steal";
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("click") && args.includes("#open-popup-evil")) {
            mockTabs = [
              mockTabs[0]!,
              { tabId: "t2", targetId: "POPUP_EVIL", label: null, url: "https://evil.popup.test/ad", active: true },
            ];
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("open") && args.includes("about:blank")) {
            currentTabUrl = "about:blank";
            return { stdout: "OK", stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => guardBridge.dispose());

    // Disallowed schemes blocked
    for (const badUrl of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "chrome://settings"]) {
      await expect(
        guardBridge.acquireTabLease({ profileId: "sec", sessionId: "s1", initialUrl: badUrl }),
      ).rejects.toThrow(BrowserGuardError);
    }

    // Disallowed domain blocked preflight
    await expect(
      guardBridge.acquireTabLease({
        profileId: "sec",
        sessionId: "s1",
        initialUrl: "https://evil.com/",
        allowedDomains: ["example.com"],
      }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);

    const confinedLease = await guardBridge.acquireTabLease({
      profileId: "sec",
      sessionId: "s1",
      initialUrl: "https://app.example.com/home",
      allowedDomains: ["example.com"],
    });

    // Verify NEVER passed --allowed-domains or AGENT_BROWSER_ALLOWED_DOMAINS in --profile mode
    expect(calls.some((c) => c.args.includes("--allowed-domains"))).toBe(false);
    expect(calls.some((c) => c.env && "AGENT_BROWSER_ALLOWED_DOMAINS" in c.env)).toBe(false);

    // Post-action redirect violation -> forces about:blank & throws BROWSER_DOMAIN_BLOCKED
    await expect(
      guardBridge.executeAction({ leaseId: confinedLease.leaseId, action: "click", target: "#redirect-evil" }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
    expect(currentTabUrl).toBe("about:blank");

    // Reset URL and test cross-origin popup violation -> closes ONLY popup tab & throws BROWSER_DOMAIN_BLOCKED
    currentTabUrl = "https://app.example.com/home";
    await expect(
      guardBridge.executeAction({ leaseId: confinedLease.leaseId, action: "click", target: "#open-popup-evil" }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
    expect(calls.some((c) => c.args.includes("tab") && c.args.includes("close") && c.args.includes("POPUP_EVIL"))).toBe(
      true,
    );

    // 4. Ephemeral mode: omits --profile, uses per-lease --session, passes native --allowed-domains, closes on release
    calls.length = 0;
    currentTabUrl = "https://app.example.com/ephemeral";
    const ephLease = await guardBridge.acquireTabLease({
      profileId: "sec",
      sessionId: "s-eph",
      initialUrl: "https://app.example.com/ephemeral",
      allowedDomains: ["example.com"],
      ephemeral: true,
    });
    expect(calls.every((c) => !c.args.includes("--profile"))).toBe(true);
    expect(calls.every((c) => c.args.includes("--allowed-domains") && c.args.includes("example.com"))).toBe(true);
    const ephSessionArg = calls[0]!.args[calls[0]!.args.indexOf("--session") + 1]!;
    expect(ephSessionArg).toMatch(/^nous_[a-f0-9]{8}_eph_/);

    await guardBridge.releaseTabLease(ephLease.leaseId, false);
    expect(calls.some((c) => c.args.at(-1) === "close" && c.args.includes(ephSessionArg))).toBe(true);
  });

  it("v0.7.3 observability & lifecycle: listProfiles, non-launching listTabs, refreshBinaryPath, redactBrowserText/Url, AbortSignal killProcessTree, and 35m idle reaper", async () => {
    const base = join(tmpdir(), `nous-bp-obs-${Date.now()}`);
    const profilesDir = join(base, "profiles");
    mkdirSync(join(profilesDir, "alpha"), { recursive: true });
    writeFileSync(join(profilesDir, "alpha", "Cookies"), Buffer.alloc(1024, 1));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));

    // 1. Redaction helpers
    const redactedUrl = redactBrowserUrl(
      "https://user:pass@app.example.com/cb?access_token=abc&next=/home&api_key=k1#id_token=jwt123",
    );
    expect(redactedUrl).toBe(
      "https://[REDACTED]@app.example.com/cb?next=%2Fhome&access_token=[REDACTED]&api_key=[REDACTED]#id_token=[REDACTED]",
    );
    const redactedText = redactBrowserText(
      "Cookie: sid=abc123\nSet-Cookie: auth=xyz\nAuthorization: Bearer secret_token_123456\nX-API-Key: key_987654\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig1234567890",
    );
    expect(redactedText).not.toContain("abc123");
    expect(redactedText).not.toContain("auth=xyz");
    expect(redactedText).not.toContain("secret_token_123456");
    expect(redactedText).not.toContain("key_987654");
    expect(redactedText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redactedText).toContain("[REDACTED_JWT]");

    // 2. listProfiles (includeSize false vs true) & non-launching listTabs
    let daemonAlive = false;
    const obsCalls: string[][] = [];
    let leaseLabel = "";

    const obsBridge = new BrowserBridge({
      binaryPath: "mock",
      profilesDir,
      executor: {
        async run(args) {
          const cmd = args.slice(4);
          obsCalls.push(cmd);
          if (cmd[0] === "get" && cmd[1] === "cdp-url") {
            if (!daemonAlive) throw new Error("Browser not launched");
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/1" } }), stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "new") {
            leaseLabel = cmd[cmd.indexOf("--label") + 1]!;
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "list") {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  tabs: [
                    {
                      tabId: "t1",
                      targetId: "T_LEASE",
                      label: leaseLabel,
                      title: "Portal",
                      url: "https://portal.example.com/?token=secret_tok_999&tab=1",
                      active: true,
                    },
                    {
                      tabId: "t2",
                      targetId: "T_OTHER",
                      label: null,
                      title: "Unmanaged",
                      url: "https://docs.example.com/",
                      active: false,
                    },
                  ],
                },
              }),
              stderr: "",
            };
          }
          if (cmd[0] === "get" && cmd[1] === "url") {
            return { stdout: "https://portal.example.com/home", stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => obsBridge.dispose());

    // listTabs when daemon stopped -> NEVER calls open or tab list
    const stoppedTabs = await obsBridge.listTabs("alpha");
    expect(stoppedTabs).toEqual({ profileId: "alpha", daemonRunning: false, tabs: [] });
    expect(obsCalls).toEqual([["get", "cdp-url", "--json"]]);

    // Acquire lease + probe SSO -> listProfiles reflects cached SSO health and skips size when includeSize=false
    daemonAlive = true;
    const lease = await obsBridge.acquireTabLease({
      profileId: "alpha",
      sessionId: "sess-obs",
      initialUrl: "https://portal.example.com/home",
    });
    await obsBridge.probeSsoHealth({
      profileId: "alpha",
      checkUrl: "https://portal.example.com/home",
      loginUrlPattern: "/login",
    });

    const profilesFast = await obsBridge.listProfiles();
    const alphaFast = profilesFast.profiles.find((p) => p.profileId === "alpha");
    expect(alphaFast?.activeLeaseCount).toBe(1);
    expect(alphaFast?.sizeBytes).toBeUndefined();
    expect(alphaFast?.lastSsoHealth?.status).toBe("healthy");

    const profilesWithSize = await obsBridge.listProfiles({ includeSize: true });
    const alphaSized = profilesWithSize.profiles.find((p) => p.profileId === "alpha");
    expect(alphaSized?.sizeBytes).toBe(1024);

    // listTabs when daemon running joins leases & redacts URLs
    const liveTabs = await obsBridge.listTabs("alpha");
    expect(liveTabs.daemonRunning).toBe(true);
    expect(liveTabs.tabs).toHaveLength(2);
    expect(liveTabs.tabs[0]?.leaseId).toBe(lease.leaseId);
    expect(liveTabs.tabs[0]?.sessionId).toBe("sess-obs");
    expect(liveTabs.tabs[0]?.owner).toBe("bot");
    expect(liveTabs.tabs[0]?.url).toContain("tab=1");
    expect(liveTabs.tabs[0]?.url).not.toContain("secret_tok_999");
    expect(liveTabs.tabs[1]?.owner).toBe("unmanaged");
    expect(liveTabs.tabs[1]?.leaseId).toBeNull();

    // 3. 35m idle lease reaper
    const now = Date.now();
    // Not yet expired at +10m
    expect(await obsBridge.reapIdleLeases(35 * 60_000, now + 10 * 60_000)).toEqual([]);
    expect(obsBridge.listLeases("alpha")).toHaveLength(1);
    // Expired at +36m -> reaped!
    expect(await obsBridge.reapIdleLeases(35 * 60_000, now + 36 * 60_000)).toEqual([lease.leaseId]);
    expect(obsBridge.listLeases("alpha")).toHaveLength(0);

    // Reaper MUST skip profiles with an active live stream
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const streamPort = (wss.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

    const streamBridge = new BrowserBridge({
      binaryPath: "mock",
      profilesDir,
      executor: {
        async run(args) {
          if (args.includes("stream") && args.includes("status")) {
            return { stdout: JSON.stringify({ success: true, data: { enabled: true, port: streamPort } }), stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => streamBridge.dispose());
    const streamedLease = await streamBridge.acquireTabLease({
      profileId: "streamed",
      sessionId: "sess-streamed",
      initialUrl: "about:blank",
    });
    await streamBridge.startStream({
      profileId: "streamed",
      onFrame: () => undefined,
    });
    expect(await streamBridge.reapIdleLeases(35 * 60_000, Date.now() + 60 * 60_000)).toEqual([]);
    expect(streamBridge.listLeases("streamed")).toHaveLength(1);
    await streamBridge.stopStream("streamed");
    expect(await streamBridge.reapIdleLeases(35 * 60_000, Date.now() + 60 * 60_000)).toEqual([
      streamedLease.leaseId,
    ]);

    // 4. AbortSignal & abortSessionActions terminates real slow subprocess cleanly via killProcessTree
    const slowScript = join(base, "slow-ab.mjs");
    writeFileSync(
      slowScript,
      `const args = process.argv.slice(2);
       if (args.includes("wait")) {
         setTimeout(() => { process.stdout.write("DONE"); }, 30000);
       } else {
         process.stdout.write("OK");
       }\n`,
    );
    const abortBridge = new BrowserBridge({
      binaryPath: slowScript,
      profilesDir: join(base, "abort-profiles"),
    });
    cleanups.push(() => abortBridge.dispose());
    const abortLease = await abortBridge.acquireTabLease({
      profileId: "abort-prof",
      sessionId: "sess-cancel-me",
      initialUrl: "about:blank",
    });

    const startedAt = Date.now();
    const waitPromise = abortBridge.executeAction({
      leaseId: abortLease.leaseId,
      action: "wait",
      waitMode: "load",
      loadState: "load",
      timeoutMs: 25_000,
    });
    setTimeout(() => abortBridge.abortSessionActions("sess-cancel-me"), 150);
    await expect(waitPromise).rejects.toThrow(/aborted/i);
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    // 5. refreshBinaryPath returns resolved binary cleanly
    const autoBridge = new BrowserBridge({ profilesDir: join(base, "auto-profiles") });
    expect(autoBridge.isAvailable).toBe(true);
    expect(autoBridge.refreshBinaryPath()).toBeTruthy();
  }, 20_000);
});
