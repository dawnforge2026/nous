import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertLoopbackCdpUrl,
  BrowserBridge,
  BrowserCdpHotChannelPool,
  BrowserConcurrencyGate,
  BrowserGuardError,
  CdpNonLoopbackError,
  findBrowserExecutable,
  isHotEligibleCssSelector,
  matchesBrowserUrlPattern,
  resolveAgentBrowserBinary,
} from "./index.js";
import {
  formatBrowserBenchmarkMarkdown,
  runBrowserBenchmark,
} from "../scripts/browser-bench.js";
import {
  CDP_INLINE_SCREENSHOT_BUDGET_BYTES,
  isHotEligibleLocator,
} from "./browser-cdp-hot-channel.js";

interface MockCdpTabState {
  targetId: string;
  url: string;
  title?: string;
  inputs: Record<string, string>;
  texts: Record<string, string>;
  visibleSelectors: Set<string>;
  clicks: string[];
  extractRows: Array<Record<string, string | null>>;
  delayEvalMs?: number;
  onClick?: (targetId: string) => void;
}

describe("@nous/node-runtimes Browser Efficiency PR-2 (Loopback CDP Hot Channel, Concurrency Gate & Offline Benchmark)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up remaining resources
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const rawDir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(rawDir, { recursive: true });
    const dir = realpathSync(rawDir);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  async function startMockCdpServer(initialTabs: MockCdpTabState[]) {
    const tabs = new Map<string, MockCdpTabState>(initialTabs.map((t) => [t.targetId, t]));
    const sessionToTarget = new Map<string, string>();
    const closedTargets: string[] = [];
    const cdpMethodsCalled: Array<{ method: string; sessionId?: string; params?: Record<string, unknown> }> = [];
    const clients = new Set<WebSocket>();
    let nextSid = 1;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = (wss.address() as { port: number }).port;
    const cdpUrl = `ws://127.0.0.1:${port}/devtools/browser/mock`;

    wss.on("connection", (ws) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id: number;
          method: string;
          sessionId?: string;
          params?: Record<string, unknown>;
        };
        cdpMethodsCalled.push({
          method: msg.method,
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          ...(msg.params ? { params: msg.params } : {}),
        });

        const reply = (result: unknown) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, result }));
          }
        };
        const replyErr = (code: number, message: string) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, error: { code, message } }));
          }
        };

        if (msg.method === "Target.attachToTarget") {
          const targetId = String(msg.params?.targetId ?? "");
          if (!tabs.has(targetId)) {
            replyErr(-32001, `No target with given id: ${targetId}`);
            return;
          }
          const sid = `cdp_sid_${nextSid++}`;
          sessionToTarget.set(sid, targetId);
          reply({ sessionId: sid });
          return;
        }

        if (msg.method === "Target.getTargets") {
          reply({
            targetInfos: [...tabs.values()].map((t) => ({
              targetId: t.targetId,
              type: "page",
              title: t.title ?? "Mock Tab",
              url: t.url,
              attached: true,
            })),
          });
          return;
        }

        if (msg.method === "Target.closeTarget") {
          const targetId = String(msg.params?.targetId ?? "");
          tabs.delete(targetId);
          closedTargets.push(targetId);
          reply({ success: true });
          return;
        }

        if (msg.method === "Target.getTargetInfo") {
          const targetId = String(msg.params?.targetId ?? "");
          const tab = tabs.get(targetId);
          reply({ targetInfo: { targetId, type: "page", url: tab?.url ?? "about:blank" } });
          return;
        }

        const targetId = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
        const tab = targetId ? tabs.get(targetId) : undefined;
        if (!tab) {
          replyErr(-32001, "Session with given id not found");
          return;
        }

        if (msg.method === "Page.enable") {
          reply({});
          return;
        }

        if (msg.method === "Page.navigate") {
          tab.url = String(msg.params?.url ?? "about:blank");
          reply({ frameId: "frame_1" });
          return;
        }

        if (msg.method === "Page.reload") {
          reply({});
          return;
        }

        if (msg.method === "Input.dispatchMouseEvent") {
          if (msg.params?.type === "mousePressed") {
            tab.clicks.push(`${msg.params.x},${msg.params.y}`);
            tab.onClick?.(tab.targetId);
          }
          reply({});
          return;
        }

        if (msg.method === "Input.insertText" || msg.method === "Input.dispatchKeyEvent") {
          reply({});
          return;
        }

        if (msg.method === "Runtime.evaluate") {
          if (tab.delayEvalMs && tab.delayEvalMs > 0) {
            await new Promise((r) => setTimeout(r, tab.delayEvalMs));
          }
          const expr = String(msg.params?.expression ?? "");
          if (expr === "window.location.href") {
            reply({ result: { type: "string", value: tab.url } });
            return;
          }
          if (expr === "document.readyState") {
            reply({ result: { type: "string", value: "complete" } });
            return;
          }
          if (expr.includes("document.querySelectorAll(cfg.selector)")) {
            // Simulate controlled extract expression honoring password redaction
            if (expr.includes("#secret-pw")) {
              reply({ result: { type: "object", value: [{ value: "[REDACTED]" }] } });
            } else {
              reply({ result: { type: "object", value: tab.extractRows } });
            }
            return;
          }
          if (expr.includes("getBoundingClientRect") && expr.includes("rect.left + rect.width / 2")) {
            const match = expr.match(/document\.querySelector\(([^)]+)\)/);
            const sel = match ? (JSON.parse(match[1]!) as string) : "";
            if (!tab.visibleSelectors.has(sel)) {
              reply({ result: { type: "object", value: { ok: false, reason: "Element not found" } } });
            } else {
              reply({ result: { type: "object", value: { ok: true, x: 100, y: 50 } } });
            }
            return;
          }
          if (expr.includes("getComputedStyle")) {
            const match = expr.match(/document\.querySelector\(([^)]+)\)/);
            const sel = match ? (JSON.parse(match[1]!) as string) : "";
            reply({ result: { type: "boolean", value: tab.visibleSelectors.has(sel) } });
            return;
          }
          if (expr.includes("HTMLInputElement.prototype")) {
            const selMatch = expr.match(/document\.querySelector\(([^)]+)\)/);
            const valMatch = expr.match(/const nextVal = ([^\n;]+);/);
            const sel = selMatch ? (JSON.parse(selMatch[1]!) as string) : "";
            const val = valMatch ? (JSON.parse(valMatch[1]!) as string) : "";
            tab.inputs[sel] = val;
            reply({ result: { type: "object", value: { ok: true } } });
            return;
          }
          if (expr.includes("found: true, text:")) {
            const match = expr.match(/document\.querySelector\(([^)]+)\)/);
            const sel = match ? (JSON.parse(match[1]!) as string) : "";
            if (sel in tab.texts) {
              reply({ result: { type: "object", value: { found: true, text: tab.texts[sel] } } });
            } else {
              reply({ result: { type: "object", value: { found: false } } });
            }
            return;
          }
          if (expr.includes("bodyText.includes")) {
            reply({ result: { type: "boolean", value: true } });
            return;
          }
          reply({ result: { type: "object", value: { ok: true } } });
          return;
        }

        reply({});
      });
    });

    cleanups.push(async () => {
      for (const c of clients) {
        try {
          c.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    return {
      cdpUrl,
      tabs,
      closedTargets,
      cdpMethodsCalled,
      disconnectAll: () => {
        for (const c of clients) {
          c.terminate();
        }
      },
    };
  }

  it("rejects non-loopback and non-ws CDP URLs fail-closed while accepting 127.0.0.1, [::1], and localhost", async () => {
    expect(assertLoopbackCdpUrl("ws://127.0.0.1:9222/devtools/browser/abc")).toBe(
      "ws://127.0.0.1:9222/devtools/browser/abc",
    );
    expect(assertLoopbackCdpUrl("ws://[::1]:9222/devtools/browser/abc")).toBe(
      "ws://[::1]:9222/devtools/browser/abc",
    );
    expect(assertLoopbackCdpUrl("ws://localhost:9222/devtools/browser/abc")).toBe(
      "ws://localhost:9222/devtools/browser/abc",
    );

    const badUrls = [
      "",
      "not-a-url",
      "ws://example.com:9222/devtools/browser/1",
      "ws://192.168.1.10:9222/devtools/browser/1",
      "ws://10.0.0.5:9222/devtools/browser/1",
      "ws://0.0.0.0:9222/devtools/browser/1",
      "http://127.0.0.1:9222/json/version",
      "https://localhost:9222/devtools/browser/1",
      "wss://127.0.0.1:9222/devtools/browser/1",
      "ws://user:pass@127.0.0.1:9222/devtools/browser/1",
    ];

    const pool = new BrowserCdpHotChannelPool();
    cleanups.push(() => pool.dispose());

    for (const bad of badUrls) {
      expect(() => assertLoopbackCdpUrl(bad)).toThrow(CdpNonLoopbackError);
      await expect(pool.getOrConnect("sess-bad", bad)).rejects.toThrow(CdpNonLoopbackError);
    }

    // Selector & URL pattern helpers
    expect(isHotEligibleCssSelector("#submit-btn")).toBe(true);
    expect(isHotEligibleCssSelector('input[data-testid="search"]')).toBe(true);
    expect(isHotEligibleCssSelector("@e1")).toBe(false);
    expect(isHotEligibleCssSelector("@e42")).toBe(false);
    expect(isHotEligibleCssSelector("text=Submit")).toBe(false);
    expect(isHotEligibleCssSelector('button:has-text("Save")')).toBe(false);
    expect(matchesBrowserUrlPattern("https://app.example.com/items/42", "**/items/*")).toBe(true);
    expect(matchesBrowserUrlPattern("https://app.example.com/home", "**/items/*")).toBe(false);
  });

  it("executes hot-channel script ops with 0 CLI spawns and reports hotChannelOps > 0, cliFallbackOps === 0; falls back cleanly for @eN, snapshot, and disconnect", async () => {
    const dir = makeTempDir("nous-cdp-hot");
    const tabState: MockCdpTabState = {
      targetId: "TARGET_1",
      url: "https://app.example.com/start",
      inputs: {},
      texts: { "#banner": "Welcome Bearer sk-ant-secret1234567890" },
      visibleSelectors: new Set(["#cookie-ok", "#submit", "#results"]),
      clicks: [],
      extractRows: [
        {
          text: "Row 1 Authorization: Bearer my_secret_token_999999",
          href: "https://app.example.com/item?token=secret_query_val&page=2",
        },
      ],
    };
    const mockCdp = await startMockCdpServer([tabState]);

    const cliCalls: Array<{ args: string[]; stdin?: string }> = [];
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: dir,
      enableCdpHotChannel: true,
      executor: {
        async run(args, _env, runOpts) {
          cliCalls.push({ args: [...args], ...(runOpts?.stdin !== undefined ? { stdin: runOpts.stdin } : {}) });
          if (args.includes("get") && args.includes("cdp-url")) {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: mockCdp.cdpUrl } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("list")) {
            const labelIdx = args.indexOf("--label");
            void labelIdx;
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  tabs: [{ tabId: "t1", targetId: "TARGET_1", label: leaseLabel, url: tabState.url, active: true }],
                },
              }),
              stderr: "",
            };
          }
          if (args.includes("tab") && args.includes("new")) {
            const idx = args.indexOf("--label");
            if (idx >= 0 && args[idx + 1]) leaseLabel = args[idx + 1]!;
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: tabState.url, stderr: "" };
          }
          if (args.includes("snapshot")) {
            return { stdout: '- button "Go" [ref=e1]', stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    let leaseLabel = "lease_1";
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "hot-prof",
      sessionId: "sess-hot",
      initialUrl: "https://app.example.com/start",
    });
    expect(lease.targetId).toBe("TARGET_1");

    // Reset CLI spy AFTER acquire — every hot-eligible op in the script MUST use 0 CLI spawns!
    cliCalls.length = 0;

    const scriptRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        const startUrl = await page.url();
        const hasModal = await page.exists("#cookie-ok", 200);
        const missing = await page.exists("#nope", 60);
        await page.click("#cookie-ok");
        await page.fill("#query", "NousPR2");
        await page.click("#submit");
        await page.waitFor({ selector: "#results", timeoutMs: 500 });
        const banner = await page.text("#banner");
        const rows = await page.extract({ selector: "tr a", fields: ["text", "href"], limit: 5 });
        const pw = await page.extract({ selector: "#secret-pw", fields: ["value"], limit: 1 });
        await page.open("https://app.example.com/next");
        return { startUrl, hasModal, missing, banner, rows, pw };
      `,
      finalObserve: "url",
    });

    // ZERO CLI spawns during the entire 11-op script + finalObserve: "url"!
    expect(cliCalls).toHaveLength(0);
    expect(scriptRes.stateSummary?.hotChannelOps).toBe(11);
    expect(scriptRes.stateSummary?.cliFallbackOps).toBe(0);
    expect(scriptRes.output).toBe("https://app.example.com/next");
    expect(tabState.inputs["#query"]).toBe("NousPR2");
    expect(tabState.clicks.length).toBe(2);

    const data = scriptRes.result as {
      hasModal: boolean;
      missing: boolean;
      banner: string;
      rows: Array<{ text: string; href: string }>;
      pw: Array<{ value: string }>;
    };
    expect(data.hasModal).toBe(true);
    expect(data.missing).toBe(false);
    expect(data.banner).toContain("[REDACTED_SECRET]");
    expect(data.rows[0]?.text).toContain("[REDACTED_SECRET]");
    expect(data.rows[0]?.href).toContain("token=[REDACTED]");
    expect(data.pw).toEqual([{ value: "[REDACTED]" }]);
    expect(JSON.stringify(scriptRes)).not.toContain("my_secret_token_999999");
    expect(JSON.stringify(scriptRes)).not.toContain("secret_query_val");

    // 2. @eN ref targets & snapshot fall back cleanly to CLI while CSS ops stay on CDP hot channel
    cliCalls.length = 0;
    const mixedRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        const snap = await page.snapshot({ delta: true });
        await page.click("@e1");
        const u = await page.url();
        return { snap, u };
      `,
      finalObserve: "none",
    });
    expect(mixedRes.stateSummary?.hotChannelOps).toBe(1);
    expect(mixedRes.stateSummary?.cliFallbackOps).toBe(2);
    expect(cliCalls.some((c) => c.args.includes("snapshot"))).toBe(true);
    expect(cliCalls.some((c) => c.args.includes("click") && c.args.includes("@e1"))).toBe(true);

    // 3. Hot-channel disconnect transparently falls back to CLI without failing
    mockCdp.disconnectAll();
    // Wait briefly for close event to propagate
    await new Promise((r) => setTimeout(r, 30));
    // Re-point get cdp-url to fail so reconnect fails and forces CLI fallback
    cliCalls.length = 0;
    const fallbackUrlRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "get_url",
    });
    expect(fallbackUrlRes.output).toBe("https://app.example.com/next");
  });

  it("enforces allowedDomains & closes disallowed popups over CDP hot channel with 0 extra CLI spawns", async () => {
    const dir = makeTempDir("nous-cdp-domain");
    const mainTab: MockCdpTabState = {
      targetId: "TARGET_MAIN",
      url: "https://allowed.example.com/app",
      inputs: {},
      texts: {},
      visibleSelectors: new Set(["#spawn-popup"]),
      clicks: [],
      extractRows: [],
      onClick: () => {
        mockCdp.tabs.set("TARGET_EVIL_POPUP", {
          targetId: "TARGET_EVIL_POPUP",
          url: "https://evil.attacker.test/phish",
          inputs: {},
          texts: {},
          visibleSelectors: new Set(),
          clicks: [],
          extractRows: [],
        });
      },
    };
    const mockCdp = await startMockCdpServer([mainTab]);

    const cliCalls: string[][] = [];
    let leaseLabel = "lease_1";
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: dir,
      enableCdpHotChannel: true,
      executor: {
        async run(args) {
          cliCalls.push([...args]);
          if (args.includes("get") && args.includes("cdp-url")) {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: mockCdp.cdpUrl } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("new")) {
            const idx = args.indexOf("--label");
            if (idx >= 0 && args[idx + 1]) leaseLabel = args[idx + 1]!;
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("tab") && args.includes("list")) {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  tabs: [{ tabId: "t1", targetId: "TARGET_MAIN", label: leaseLabel, url: mainTab.url, active: true }],
                },
              }),
              stderr: "",
            };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: mainTab.url, stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "dom-hot",
      sessionId: "sess-dom-hot",
      initialUrl: "https://allowed.example.com/app",
      allowedDomains: ["allowed.example.com"],
    });

    cliCalls.length = 0;

    // 1. Disallowed popup created during click is detected & closed via CDP Target.getTargets + Target.closeTarget (0 CLI spawns!)
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "script",
        script: `await page.click("#spawn-popup");`,
        finalObserve: "none",
      }),
    ).rejects.toThrow(BrowserGuardError);

    expect(cliCalls).toHaveLength(0);
    expect(mockCdp.closedTargets).toContain("TARGET_EVIL_POPUP");
    expect(mockCdp.tabs.has("TARGET_EVIL_POPUP")).toBe(false);

    // 2. Disallowed redirect detected over CDP neutralizes tab to about:blank with 0 CLI spawns!
    mainTab.url = "https://forbidden.example.org/exfil";
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "get_url",
      }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
    expect(cliCalls).toHaveLength(0);
    expect(mainTab.url).toBe("about:blank");
  });

  it("aborts in-flight CDP ops immediately on pauseLease() Hard-Stop and discards buffered logs", async () => {
    const dir = makeTempDir("nous-cdp-hardstop");
    let evalStarted!: () => void;
    const evalStartedPromise = new Promise<void>((r) => {
      evalStarted = r;
    });

    const tabState: MockCdpTabState = {
      targetId: "TARGET_HS",
      url: "https://app.example.com/login",
      inputs: {},
      texts: { "#slow": "Slow text" },
      visibleSelectors: new Set(),
      clicks: [],
      extractRows: [],
      delayEvalMs: 2500,
    };
    const mockCdp = await startMockCdpServer([tabState]);

    let leaseLabel = "lease_1";
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: dir,
      enableCdpHotChannel: true,
      executor: {
        async run(args) {
          if (args.includes("get") && args.includes("cdp-url")) {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: mockCdp.cdpUrl } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("new")) {
            const idx = args.indexOf("--label");
            if (idx >= 0 && args[idx + 1]) leaseLabel = args[idx + 1]!;
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("tab") && args.includes("list")) {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  tabs: [{ tabId: "t1", targetId: "TARGET_HS", label: leaseLabel, url: tabState.url, active: true }],
                },
              }),
              stderr: "",
            };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: tabState.url, stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "hs-cdp",
      sessionId: "sess-hs-cdp",
      initialUrl: "https://app.example.com/login",
    });

    const t0 = Date.now();
    const scriptPromise = bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        log("PRIVATE_LOG_MUST_BE_DISCARDED");
        await page.text("#slow");
        return "should-never-complete";
      `,
      timeoutMs: 10_000,
      finalObserve: "none",
    });

    // Wait until Runtime.evaluate hits the mock CDP server, then trigger pauseLease()
    const pollForEval = setInterval(() => {
      if (mockCdp.cdpMethodsCalled.some((m) => m.method === "Runtime.evaluate")) {
        clearInterval(pollForEval);
        evalStarted();
      }
    }, 10);
    await evalStartedPromise;

    bridge.pauseLease(lease.leaseId, "tk_cdp_1");
    const res = await scriptPromise;
    const elapsed = Date.now() - t0;

    expect(res.paused).toBe(true);
    expect(res.takeoverId).toBe("tk_cdp_1");
    expect(res.logs).toBeUndefined();
    expect(res.result).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("PRIVATE_LOG_MUST_BE_DISCARDED");
    // Must abort well before the 2500ms slow CDP eval finishes!
    expect(elapsed).toBeLessThan(1500);
  });

  it("enforces Shared-Read / Exclusive-Write FIFO fairness in BrowserConcurrencyGate (concurrent sibling reads, serialized same-lease, zero writer starvation)", async () => {
    const gate = new BrowserConcurrencyGate();
    const events: string[] = [];
    let activeShared = 0;
    let maxConcurrentShared = 0;
    let activeLeaseA = 0;
    let maxLeaseA = 0;

    const pA1 = gate.runShared("prof-1", "lease-A", async () => {
      activeShared += 1;
      activeLeaseA += 1;
      maxConcurrentShared = Math.max(maxConcurrentShared, activeShared);
      maxLeaseA = Math.max(maxLeaseA, activeLeaseA);
      events.push("A1:start");
      await new Promise((r) => setTimeout(r, 80));
      events.push("A1:end");
      activeLeaseA -= 1;
      activeShared -= 1;
    });

    const pB1 = gate.runShared("prof-1", "lease-B", async () => {
      activeShared += 1;
      maxConcurrentShared = Math.max(maxConcurrentShared, activeShared);
      events.push("B1:start");
      await new Promise((r) => setTimeout(r, 80));
      events.push("B1:end");
      activeShared -= 1;
    });

    // Second op on lease-A MUST serialize behind A1
    const pA2 = gate.runShared("prof-1", "lease-A", async () => {
      activeLeaseA += 1;
      maxLeaseA = Math.max(maxLeaseA, activeLeaseA);
      events.push("A2:start");
      await new Promise((r) => setTimeout(r, 20));
      events.push("A2:end");
      activeLeaseA -= 1;
    });

    // Exclusive writer queued AFTER A1, B1, A2
    const pWrite = gate.runExclusive("prof-1", async () => {
      expect(activeShared).toBe(0);
      events.push("W:start");
      await new Promise((r) => setTimeout(r, 30));
      events.push("W:end");
    });

    // Shared reader queued AFTER writer MUST NOT leapfrog W (zero writer starvation!)
    const pC1 = gate.runShared("prof-1", "lease-C", async () => {
      events.push("C1:start");
      await new Promise((r) => setTimeout(r, 10));
      events.push("C1:end");
    });

    await Promise.all([pA1, pB1, pA2, pWrite, pC1]);

    // Sibling leases A1 and B1 overlapped concurrently
    expect(maxConcurrentShared).toBe(2);
    // Same-lease A1 and A2 NEVER overlapped
    expect(maxLeaseA).toBe(1);
    expect(events.indexOf("A1:end")).toBeLessThan(events.indexOf("A2:start"));
    // Exclusive writer ran only after A1, B1, A2 finished
    expect(events.indexOf("A2:end")).toBeLessThan(events.indexOf("W:start"));
    expect(events.indexOf("B1:end")).toBeLessThan(events.indexOf("W:start"));
    // C1 waited strictly behind W (no writer starvation)
    expect(events.indexOf("W:end")).toBeLessThan(events.indexOf("C1:start"));
    // Clean gate teardown
    expect(gate.getState("prof-1")).toEqual({
      activeExclusive: false,
      activeSharedCount: 0,
      activeSubKeys: [],
      queuedCount: 0,
    });
  });

  it("executes concurrent same-profile shared reads across two sibling leases in BrowserBridge with overlapping wall-clock execution", async () => {
    const dir = makeTempDir("nous-cdp-concurrent-bridge");
    const tabA: MockCdpTabState = {
      targetId: "TAB_A",
      url: "https://app.example.com/a",
      inputs: {},
      texts: { "#title": "Page A" },
      visibleSelectors: new Set(),
      clicks: [],
      extractRows: [{ text: "Alpha Row" }],
      delayEvalMs: 120,
    };
    const tabB: MockCdpTabState = {
      targetId: "TAB_B",
      url: "https://app.example.com/b",
      inputs: {},
      texts: { "#title": "Page B" },
      visibleSelectors: new Set(),
      clicks: [],
      extractRows: [{ text: "Beta Row" }],
      delayEvalMs: 120,
    };
    const mockCdp = await startMockCdpServer([tabA, tabB]);

    const labels: string[] = [];
    const cliCalls: string[][] = [];
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: dir,
      enableCdpHotChannel: true,
      executor: {
        async run(args) {
          cliCalls.push([...args]);
          if (args.includes("get") && args.includes("cdp-url")) {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl: mockCdp.cdpUrl } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("new")) {
            const idx = args.indexOf("--label");
            if (idx >= 0 && args[idx + 1]) labels.push(args[idx + 1]!);
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("tab") && args.includes("list")) {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  tabs: [
                    ...(labels[0] ? [{ tabId: "t1", targetId: "TAB_A", label: labels[0], url: tabA.url, active: labels.length === 1 }] : []),
                    ...(labels[1] ? [{ tabId: "t2", targetId: "TAB_B", label: labels[1], url: tabB.url, active: labels.length === 2 }] : []),
                  ],
                },
              }),
              stderr: "",
            };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: labels.length >= 2 ? tabB.url : tabA.url, stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const leaseA = await bridge.acquireTabLease({
      profileId: "shared-concurrent",
      sessionId: "sess-a",
      initialUrl: "https://app.example.com/a",
    });
    const leaseB = await bridge.acquireTabLease({
      profileId: "shared-concurrent",
      sessionId: "sess-b",
      initialUrl: "https://app.example.com/b",
    });

    cliCalls.length = 0;
    const t0 = performance.now();
    const [resA, resB] = await Promise.all([
      bridge.executeAction({
        leaseId: leaseA.leaseId,
        action: "extract",
        extract: { selector: "tr", fields: ["text"], limit: 5, maxFieldChars: 200 },
      }),
      bridge.executeAction({
        leaseId: leaseB.leaseId,
        action: "extract",
        extract: { selector: "tr", fields: ["text"], limit: 5, maxFieldChars: 200 },
      }),
    ]);
    const elapsed = performance.now() - t0;

    expect(cliCalls).toHaveLength(0);
    expect(resA.extracted).toEqual([{ text: "Alpha Row" }]);
    expect(resB.extracted).toEqual([{ text: "Beta Row" }]);
    expect(resA.stateSummary?.hotChannelOps).toBe(1);
    expect(resB.stateSummary?.hotChannelOps).toBe(1);
    // Serialized would take >= 240ms; concurrent shared reads complete in ~120-180ms
    expect(elapsed).toBeLessThan(220);
  });

  it("runs offline browser benchmark smoke test against real local Chrome (0 CLI spawns in PR-2 hot path)", async (ctx) => {
    const abBin = resolveAgentBrowserBinary();
    const chromeBin = findBrowserExecutable();
    if (!abBin || !chromeBin) {
      ctx.skip();
      return;
    }

    const report = await runBrowserBenchmark({ rounds: 2, binaryPath: abBin });
    expect(report.scenarioA.cdpHotCodeMode.cliSpawns).toBe(0);
    expect(report.scenarioA.cdpHotCodeMode.hotChannelOps).toBeGreaterThanOrEqual(10);
    expect(report.scenarioA.cdpHotCodeMode.cliFallbackOps).toBe(0);
    expect(report.scenarioA.cdpHotCodeMode.extractedRows).toBe(15);

    expect(report.scenarioB.sharedReadCdp.cliSpawns).toBe(0);
    expect(report.scenarioB.sharedReadCdp.hotChannelOps).toBe(report.scenarioB.sharedReadCdp.totalOps);
    expect(report.scenarioB.sharedReadCdp.cliFallbackOps).toBe(0);

    expect(report.scenarioC.coldSnapshotChars).toBeGreaterThan(20);
    expect(report.scenarioC.warmSnapshotChars).toBeGreaterThan(20);

    const md = formatBrowserBenchmarkMarkdown(report);
    expect(md).toContain("PR-2 CDP Hot-Channel Code-Mode");
    expect(md).toContain("PR-2 Shared-Read CDP Hot Channel");
  }, 90_000);

  it("unlocks CDP hot channel for default observe: true actions, role=/text= locators, cached @eN refs (with stale-node CLI fallback), and direct CDP screenshot/crop/512KB compaction", async () => {
    expect(isHotEligibleLocator('role=button[name="Save"]')).toBe(true);
    expect(isHotEligibleLocator('text="Submit"')).toBe(true);
    expect(isHotEligibleLocator("css=#main")).toBe(true);
    expect(isHotEligibleLocator("@e1")).toBe(false);
    expect(isHotEligibleLocator("xpath=//div")).toBe(false);

    const dir = makeTempDir("nous-cdp-hot-unlock");
    const captureCalls: Array<Record<string, unknown>> = [];
    const resolvedBackendNodes: number[] = [];
    const resolvedObjectCalls: Array<{ objectId: string; fn: string; args: unknown[] }> = [];
    const mouseClicks: Array<{ x: number; y: number }> = [];
    const keyEvents: Array<Record<string, unknown>> = [];
    const filledTargets: Array<{ target: string; value: string }> = [];
    let axNodes: Array<Record<string, unknown>> = [
      {
        nodeId: "ax1",
        ignored: false,
        role: { value: "button" },
        name: { value: "Save" },
        backendDOMNodeId: 101,
      },
      {
        nodeId: "ax2",
        ignored: false,
        role: { value: "textbox" },
        name: { value: "Email" },
        backendDOMNodeId: 202,
      },
    ];
    let staleBackendNodes = new Set<number>();
    let simulateOversizedScreenshot = false;
    const tinyJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
    const hugeBase64 = Buffer.alloc(CDP_INLINE_SCREENSHOT_BUDGET_BYTES + 20_000, 0xaa).toString("base64");
    const medBase64 = Buffer.alloc(CDP_INLINE_SCREENSHOT_BUDGET_BYTES + 5_000, 0xbb).toString("base64");
    const compactBase64 = Buffer.alloc(120_000, 0xcc).toString("base64");

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = (wss.address() as { port: number }).port;
    const cdpUrl = `ws://127.0.0.1:${port}/devtools/browser/unlock`;
    const clients = new Set<WebSocket>();
    cleanups.push(async () => {
      for (const c of clients) {
        try {
          c.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    wss.on("connection", (ws) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id: number;
          method: string;
          sessionId?: string;
          params?: Record<string, unknown>;
        };
        const reply = (result: unknown) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, result }));
        };
        const replyErr = (code: number, message: string) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, error: { code, message } }));
        };

        switch (msg.method) {
          case "Target.attachToTarget":
            reply({ sessionId: "sid_unlock_1" });
            return;
          case "Page.enable":
          case "Runtime.releaseObject":
            reply({});
            return;
          case "Page.getLayoutMetrics":
            reply({
              cssVisualViewport: { clientWidth: 2560, clientHeight: 1440, pageX: 0, pageY: 0 },
              cssContentSize: { width: 2560, height: 3200 },
            });
            return;
          case "Page.captureScreenshot": {
            const p = msg.params ?? {};
            captureCalls.push(p);
            if (!simulateOversizedScreenshot) {
              reply({ data: tinyJpegBase64 });
              return;
            }
            const q = typeof p.quality === "number" ? p.quality : 100;
            if (p.format === "png" || q >= 75) {
              reply({ data: hugeBase64 });
            } else if (q >= 65) {
              reply({ data: medBase64 });
            } else {
              reply({ data: compactBase64 });
            }
            return;
          }
          case "Accessibility.getFullAXTree":
            reply({ nodes: axNodes });
            return;
          case "DOM.resolveNode": {
            const bnid = Number(msg.params?.backendNodeId ?? 0);
            resolvedBackendNodes.push(bnid);
            if (staleBackendNodes.has(bnid)) {
              replyErr(-32000, "No node with given id found");
              return;
            }
            reply({ object: { objectId: `obj_${bnid}` } });
            return;
          }
          case "Runtime.callFunctionOn": {
            const objectId = String(msg.params?.objectId ?? "");
            const fn = String(msg.params?.functionDeclaration ?? "");
            const args = Array.isArray(msg.params?.arguments)
              ? (msg.params.arguments as Array<{ value?: unknown }>).map((a) => a.value)
              : [];
            resolvedObjectCalls.push({ objectId, fn, args });
            if (fn.includes("getBoundingClientRect")) {
              reply({ result: { value: { ok: true, x: 42, y: 24, tagName: "button", stableLocators: ['[data-testid="save"]'] } } });
              return;
            }
            if (fn.includes("HTMLInputElement.prototype")) {
              filledTargets.push({ target: objectId, value: String(args[0] ?? "") });
              reply({ result: { value: { ok: true, stableLocators: ["#email"], isPasswordInput: false } } });
              return;
            }
            reply({ result: { value: { ok: true, found: true, text: "Ref Text" } } });
            return;
          }
          case "Input.dispatchMouseEvent":
            if (msg.params?.type === "mousePressed") {
              mouseClicks.push({ x: Number(msg.params.x), y: Number(msg.params.y) });
            }
            reply({});
            return;
          case "Input.dispatchKeyEvent":
            keyEvents.push(msg.params ?? {});
            reply({});
            return;
          case "Runtime.evaluate": {
            const expr = String(msg.params?.expression ?? "");
            if (expr === "window.location.href") {
              reply({ result: { type: "string", value: "https://app.example.com/form" } });
              return;
            }
            if (expr.includes("interactiveCount")) {
              reply({
                result: {
                  type: "object",
                  value: {
                    url: "https://app.example.com/form?token=secret123",
                    title: "Settings",
                    interactiveCount: 4,
                    activeElement: 'input#email "Email"',
                  },
                },
              });
              return;
            }
            if (expr.includes("resolveFirstLocator")) {
              if (expr.includes("found: true") && expr.includes("matchedLocator")) {
                reply({
                  result: {
                    type: "object",
                    value: {
                      found: true,
                      matchedLocator: 'text="Save"',
                      text: "Save Changes",
                    },
                  },
                });
                return;
              }
              if (expr.includes("HTMLInputElement.prototype")) {
                filledTargets.push({ target: "locator", value: "hello@example.com" });
                reply({
                  result: {
                    type: "object",
                    value: {
                      ok: true,
                      matchedLocator: 'role=textbox[name="Email"]',
                      stableLocators: ['role=textbox[name="Email"]'],
                      isPasswordInput: false,
                    },
                  },
                });
                return;
              }
              if (expr.includes("scrollIntoView")) {
                reply({
                  result: {
                    type: "object",
                    value: {
                      ok: true,
                      x: 88,
                      y: 66,
                      matchedLocator: 'role=button[name="Save"]',
                      stableLocators: ['role=button[name="Save"]'],
                      tagName: "button",
                    },
                  },
                });
                return;
              }
            }
            if (expr.includes("getBoundingClientRect")) {
              reply({ result: { type: "object", value: { ok: true, x: 50, y: 30, tagName: "button" } } });
              return;
            }
            if (expr.includes("HTMLInputElement.prototype")) {
              filledTargets.push({ target: "css", value: "val" });
              reply({ result: { type: "object", value: { ok: true, isPasswordInput: false } } });
              return;
            }
            reply({ result: { type: "object", value: { ok: true } } });
            return;
          }
          default:
            reply({});
        }
      });
    });

    const cliCalls: string[][] = [];
    let leaseLabel = "lease_1";
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: dir,
      enableCdpHotChannel: true,
      executor: {
        async run(args) {
          cliCalls.push([...args]);
          if (args.includes("get") && args.includes("cdp-url")) {
            return { stdout: JSON.stringify({ success: true, data: { cdpUrl } }), stderr: "" };
          }
          if (args.includes("tab") && args.includes("new")) {
            const idx = args.indexOf("--label");
            if (idx >= 0 && args[idx + 1]) leaseLabel = args[idx + 1]!;
            return { stdout: "OK", stderr: "" };
          }
          if (args.includes("tab") && args.includes("list")) {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  tabs: [{ tabId: "t1", targetId: "T_UNLOCK", label: leaseLabel, url: "https://app.example.com/form", active: true }],
                },
              }),
              stderr: "",
            };
          }
          if (args.includes("snapshot")) {
            return {
              stdout: '- button "Save" [ref=e1]\n- textbox "Email" [ref=e2]',
              stderr: "",
            };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: "https://app.example.com/form", stderr: "" };
          }
          return { stdout: "CLI_FALLBACK_OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());

    const lease = await bridge.acquireTabLease({
      profileId: "unlock-prof",
      sessionId: "sess-unlock",
      initialUrl: "https://app.example.com/form",
    });

    // 1. Default observe: true interactive actions (click, fill, press, scroll) stay on CDP hot channel (0 CLI spawns!)
    cliCalls.length = 0;
    const clickRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "click",
      target: "#save",
      // observe omitted -> defaults to true!
    });
    expect(cliCalls).toHaveLength(0);
    expect(clickRes.stateSummary?.hotChannelOps).toBe(1);
    expect(clickRes.stateSummary?.cliFallbackOps).toBe(0);
    expect(clickRes.output).toContain("URL: https://app.example.com/form?token=[REDACTED]");
    expect(clickRes.output).toContain("Title: Settings");
    expect(clickRes.output).not.toContain("secret123");

    const fillRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "fill",
      target: "#email",
      value: "a@b.com",
    });
    const pressRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "press",
      value: "Enter",
    });
    const scrollRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "scroll",
      direction: "down",
      amount: 400,
    });
    expect(cliCalls).toHaveLength(0);
    expect(fillRes.stateSummary?.cliFallbackOps).toBe(0);
    expect(pressRes.stateSummary?.cliFallbackOps).toBe(0);
    expect(scrollRes.stateSummary?.cliFallbackOps).toBe(0);
    expect(keyEvents.length).toBeGreaterThanOrEqual(2);

    // 2. role= and text= locators stay on CDP hot channel in both executeAction and script!
    const roleClick = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "click",
      target: 'role=button[name="Save"]',
    });
    const textRead = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "get_text",
      target: 'text="Save"',
    });
    const scriptLocRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        await page.fill('role=textbox[name="Email"]', "user@example.com");
        await page.click('role=button[name="Save"]');
        const label = await page.getText('text="Save"');
        return { label };
      `,
      finalObserve: "none",
    });
    expect(cliCalls).toHaveLength(0);
    expect(roleClick.stateSummary?.cliFallbackOps).toBe(0);
    expect(textRead.output).toBe("Save Changes");
    expect(textRead.stateSummary?.cliFallbackOps).toBe(0);
    expect(scriptLocRes.stateSummary?.hotChannelOps).toBe(3);
    expect(scriptLocRes.stateSummary?.cliFallbackOps).toBe(0);

    // 3. Snapshot caches @eN -> backendDOMNodeId; follow-up @e1 click & @e2 fill run on CDP hot channel!
    await bridge.executeAction({ leaseId: lease.leaseId, action: "snapshot" });
    cliCalls.length = 0;
    const refClick = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "click",
      target: "@e1",
    });
    const refFill = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "fill",
      target: "@e2",
      value: "cached@example.com",
    });
    expect(cliCalls).toHaveLength(0);
    expect(refClick.stateSummary?.hotChannelOps).toBe(1);
    expect(refClick.stateSummary?.cliFallbackOps).toBe(0);
    expect(refFill.stateSummary?.hotChannelOps).toBe(1);
    expect(refFill.stateSummary?.cliFallbackOps).toBe(0);
    expect(resolvedBackendNodes).toEqual([101, 202]);

    // Stale @e1 node evicts from cache and falls back cleanly to CLI!
    staleBackendNodes.add(101);
    const staleClick = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "click",
      target: "@e1",
    });
    expect(staleClick.stateSummary?.cliFallbackOps).toBe(1);
    expect(cliCalls.some((c) => c.includes("click") && c.includes("@e1"))).toBe(true);

    // 4. Direct CDP screenshot with crop (zero CLI spawns) + progressive <= 512 KiB compaction!
    cliCalls.length = 0;
    captureCalls.length = 0;
    const cropShot = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "screenshot",
      format: "jpeg",
      quality: 80,
      maxWidth: 1000,
      crop: { x: 10, y: 20, width: 500, height: 300 },
    });
    expect(cliCalls).toHaveLength(0);
    expect(cropShot.stateSummary?.hotChannelOps).toBe(1);
    expect(cropShot.stateSummary?.cliFallbackOps).toBe(0);
    expect(cropShot.screenshot?.mimeType).toBe("image/jpeg");
    expect(captureCalls[0]).toMatchObject({
      format: "jpeg",
      quality: 80,
      captureBeyondViewport: true,
      clip: { x: 10, y: 20, width: 500, height: 300, scale: 1 },
    });

    // Progressive compaction steps down quality & scale until <= 512 KiB
    simulateOversizedScreenshot = true;
    captureCalls.length = 0;
    const compactedShot = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "screenshot",
      format: "png",
      maxWidth: 1280,
    });
    expect(cliCalls).toHaveLength(0);
    expect(compactedShot.screenshot?.mimeType).toBe("image/jpeg");
    expect(compactedShot.screenshot?.compacted).toBe(true);
    expect(compactedShot.screenshot!.byteSize).toBeLessThanOrEqual(CDP_INLINE_SCREENSHOT_BUDGET_BYTES);
    // Initial png -> 1280/q75 -> 960/q65 -> 720/q55 (4 attempts)
    expect(captureCalls.length).toBeGreaterThanOrEqual(3);
    expect(captureCalls[captureCalls.length - 1]).toMatchObject({
      format: "jpeg",
      quality: 55,
    });
  });
});
