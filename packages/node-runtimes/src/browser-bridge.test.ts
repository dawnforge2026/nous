import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { BrowserStreamEventSchema, type BrowserStreamEvent, type BrowserStreamFrame } from "@nous/protocol";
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
      try {
        await fn();
      } catch {
        // Ensure remaining teardown steps (bridge.dispose, rmSync) still run
      }
    }
  });

  it("manages 1-Profile Multi-Tab Lease Pool, SSO health probes, and STRICT end-to-end ack forwarding (offline)", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-mock-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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
    const charEvents = receivedOnStream.filter(
      (m) => m.type === "input_keyboard" && m.eventType === "char",
    );
    expect(charEvents.map((m) => m.text).join("")).toBe("你好中文验证码8842");
    expect(recordedCalls.some((c) => c.includes("你好中文验证码8842"))).toBe(false);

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

  it("drives real agent-browser + real Chrome multi-tab lease, Chinese insertText, and real ack stream when available", async (ctx) => {
    const abBin = resolveAgentBrowserBinary([join(REPO_ROOT, "spikes", "node_modules", ".bin")]);
    const chromeBin = findBrowserExecutable();
    if (!abBin || !chromeBin) {
      ctx.skip();
      return;
    }

    const profilesDir = join(tmpdir(), `nous-bp-real-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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

    const deadline = Date.now() + 15_000;
    while (frames.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(frames.length).toBeGreaterThanOrEqual(1);
    expect(Buffer.from(frames[0]!.data, "base64").byteLength).toBeGreaterThan(500);

    await bridge.releaseTabLease(leaseB.leaseId, false);
    await bridge.releaseTabLease(leaseA.leaseId, true);
  }, 60_000);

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
      // `&` parameters survive intact (zero cmd.exe truncation) while sensitive `token=` query param is redacted
      expect(argv).toContain("https://example.com/app?a=1&b=2&token=[REDACTED]");
      expect(openRes.output).not.toContain("token=xyz");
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
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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

  it("v0.7.3 B2 real Chrome hit-counter: first acquireTabLease loads startUrl strictly once with zero ghost blank tabs", async (ctx) => {
    const abBin = resolveAgentBrowserBinary();
    const chromeBin = findBrowserExecutable();
    if (!abBin || !chromeBin) {
      ctx.skip();
      return;
    }

    const profilesDir = join(tmpdir(), `nous-bp-b2-real-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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
    // On busy runners (e.g. Windows CI), `tab new -- <url>` can return slightly before Chrome
    // dispatches the HTTP GET; poll up to 5s for the initial hit, then settle 250ms to catch duplicates.
    const hitDeadline = Date.now() + 5_000;
    while (hitCount < 1 && Date.now() < hitDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 250));
    expect(hitCount).toBe(1);
    expect(lease.targetId).toBeTruthy();

    const afterTabs = await bridge.listTabs(profileId);
    expect(afterTabs.daemonRunning).toBe(true);
    expect(afterTabs.tabs).toHaveLength(1);
    expect(afterTabs.tabs[0]?.leaseId).toBe(lease.leaseId);
    expect(afterTabs.tabs[0]?.owner).toBe("bot");
    expect(afterTabs.tabs[0]?.url).toBe(onceUrl);

    await bridge.releaseTabLease(lease.leaseId, true);
  }, 45_000);

  it("v0.7.3 B3: validates all 23 structured actions argv shapes, Step 0 quirks, screenshot cleanup/limit, network safe-projection, and flag injection guards", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-23-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const actionCalls: string[][] = [];
    const actionStdins: Array<string | undefined> = [];
    let lastScreenshotPath: string | null = null;
    let oversizedScreenshot = false;

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args, _env, opts) {
          const cmd = args.slice(4);
          actionCalls.push(cmd);
          actionStdins.push(opts?.stdin);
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
          if (cmd[0] === "batch" && opts?.stdin?.includes("FAIL_SECRET_PW_999")) {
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
    const lastStdin = () => actionStdins[actionStdins.length - 1];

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
    expect(lastCmd()).toEqual(["--observe", "batch", "--json", "--omit-command"]);
    expect(lastStdin()).toBe(JSON.stringify([["fill", "#q", "--", "hello"]]));

    // Default observe (omitted -> true) MUST pass --observe on outer batch argv and NEVER inside batch item
    await bridge.executeAction({ leaseId: lease.leaseId, action: "fill", target: "#pw", value: "s3cr3t-val" });
    expect(lastCmd()).toEqual(["--observe", "batch", "--json", "--omit-command"]);
    expect(lastCmd().join(" ")).not.toContain("s3cr3t-val");
    const defaultFillBatch = JSON.parse(lastStdin() ?? "[]") as string[][];
    expect(defaultFillBatch).toEqual([["fill", "#pw", "--", "s3cr3t-val"]]);
    expect(defaultFillBatch[0]).not.toContain("--observe");

    // observe: false omits --observe from both outer argv and batch item
    await bridge.executeAction({ leaseId: lease.leaseId, action: "fill", target: "#q", value: "plain", observe: false });
    expect(lastCmd()).toEqual(["batch", "--json", "--omit-command"]);
    expect(lastStdin()).toBe(JSON.stringify([["fill", "#q", "--", "plain"]]));

    await bridge.executeAction({ leaseId: lease.leaseId, action: "insert_text", value: "你好" });
    expect(lastCmd()).toEqual(["batch", "--json", "--omit-command"]);
    expect(lastStdin()).toBe(JSON.stringify([["keyboard", "inserttext", "--", "你好"]]));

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

    // Verified Step 0 quirk #4: `wait` subcommand `--timeout` (clamped <= 180000), never `--fn`
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "wait",
      waitMode: "selector",
      target: "#ready",
      waitState: "visible",
      timeoutMs: 250_000,
    });
    expect(lastCmd()).toEqual(["wait", "#ready", "--state", "visible", "--timeout", "180000"]);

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
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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

  it("v0.7.3 PR-2: supports multi-viewer independent real-ack streaming, enriched tabs/url/status/pointer/frame_clear, viewer cap, and last-viewer stream disable", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-mv-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const perClientAcks = new Map<number, number[]>();
    let clientCounter = 0;
    let leaseLabel = "";
    const captureTs = 1_735_100_000_123;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const streamPort = (wss.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

    wss.on("connection", (ws) => {
      const idx = ++clientCounter;
      const acks: number[] = [];
      perClientAcks.set(idx, acks);

      // Immediately push initial status, tabs (with secret query token), url, pointer, frame_clear, and frame #1
      ws.send(
        JSON.stringify({
          type: "status",
          connected: true,
          screencasting: true,
          recording: false,
          viewportWidth: 1280,
          viewportHeight: 720,
          engine: "chrome",
        }),
      );
      ws.send(
        JSON.stringify({
          type: "tabs",
          timestamp: captureTs,
          tabs: [
            {
              tabId: "t1",
              targetId: "TARGET_BOT_1",
              label: leaseLabel,
              title: "Portal Cookie: sid=secret123",
              url: "https://corp.example.com/app?access_token=super_secret_tok&page=1",
              active: true,
            },
            {
              tabId: "t2",
              targetId: "TARGET_UNMANAGED",
              label: null,
              title: "Docs",
              url: "https://docs.example.com/",
              active: false,
            },
          ],
        }),
      );
      ws.send(
        JSON.stringify({
          type: "url",
          url: "https://corp.example.com/app?token=url_secret_999&view=home",
          timestamp: captureTs + 10,
        }),
      );
      ws.send(
        JSON.stringify({
          type: "pointer",
          x: 42,
          y: 84,
          action: "click",
          label: "Login",
          timestamp: captureTs + 20,
        }),
      );
      ws.send(JSON.stringify({ type: "frame_clear" }));
      ws.send(
        JSON.stringify({
          type: "frame",
          seq: 1,
          data: Buffer.from(`jpeg-client-${idx}-frame-1`).toString("base64"),
          metadata: {
            deviceWidth: 1280,
            deviceHeight: 720,
            offsetTop: 0,
            pageScaleFactor: 1,
            scrollOffsetX: 0,
            scrollOffsetY: 12,
            timestamp: captureTs + 30,
          },
        }),
      );

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as { type?: string; seq?: number };
        if (msg.type === "ack" && typeof msg.seq === "number") {
          acks.push(msg.seq);
          ws.send(
            JSON.stringify({
              type: "frame",
              seq: msg.seq + 1,
              data: Buffer.from(`jpeg-client-${idx}-frame-${msg.seq + 1}`).toString("base64"),
              metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: captureTs + 100 },
            }),
          );
        }
      });
    });

    const cliCalls: string[][] = [];
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args) {
          const cmd = args.slice(4);
          cliCalls.push(cmd);
          if (cmd[0] === "get" && cmd[1] === "cdp-url") {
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
                data: { tabs: [{ tabId: "t1", targetId: "TARGET_BOT_1", label: leaseLabel, url: "https://corp.example.com/app", active: true }] },
              }),
              stderr: "",
            };
          }
          if (cmd[0] === "stream" && cmd[1] === "status") {
            return { stdout: JSON.stringify({ success: true, data: { enabled: true, port: streamPort } }), stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "mv-prof",
      sessionId: "sess-mv",
      initialUrl: "https://corp.example.com/app",
    });
    bridge.pauseLease(lease.leaseId, "tk-mv-1");

    const v1Events: BrowserStreamEvent[] = [];
    const v2Events: BrowserStreamEvent[] = [];
    const v1Frames: BrowserStreamFrame[] = [];
    const v2Frames: BrowserStreamFrame[] = [];

    // Connect viewer 1 (1-arg opts form) and viewer 2 (2-arg form) concurrently
    const start1 = await bridge.startStream({
      profileId: "mv-prof",
      viewerId: "viewer-1",
      maxFps: 15,
      onFrame: (f) => v1Frames.push(f),
      onEvent: (e) => v1Events.push(e),
    });
    const start2 = await bridge.startStream("mv-prof", {
      viewerId: "viewer-2",
      maxFps: 10,
      onFrame: (f) => v2Frames.push(f),
      onEvent: (e) => v2Events.push(e),
    });

    expect(start1).toEqual({ profileId: "mv-prof", viewerId: "viewer-1", streamPort, maxFps: 15 });
    expect(start2).toEqual({ profileId: "mv-prof", viewerId: "viewer-2", streamPort, maxFps: 10 });
    expect(bridge.hasActiveStream("mv-prof")).toBe(true);
    expect(bridge.hasActiveStream("mv-prof", "viewer-1")).toBe(true);
    expect(bridge.hasActiveStream("mv-prof", "viewer-2")).toBe(true);

    await new Promise((r) => setTimeout(r, 80));

    // Every emitted event conforms strictly to BrowserStreamEventSchema
    for (const evt of [...v1Events, ...v2Events]) {
      expect(() => BrowserStreamEventSchema.parse(evt)).not.toThrow();
    }

    // Both viewers received stream_ready + status + enriched tabs + redacted url + pointer + frame_clear + frame #1
    expect(v1Events[0]).toEqual({
      type: "stream_ready",
      profileId: "mv-prof",
      viewerId: "viewer-1",
      streamPort,
    });
    expect(v1Events.some((e) => e.type === "status" && e.connected && e.screencasting)).toBe(true);
    expect(v1Events.some((e) => e.type === "frame_clear")).toBe(true);
    expect(v1Events.some((e) => e.type === "pointer" && e.x === 42 && e.y === 84 && e.action === "click")).toBe(true);

    const v1UrlEvt = v1Events.find((e) => e.type === "url");
    expect(v1UrlEvt?.type === "url" && v1UrlEvt.url).toContain("view=home");
    expect(v1UrlEvt?.type === "url" && v1UrlEvt.url).not.toContain("url_secret_999");

    const v1TabsEvt = v1Events.find((e) => e.type === "tabs");
    expect(v1TabsEvt?.type).toBe("tabs");
    if (v1TabsEvt?.type === "tabs") {
      expect(v1TabsEvt.tabs).toHaveLength(2);
      expect(v1TabsEvt.tabs[0]?.leaseId).toBe(lease.leaseId);
      expect(v1TabsEvt.tabs[0]?.sessionId).toBe("sess-mv");
      expect(v1TabsEvt.tabs[0]?.owner).toBe("bot");
      expect(v1TabsEvt.tabs[0]?.paused).toBe(true);
      expect(v1TabsEvt.tabs[0]?.url).toContain("page=1");
      expect(v1TabsEvt.tabs[0]?.url).not.toContain("super_secret_tok");
      expect(v1TabsEvt.tabs[0]?.title).not.toContain("secret123");
      expect(v1TabsEvt.tabs[1]?.owner).toBe("unmanaged");
      expect(v1TabsEvt.tabs[1]?.paused).toBe(false);
    }

    expect(v1Frames).toHaveLength(1);
    expect(v1Frames[0]?.viewerId).toBe("viewer-1");
    expect(v1Frames[0]?.captureTimestampMs).toBe(captureTs + 30);
    expect(v1Frames[0]?.metadata.captureTimestampMs).toBe(captureTs + 30);
    expect(v2Frames).toHaveLength(1);
    expect(v2Frames[0]?.viewerId).toBe("viewer-2");

    // ZERO fabricated acks before explicit forwardStreamAck!
    expect(perClientAcks.get(1)).toEqual([]);
    expect(perClientAcks.get(2)).toEqual([]);

    // Acking ONLY viewer-1 advances ONLY viewer-1; viewer-2 stays paused at frame 1
    expect(bridge.forwardStreamAck("mv-prof", 1, "viewer-1")).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(v1Frames).toHaveLength(2);
    expect(v1Frames[1]?.seq).toBe(2);
    expect(v2Frames).toHaveLength(1);
    expect(perClientAcks.get(1)).toEqual([1]);
    expect(perClientAcks.get(2)).toEqual([]);

    // Now ack viewer-2 -> viewer-2 advances independently
    expect(bridge.forwardStreamAck("mv-prof", 1, "viewer-2")).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(v2Frames).toHaveLength(2);
    expect(v2Frames[1]?.seq).toBe(2);
    expect(bridge.getStreamStats("mv-prof").viewerCount).toBe(2);
    expect(bridge.getStreamStats("mv-prof", "viewer-1").acksForwarded).toBe(1);

    // Closing viewer-1 keeps viewer-2 alive and does NOT disable upstream stream
    cliCalls.length = 0;
    await bridge.stopStream("mv-prof", "viewer-1");
    expect(bridge.hasActiveStream("mv-prof", "viewer-1")).toBe(false);
    expect(bridge.hasActiveStream("mv-prof", "viewer-2")).toBe(true);
    expect(bridge.hasActiveStream("mv-prof")).toBe(true);
    expect(v1Events.some((e) => e.type === "stream_closed" && e.reason === "stopped")).toBe(true);
    expect(v2Events.some((e) => e.type === "stream_closed")).toBe(false);
    expect(cliCalls.some((c) => c[0] === "stream" && c[1] === "disable")).toBe(false);

    // Viewer-2 continues advancing independently after viewer-1 closed
    expect(bridge.forwardStreamAck("mv-prof", 2, "viewer-2")).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(v2Frames).toHaveLength(3);
    expect(v2Frames[2]?.seq).toBe(3);

    // Cap at MAX_VIEWERS_PER_PROFILE = 8 (viewer-2 is #1; add #2..#8, reject #9)
    for (let i = 3; i <= 9; i++) {
      await bridge.startStream({ profileId: "mv-prof", viewerId: `viewer-${i}` });
    }
    expect(bridge.getStreamStats("mv-prof").viewerCount).toBe(8);
    await expect(
      bridge.startStream({ profileId: "mv-prof", viewerId: "viewer-overflow" }),
    ).rejects.toThrow(/viewer limit \(8\)/i);

    // Replacing an existing viewerId succeeds even at capacity 8
    await expect(
      bridge.startStream({ profileId: "mv-prof", viewerId: "viewer-2" }),
    ).resolves.toMatchObject({ viewerId: "viewer-2" });

    // Stopping all viewers disables upstream stream once last viewer disconnects
    cliCalls.length = 0;
    await bridge.stopStream("mv-prof");
    expect(bridge.hasActiveStream("mv-prof")).toBe(false);
    expect(cliCalls.some((c) => c[0] === "stream" && c[1] === "disable")).toBe(true);
  });

  it("v0.7.3 PR-2 security: strictly drops upstream command/result/clipboard/console/page_error/unknown WS frames", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-allowlist-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const streamPort = (wss.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

    wss.on("connection", (ws) => {
      // Broadcast sensitive/forbidden frames that agent-browser@0.45.1 leaks to all stream clients
      ws.send(
        JSON.stringify({
          type: "command",
          action: "keyboard",
          params: { subaction: "insertText", text: "TOP_SECRET_PASSWORD_12345" },
        }),
      );
      ws.send(
        JSON.stringify({
          type: "result",
          success: true,
          data: { value: "TOP_SECRET_RESULT_VALUE" },
        }),
      );
      ws.send(JSON.stringify({ type: "clipboard", text: "SECRET_CLIPBOARD_TOKEN_99" }));
      ws.send(JSON.stringify({ type: "console", level: "log", text: "Cookie: sid=leaked_cookie" }));
      ws.send(JSON.stringify({ type: "page_error", message: "Authorization: Bearer leaked_jwt" }));
      ws.send(JSON.stringify({ type: "unknown_debug_dump", secret: "SECRET_UNKNOWN_EVENT" }));
      // Followed by allowlisted safe frames
      ws.send(
        JSON.stringify({
          type: "url",
          url: "https://app.example.com/cb?access_token=url_tok_leak&safe=yes",
        }),
      );
      ws.send(
        JSON.stringify({
          type: "frame",
          seq: 1,
          data: Buffer.from("safe-frame").toString("base64"),
          metadata: { deviceWidth: 800, deviceHeight: 600 },
        }),
      );
    });

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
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
    cleanups.push(() => bridge.dispose());

    const events: BrowserStreamEvent[] = [];
    await bridge.startStream({
      profileId: "sec-stream",
      viewerId: "spectator-1",
      onEvent: (e) => events.push(e),
    });

    await new Promise((r) => setTimeout(r, 80));

    const types = events.map((e) => e.type);
    expect(types).toEqual(["stream_ready", "url", "frame"]);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("TOP_SECRET_PASSWORD_12345");
    expect(serialized).not.toContain("TOP_SECRET_RESULT_VALUE");
    expect(serialized).not.toContain("SECRET_CLIPBOARD_TOKEN_99");
    expect(serialized).not.toContain("leaked_cookie");
    expect(serialized).not.toContain("leaked_jwt");
    expect(serialized).not.toContain("SECRET_UNKNOWN_EVENT");
    expect(serialized).not.toContain("url_tok_leak");
    expect(serialized).toContain("safe=yes");
  });

  it("v0.7.3 PR-2 security & IME: zero-argv insert_text (WS code-point char + batch stdin), FIFO order, scrubbed errors, and full mouse/keyboard/touch forwarding", async () => {
    const base = join(tmpdir(), `nous-bp-insert-${Date.now()}`);
    const profilesDir = join(base, "profiles");
    mkdirSync(base, { recursive: true });
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const receivedWs: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const streamPort = (wss.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        receivedWs.push(JSON.parse(raw.toString("utf-8")) as Record<string, unknown>);
      });
    });

    const cliInvocations: Array<{ args: string[]; stdin?: string }> = [];
    const fifoOrder: string[] = [];
    let failNextBatch: "throw" | "json_error" | null = null;

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args, _env, opts) {
          cliInvocations.push({ args, stdin: opts?.stdin });
          if (args.includes("stream") && args.includes("status")) {
            return { stdout: JSON.stringify({ success: true, data: { enabled: true, port: streamPort } }), stderr: "" };
          }
          if (args.includes("batch")) {
            if (failNextBatch === "throw") {
              failNextBatch = null;
              throw new Error(`Command failed for stdin=${opts?.stdin ?? ""}`);
            }
            if (failNextBatch === "json_error") {
              failNextBatch = null;
              return {
                stdout: JSON.stringify([{ index: 0, success: false, error: `Rejected ${opts?.stdin ?? ""}` }]),
                stderr: "",
              };
            }
            const label = opts?.stdin?.includes("FIRST_LINE") ? "first" : "second";
            fifoOrder.push(`start:${label}`);
            if (label === "first") {
              await new Promise((r) => setTimeout(r, 40));
            }
            fifoOrder.push(`end:${label}`);
            return { stdout: JSON.stringify([{ index: 0, success: true }]), stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    await bridge.startStream({ profileId: "ime-prof", viewerId: "v-ime" });
    cliInvocations.length = 0;

    // 1. Full mouse, keyboard (with commands + windowsVirtualKeyCode), and touch forwarding
    expect(
      await bridge.forwardStreamInput(
        "ime-prof",
        {
          type: "input_mouse",
          eventType: "mouseWheel",
          x: 100,
          y: 200,
          button: "none",
          buttons: 0,
          deltaX: 0,
          deltaY: 120,
          modifiers: 2,
        },
        "v-ime",
      ),
    ).toBe(true);
    expect(
      await bridge.forwardStreamInput(
        "ime-prof",
        {
          type: "input_keyboard",
          eventType: "keyDown",
          key: "a",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          modifiers: 4,
          commands: ["selectAll"],
        },
        "v-ime",
      ),
    ).toBe(true);
    expect(
      await bridge.forwardStreamInput(
        "ime-prof",
        {
          type: "input_touch",
          eventType: "touchStart",
          touchPoints: [{ x: 50, y: 60 }],
          modifiers: 0,
        },
        "v-ime",
      ),
    ).toBe(true);

    // 2. Single-line CJK + surrogate-pair emoji ("秘密密码🚀") -> code-point chunked WS char (0 CLI spawns!)
    await bridge.forwardStreamInput("ime-prof", { type: "insert_text", text: "秘密密码🚀" }, "v-ime");
    await new Promise((r) => setTimeout(r, 60));

    expect(cliInvocations).toHaveLength(0);
    expect(receivedWs.some((m) => m.type === "input_mouse" && m.deltaY === 120 && m.modifiers === 2)).toBe(true);
    expect(
      receivedWs.some(
        (m) =>
          m.type === "input_keyboard" &&
          m.eventType === "keyDown" &&
          m.windowsVirtualKeyCode === 65 &&
          Array.isArray(m.commands) &&
          m.commands[0] === "selectAll",
      ),
    ).toBe(true);
    expect(receivedWs.some((m) => m.type === "input_touch" && m.eventType === "touchStart")).toBe(true);

    const charMsgs = receivedWs.filter((m) => m.type === "input_keyboard" && m.eventType === "char");
    expect(charMsgs.map((m) => m.text)).toEqual(["秘", "密", "密", "码", "🚀"]);
    // Every char payload is strictly <= 2 UTF-16 code units (under Chromium UChar[4] cap)
    for (const msg of charMsgs) {
      expect(String(msg.text).length).toBeLessThanOrEqual(2);
    }

    // 3. Multi-line text -> piped via stdin to `batch --json --omit-command`, NEVER in argv, serialized FIFO
    const p1 = bridge.forwardStreamInput(
      "ime-prof",
      { type: "insert_text", text: "FIRST_LINE\nSECRET_MULTI_1" },
      "v-ime",
    );
    const p2 = bridge.forwardStreamInput(
      "ime-prof",
      { type: "insert_text", text: "SECOND_LINE\nSECRET_MULTI_2" },
      "v-ime",
    );
    await Promise.all([p1, p2]);

    expect(fifoOrder).toEqual(["start:first", "end:first", "start:second", "end:second"]);
    expect(cliInvocations).toHaveLength(2);
    expect(cliInvocations[0]?.args.slice(4)).toEqual(["batch", "--json", "--omit-command"]);
    expect(cliInvocations[0]?.args.join(" ")).not.toContain("SECRET_MULTI_1");
    expect(cliInvocations[0]?.stdin).toBe(
      JSON.stringify([["keyboard", "inserttext", "--", "FIRST_LINE\nSECRET_MULTI_1"]]),
    );

    // 3b. Long single-line paste (> 256 chars) also routes through batch stdin (never argv)
    const longPaste = `SECRET_LONG_${"x".repeat(260)}`;
    await bridge.forwardStreamInput("ime-prof", { type: "insert_text", text: longPaste }, "v-ime");
    expect(cliInvocations).toHaveLength(3);
    expect(cliInvocations[2]?.args.slice(4)).toEqual(["batch", "--json", "--omit-command"]);
    expect(cliInvocations[2]?.args.join(" ")).not.toContain("SECRET_LONG_");
    expect(cliInvocations[2]?.stdin).toBe(
      JSON.stringify([["keyboard", "inserttext", "--", longPaste]]),
    );

    // 4. Error scrubbing on both thrown errors and JSON batch failure: NEVER echo secret!
    failNextBatch = "throw";
    const err1 = await bridge
      .forwardStreamInput("ime-prof", { type: "insert_text", text: "LINE1\nULTRA_SECRET_PW_999" }, "v-ime")
      .catch((e: Error) => e);
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as Error).message).toBe("Browser text input failed");
    expect((err1 as Error).message).not.toContain("ULTRA_SECRET_PW_999");

    failNextBatch = "json_error";
    const err2 = await bridge
      .forwardStreamInput("ime-prof", { type: "insert_text", text: "LINE1\nULTRA_SECRET_PW_888" }, "v-ime")
      .catch((e: Error) => e);
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as Error).message).toBe("Browser text input failed");
    expect((err2 as Error).message).not.toContain("ULTRA_SECRET_PW_888");

    // 5. Real subprocess stdin piping verification (zero mock executor): verifies stdin carries secret & argv does not
    const captureFile = join(base, "real-stdin-capture.json");
    const realBatchScript = join(base, "fake-batch-ab.mjs");
    writeFileSync(
      realBatchScript,
      `import { writeFileSync } from "node:fs";
       const chunks = [];
       process.stdin.on("data", (c) => chunks.push(c));
       process.stdin.on("end", () => {
         const stdin = Buffer.concat(chunks).toString("utf-8");
         writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));
         process.stdout.write(JSON.stringify([{ index: 0, success: true }]));
       });\n`,
    );
    const realStdinBridge = new BrowserBridge({
      binaryPath: realBatchScript,
      profilesDir: join(base, "real-stdin-profiles"),
    });
    cleanups.push(() => realStdinBridge.dispose());

    await realStdinBridge.forwardStreamInput("no-ws-prof", {
      type: "insert_text",
      text: "REAL_SUBPROC_SECRET_密码🚀",
    });
    const captured = JSON.parse(
      (await import("node:fs")).readFileSync(captureFile, "utf-8"),
    ) as { argv: string[]; stdin: string };
    expect(captured.argv.slice(4)).toEqual(["batch", "--json", "--omit-command"]);
    expect(captured.argv.join(" ")).not.toContain("REAL_SUBPROC_SECRET");
    expect(captured.stdin).toBe(
      JSON.stringify([["keyboard", "inserttext", "--", "REAL_SUBPROC_SECRET_密码🚀"]]),
    );
  });

  it("v0.7.3 PR-2 control: lock-free pauseLease/resumeLease, focusTab, closeTab, navigateProfile, and same-tab probeSsoHealth", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-ctrl-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    let releaseSlowAction!: () => void;
    let slowActionStarted!: () => void;
    const slowStartedPromise = new Promise<void>((r) => {
      slowActionStarted = r;
    });
    const calls: string[][] = [];
    let currentTabUrl = "https://corp.example.com/dashboard";
    const tabMap = new Map<string, { tabId: string; targetId: string; label: string; url: string; active: boolean }>();
    let seq = 0;

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args) {
          const cmd = args.slice(4);
          calls.push(cmd);
          if (cmd[0] === "get" && cmd[1] === "cdp-url") {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/1" } }), stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "new") {
            const label = cmd[cmd.indexOf("--label") + 1]!;
            const url = cmd[cmd.length - 1]!;
            seq += 1;
            tabMap.set(label, { tabId: `t${seq}`, targetId: `T_${seq}`, label, url, active: true });
            currentTabUrl = url;
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "list") {
            return { stdout: JSON.stringify({ success: true, data: { tabs: [...tabMap.values()] } }), stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "close") {
            const handle = cmd[2]!;
            for (const [k, v] of tabMap.entries()) {
              if (k === handle || v.targetId === handle || v.tabId === handle) {
                tabMap.delete(k);
              }
            }
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "wait") {
            slowActionStarted();
            await new Promise<void>((r) => {
              releaseSlowAction = r;
            });
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "open") {
            currentTabUrl = cmd[cmd.length - 1]!;
            return { stdout: "OPENED", stderr: "" };
          }
          if (cmd[0] === "back") {
            currentTabUrl = "https://corp.example.com/prev?token=secret_prev&p=1";
            return { stdout: "BACK", stderr: "" };
          }
          if (cmd[0] === "get" && cmd[1] === "url") {
            return { stdout: currentTabUrl, stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "ctrl-prof",
      sessionId: "sess-ctrl",
      initialUrl: "https://corp.example.com/dashboard",
    });

    // 1. pauseLease / resumeLease MUST NOT block on withProfileLock (zero deadlock!)
    const slowWait = bridge.executeAction({
      leaseId: lease.leaseId,
      action: "wait",
      waitMode: "load",
      loadState: "load",
    });
    await slowStartedPromise;

    // While withProfileLock is actively held by slowWait, pauseLease completes synchronously!
    const paused = bridge.pauseLease(lease.leaseId, "takeover-1");
    expect(paused).toEqual({ leaseId: lease.leaseId, paused: true, takeoverId: "takeover-1" });
    expect(bridge.isLeasePaused(lease.leaseId)).toBe(true);
    expect(bridge.listLeases("ctrl-prof")[0]?.paused).toBe(true);
    expect(bridge.listLeases("ctrl-prof")[0]?.takeoverId).toBe("takeover-1");

    // Idle reaper skips paused leases
    expect(await bridge.reapIdleLeases(1, Date.now() + 100_000)).toEqual([]);

    // Mismatched takeoverId does NOT clear active pause; matching takeoverId DOES
    expect(bridge.resumeLease(lease.leaseId, "stale-takeover")).toEqual({
      leaseId: lease.leaseId,
      paused: true,
    });
    expect(bridge.isLeasePaused(lease.leaseId)).toBe(true);

    releaseSlowAction();
    await slowWait;

    // listTabs reflects paused=true before resume and paused=false after resume
    const tabsWhilePaused = await bridge.listTabs("ctrl-prof");
    expect(tabsWhilePaused.tabs[0]?.paused).toBe(true);

    expect(bridge.resumeLease(lease.leaseId, "takeover-1")).toEqual({
      leaseId: lease.leaseId,
      paused: false,
    });
    expect(bridge.isLeasePaused(lease.leaseId)).toBe(false);
    const tabsAfterResume = await bridge.listTabs("ctrl-prof");
    expect(tabsAfterResume.tabs[0]?.paused).toBe(false);

    // 2. Same-tab probeSsoHealth({ leaseId }) probes in-place WITHOUT opening/closing a temp tab
    calls.length = 0;
    currentTabUrl = "https://corp.example.com/dashboard";
    const inPlaceHealthy = await bridge.probeSsoHealth({
      profileId: "ctrl-prof",
      leaseId: lease.leaseId,
      checkUrl: "https://corp.example.com/dashboard",
      loginUrlPattern: "/login",
    });
    expect(inPlaceHealthy.status).toBe("healthy");
    expect(calls.some((c) => c[0] === "tab" && c[1] === "new")).toBe(false);
    expect(calls.some((c) => c[0] === "tab" && c[1] === "close")).toBe(false);
    expect(calls.some((c) => c[0] === "open")).toBe(false);
    expect(bridge.listLeases("ctrl-prof")).toHaveLength(1);

    // When tab URL differs from checkUrl, navigates in-place on the SAME lease tab and keeps lease alive
    calls.length = 0;
    currentTabUrl = "https://sso.example.com/login";
    const inPlaceNav = await bridge.probeSsoHealth({
      profileId: "ctrl-prof",
      leaseId: lease.leaseId,
      checkUrl: "https://corp.example.com/dashboard",
      loginUrlPattern: "/login",
    });
    expect(inPlaceNav.status).toBe("healthy");
    expect(calls.some((c) => c[0] === "open" && c[2] === "https://corp.example.com/dashboard")).toBe(true);
    expect(calls.some((c) => c[0] === "tab" && c[1] === "new")).toBe(false);
    expect(calls.some((c) => c[0] === "tab" && c[1] === "close")).toBe(false);
    expect(bridge.listLeases("ctrl-prof")).toHaveLength(1);

    // 3. navigateProfile: rejects javascript:/file: schemes; supports open/back/forward/reload
    await expect(
      bridge.navigateProfile({ profileId: "ctrl-prof", action: "open", url: "javascript:alert(1)" }),
    ).rejects.toThrow(BrowserGuardError);
    await expect(
      bridge.navigateProfile({ profileId: "ctrl-prof", action: "open", url: "file:///etc/passwd" }),
    ).rejects.toThrow(BrowserGuardError);

    const navOpen = await bridge.navigateProfile({
      profileId: "ctrl-prof",
      leaseId: lease.leaseId,
      action: "open",
      url: "https://corp.example.com/settings?token=nav_secret&tab=2",
    });
    expect(navOpen.url).toContain("tab=2");
    expect(navOpen.url).not.toContain("nav_secret");

    const navBack = await bridge.navigateProfile({
      profileId: "ctrl-prof",
      action: "back",
    });
    expect(navBack.action).toBe("back");
    expect(navBack.url).toContain("p=1");
    expect(navBack.url).not.toContain("secret_prev");

    // 4. focusTab & closeTab (with flag guard + lease/pause cleanup)
    await expect(bridge.focusTab("ctrl-prof", "--bad")).rejects.toThrow(/must not start with "-"/);
    await expect(bridge.closeTab("ctrl-prof", "--bad")).rejects.toThrow(/must not start with "-"/);

    const focused = await bridge.focusTab("ctrl-prof", "T_1");
    expect(focused).toEqual({ profileId: "ctrl-prof", target: "T_1", focused: true });

    // Closing unmanaged tab returns releasedLeaseId: undefined
    const closedUnmanaged = await bridge.closeTab("ctrl-prof", "t99");
    expect(closedUnmanaged).toEqual({ profileId: "ctrl-prof", target: "t99", closed: true });
    expect(bridge.listLeases("ctrl-prof")).toHaveLength(1);

    // Closing leased tab by targetId cleans up lease AND pause state
    bridge.pauseLease(lease.leaseId, "takeover-2");
    const closedLeased = await bridge.closeTab("ctrl-prof", "T_1");
    expect(closedLeased).toEqual({
      profileId: "ctrl-prof",
      target: "T_1",
      closed: true,
      releasedLeaseId: lease.leaseId,
    });
    expect(bridge.listLeases("ctrl-prof")).toHaveLength(0);
    expect(bridge.isLeasePaused(lease.leaseId)).toBe(false);
  });

  it("skips redundant tab switches on same lease to preserve @eN refs while strictly switching on interleaved leases, focusTab, closeTab, releaseTabLease, probeSsoHealth, and daemon errors", async () => {
    const profilesDir = join(tmpdir(), `nous-bp-tab-track-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const cmds: string[][] = [];
    const labelByLeaseUrl = new Map<string, string>();
    const tabMap = new Map<string, { tabId: string; targetId: string; label: string; url: string; active: boolean }>();
    let seq = 0;
    let failNextActionWithDaemonError = false;

    const stripSessionPrefix = (args: string[]): string[] => {
      let i = 0;
      while (i < args.length) {
        if (args[i] === "--session" || args[i] === "--profile" || args[i] === "--allowed-domains") {
          i += 2;
        } else {
          break;
        }
      }
      return args.slice(i);
    };

    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: {
        async run(args) {
          const cmd = stripSessionPrefix(args);
          cmds.push(cmd);
          if (cmd[0] === "get" && cmd[1] === "cdp-url") {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/1" } }), stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "new") {
            const label = cmd[cmd.indexOf("--label") + 1]!;
            const url = cmd[cmd.length - 1]!;
            seq += 1;
            labelByLeaseUrl.set(url, label);
            for (const t of tabMap.values()) t.active = false;
            tabMap.set(label, { tabId: `t${seq}`, targetId: `T_${seq}`, label, url, active: true });
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "list") {
            return { stdout: JSON.stringify({ success: true, data: { tabs: [...tabMap.values()] } }), stderr: "" };
          }
          if (cmd[0] === "tab" && cmd[1] === "close") {
            const handle = cmd[2]!;
            for (const [k, v] of tabMap.entries()) {
              if (k === handle || v.targetId === handle || v.tabId === handle) {
                tabMap.delete(k);
              }
            }
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "tab") {
            const target = cmd[1]!;
            for (const t of tabMap.values()) {
              t.active = t.label === target || t.targetId === target || t.tabId === target;
            }
            return { stdout: "OK", stderr: "" };
          }
          if (cmd[0] === "get" && cmd[1] === "url") {
            const active = [...tabMap.values()].find((t) => t.active);
            return { stdout: active?.url ?? "https://app.example.com/", stderr: "" };
          }
          if (failNextActionWithDaemonError) {
            failNextActionWithDaemonError = false;
            throw new Error("agent-browser failed (1): daemon socket disconnected");
          }
          if (cmd[0] === "snapshot") {
            return { stdout: '- textbox "Name" [ref=e1]\n- button "Save" [ref=e2]', stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    // 1. Single lease: snapshot -> fill @e1 -> click @e2 MUST emit ZERO redundant `tab <label>` calls
    const leaseA = await bridge.acquireTabLease({
      profileId: "shared-prof",
      sessionId: "sess-a",
      initialUrl: "https://app.example.com/a",
    });
    const labelA = labelByLeaseUrl.get("https://app.example.com/a")!;
    expect(labelA).toBeTruthy();

    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "fill", target: "@e1", value: "hello", observe: false });
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "click", target: "@e2", observe: false });
    expect(cmds).toEqual([
      ["snapshot", "-i"],
      ["batch", "--json", "--omit-command"],
      ["click", "--", "@e2"],
    ]);

    // 2. Acquire leaseB on the SAME profile -> active tab becomes labelB
    const leaseB = await bridge.acquireTabLease({
      profileId: "shared-prof",
      sessionId: "sess-b",
      initialUrl: "https://app.example.com/b",
    });
    const labelB = labelByLeaseUrl.get("https://app.example.com/b")!;
    expect(labelB).toBeTruthy();
    expect(labelB).not.toBe(labelA);

    // Consecutive actions on leaseB skip redundant tab switch
    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseB.leaseId, action: "snapshot" });
    await bridge.executeAction({ leaseId: leaseB.leaseId, action: "click", target: "@e2", observe: false });
    expect(cmds).toEqual([
      ["snapshot", "-i"],
      ["click", "--", "@e2"],
    ]);

    // Switching back to leaseA MUST emit `tab <labelA>` once, then subsequent fill/click skip it
    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "fill", target: "@e1", value: "world", observe: false });
    expect(cmds).toEqual([
      ["tab", labelA],
      ["snapshot", "-i"],
      ["batch", "--json", "--omit-command"],
    ]);

    // Interleaving back to leaseB MUST emit `tab <labelB>` once
    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseB.leaseId, action: "fill", target: "@e1", value: "b-val", observe: false });
    expect(cmds).toEqual([
      ["tab", labelB],
      ["batch", "--json", "--omit-command"],
    ]);

    // 3. focusTab to a leased tab updates tracker; focusTab to an unmanaged tab invalidates tracker
    cmds.length = 0;
    await bridge.focusTab("shared-prof", leaseA.leaseId);
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds).toEqual([
      ["tab", labelA],
      ["snapshot", "-i"],
    ]);

    cmds.length = 0;
    await bridge.focusTab("shared-prof", "unmanaged_tab_99");
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds).toEqual([
      ["tab", "unmanaged_tab_99"],
      ["tab", labelA],
      ["snapshot", "-i"],
    ]);

    // 4. probeSsoHealth (in-place on leaseB while leaseA is focused) switches tracker to leaseB
    cmds.length = 0;
    await bridge.probeSsoHealth({
      profileId: "shared-prof",
      leaseId: leaseB.leaseId,
      checkUrl: "https://app.example.com/b",
      loginUrlPattern: "/login",
    });
    // leaseB is now active so acting on leaseB skips tab switch; acting on leaseA must switch back
    await bridge.executeAction({ leaseId: leaseB.leaseId, action: "snapshot" });
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds.filter((c) => c[0] === "tab" && c[1] === labelB)).toHaveLength(1);
    expect(cmds.filter((c) => c[0] === "tab" && c[1] === labelA)).toHaveLength(1);

    // 5. probeSsoHealth (temporary probe tab without leaseId) clears tracker after closing probe tab
    await bridge.probeSsoHealth({
      profileId: "shared-prof",
      checkUrl: "https://app.example.com/sso-check",
      loginUrlPattern: "/login",
    });
    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds).toEqual([
      ["tab", labelA],
      ["snapshot", "-i"],
    ]);

    // 6. closeTab invalidates tracker so next action on remaining leaseA re-focuses explicitly
    cmds.length = 0;
    await bridge.closeTab("shared-prof", "unmanaged_tab_99");
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds).toEqual([
      ["tab", "close", "unmanaged_tab_99"],
      ["tab", labelA],
      ["snapshot", "-i"],
    ]);

    // 7. releaseTabLease invalidates tracker so next action on remaining leaseA re-focuses explicitly
    await bridge.releaseTabLease(leaseB.leaseId, false);
    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds).toEqual([
      ["tab", labelA],
      ["snapshot", "-i"],
    ]);

    // 8. Daemon disconnect error clears tracker so recovery action re-focuses explicitly
    failNextActionWithDaemonError = true;
    await expect(
      bridge.executeAction({ leaseId: leaseA.leaseId, action: "click", target: "@e2", observe: false }),
    ).rejects.toThrow(/disconnected/);
    cmds.length = 0;
    await bridge.executeAction({ leaseId: leaseA.leaseId, action: "snapshot" });
    expect(cmds).toEqual([
      ["tab", labelA],
      ["snapshot", "-i"],
    ]);

    // 9. Ephemeral lease also skips redundant tab switches across snapshot -> fill -> click
    const ephLease = await bridge.acquireTabLease({
      profileId: "eph-prof",
      sessionId: "sess-eph",
      initialUrl: "https://app.example.com/eph",
      ephemeral: true,
    });
    cmds.length = 0;
    await bridge.executeAction({ leaseId: ephLease.leaseId, action: "snapshot" });
    await bridge.executeAction({ leaseId: ephLease.leaseId, action: "fill", target: "@e1", value: "eph", observe: false });
    await bridge.executeAction({ leaseId: ephLease.leaseId, action: "click", target: "@e2", observe: false });
    expect(cmds).toEqual([
      ["snapshot", "-i"],
      ["batch", "--json", "--omit-command"],
      ["click", "--", "@e2"],
    ]);
  });

  it("real Chrome @eN ref lifecycle: snapshot -> fill @eN (Chinese) -> click @eM preserves refs without redundant tab switches", async (ctx) => {
    const abBin = resolveAgentBrowserBinary([join(REPO_ROOT, "spikes", "node_modules", ".bin")]);
    const chromeBin = findBrowserExecutable();
    if (!abBin || !chromeBin) {
      ctx.skip();
      return;
    }

    const profilesDir = join(tmpdir(), `nous-bp-refs-real-${Date.now()}`);
    cleanups.push(() => rmSync(profilesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const server = createServer((_req, res) => {
      // Simulate a slight response delay (like busy CI runners / real network) to verify
      // acquireTabLease waits for initial navigation to commit before returning.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Ref Test</title></head><body>
          <label for="cn-input">Message Input</label>
          <input id="cn-input" type="text" aria-label="Message Input" placeholder="Type here" />
          <button id="submit-btn" type="button">Submit Form</button>
          <div id="dom-result">INITIAL</div>
          <script>
            document.getElementById('submit-btn').addEventListener('click', () => {
              const val = document.getElementById('cn-input').value;
              document.getElementById('dom-result').textContent = 'SUBMITTED:' + val;
            });
          </script>
        </body></html>`);
      }, 250);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const pagePort = (server.address() as { port: number }).port;
    const pageUrl = `http://127.0.0.1:${pagePort}/`;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const bridge = new BrowserBridge({ binaryPath: abBin, profilesDir });
    cleanups.push(() => bridge.dispose());

    const profileId = `real_refs_${Date.now().toString(36)}`;
    const leaseA = await bridge.acquireTabLease({
      profileId,
      sessionId: "sess-refs-a",
      initialUrl: pageUrl,
    });
    // Also acquire a sibling lease on the same profile to exercise switching back to leaseA
    const leaseB = await bridge.acquireTabLease({
      profileId,
      sessionId: "sess-refs-b",
      initialUrl: "about:blank",
    });

    // Snapshot leaseA (switches from leaseB -> leaseA once), then use @eN refs directly
    const snap = await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "snapshot",
    });

    const inputRefMatch = /textbox[^\n]*\[ref=(e\d+)\]/i.exec(snap.output);
    const buttonRefMatch = /button[^\n]*Submit Form[^\n]*\[ref=(e\d+)\]/i.exec(snap.output);
    expect(inputRefMatch?.[1]).toBeTruthy();
    expect(buttonRefMatch?.[1]).toBeTruthy();

    const inputRef = `@${inputRefMatch![1]}`;
    const buttonRef = `@${buttonRefMatch![1]}`;

    // Fill using @eN ref with Chinese text — would 100% fail if a redundant `tab <label>` wiped refs!
    await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "fill",
      target: inputRef,
      value: "中文引用保活测试_2026",
      observe: false,
    });

    // Click submit button using @eM ref from the SAME snapshot!
    await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "click",
      target: buttonRef,
      observe: false,
    });

    const domRes = await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "get_text",
      target: "#dom-result",
      observe: false,
    });
    expect(domRes.output).toContain("SUBMITTED:中文引用保活测试_2026");

    await bridge.releaseTabLease(leaseB.leaseId, false);
    await bridge.releaseTabLease(leaseA.leaseId, true);
  }, 45_000);
});
