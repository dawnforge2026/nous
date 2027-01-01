import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertLoopbackAttachCdpUrl,
  BrowserBridge,
  BrowserCdpHotChannelPool,
  BrowserGuardError,
  buildFocusNativeBrowserWindowPlan,
  buildPointerTrajectory,
  CdpNonLoopbackError,
  computeHumanPointerTarget,
  detectBrowserChallenge,
  hasGraphicalDesktopSession,
  type BrowserCliExecutor,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempProfilesDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nous-browser-modes-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Cross-OS graphical desktop detection and native window focus planner", () => {
  it("detects graphical desktop sessions accurately across Linux, macOS, and Windows", () => {
    expect(hasGraphicalDesktopSession("linux", {})).toBe(false);
    expect(hasGraphicalDesktopSession("linux", { DISPLAY: ":0" })).toBe(true);
    expect(hasGraphicalDesktopSession("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(hasGraphicalDesktopSession("darwin", {})).toBe(true);
    expect(hasGraphicalDesktopSession("win32", {})).toBe(true);
    expect(hasGraphicalDesktopSession("darwin", { NOUS_FORCE_NO_DISPLAY: "1" })).toBe(false);
    expect(hasGraphicalDesktopSession("win32", { NOUS_FORCE_NO_DISPLAY: "1" })).toBe(false);
  });

  it("plans platform-specific focus commands for macOS, Windows, and Linux", () => {
    const macPlan = buildFocusNativeBrowserWindowPlan({
      platform: "darwin",
      titleHint: "Verify Human",
      pid: 4242,
    });
    expect(macPlan.supported).toBe(true);
    expect(macPlan.method).toBe("osascript");
    expect(macPlan.command).toBe("osascript");
    expect(macPlan.args?.join(" ")).toContain("unix id is 4242");

    const winPlan = buildFocusNativeBrowserWindowPlan({
      platform: "win32",
      titleHint: "Dashboard",
    });
    expect(winPlan.supported).toBe(true);
    expect(winPlan.method).toBe("powershell_win32");
    expect(winPlan.command).toBe("powershell.exe");
    expect(winPlan.args?.join(" ")).toContain("SetForegroundWindow");

    const linuxNoDisplay = buildFocusNativeBrowserWindowPlan({
      platform: "linux",
      env: {},
    });
    expect(linuxNoDisplay.supported).toBe(false);
    expect(linuxNoDisplay.method).toBe("none");

    const linuxWmctrl = buildFocusNativeBrowserWindowPlan({
      platform: "linux",
      env: { DISPLAY: ":0" },
      wmctrlPath: "/usr/bin/wmctrl",
      xdotoolPath: null,
      titleHint: "Portal",
    });
    expect(linuxWmctrl.supported).toBe(true);
    expect(linuxWmctrl.method).toBe("wmctrl");
    expect(linuxWmctrl.args).toEqual(["-a", "Portal"]);

    const linuxXdotool = buildFocusNativeBrowserWindowPlan({
      platform: "linux",
      env: { DISPLAY: ":0" },
      wmctrlPath: null,
      xdotoolPath: "/usr/bin/xdotool",
    });
    expect(linuxXdotool.supported).toBe(true);
    expect(linuxXdotool.method).toBe("xdotool");

    const linuxFallback = buildFocusNativeBrowserWindowPlan({
      platform: "linux",
      env: { DISPLAY: ":0" },
      wmctrlPath: null,
      xdotoolPath: null,
    });
    expect(linuxFallback.supported).toBe(false);
    expect(linuxFallback.method).toBe("cdp_only");
  });
});

describe("Deterministic 0-LLM browser challenge detector", () => {
  it("detects Cloudflare Turnstile, CAPTCHA, WAF blocks, and interstitials with zero false positives", () => {
    const cfUrl = detectBrowserChallenge({
      url: "https://protected.example.com/app?__cf_chl_rt_tk=abc123&token=secret",
      title: "App",
      hasGraphicalDesktop: true,
    });
    expect(cfUrl?.detected).toBe(true);
    expect(cfUrl?.kind).toBe("cloudflare_turnstile");
    expect(cfUrl?.recommendedLaunchMode).toBe("headed");
    expect(cfUrl?.recommendedHandoffKind).toBe("native_window");

    const cfTitle = detectBrowserChallenge({
      url: "https://protected.example.com/",
      title: "Just a moment...",
      snapshot: "",
      hasGraphicalDesktop: false,
    });
    expect(cfTitle?.detected).toBe(true);
    expect(cfTitle?.kind).toBe("cloudflare_turnstile");
    expect(cfTitle?.recommendedHandoffKind).toBe("canvas_stream");

    const datadome = detectBrowserChallenge({
      url: "https://geo.captcha-delivery.com/captcha/?initialCid=1",
      title: "Challenge",
      launchMode: "headed",
    });
    expect(datadome?.detected).toBe(true);
    expect(datadome?.kind).toBe("captcha");
    expect(datadome?.recommendedLaunchMode).toBe("attach");

    const waf = detectBrowserChallenge({
      url: "https://corp.example.com/",
      title: "Access Denied",
      text: "Cloudflare Ray ID: 987654321",
      interactiveCount: 1,
    });
    expect(waf?.detected).toBe(true);
    expect(waf?.kind).toBe("waf_block");

    // Negative test: normal rich page mentioning "captcha" in an article must NOT trigger
    const richArticle = detectBrowserChallenge({
      url: "https://docs.example.com/security/bot-protection",
      title: "Understanding CAPTCHA and Cloudflare Turnstile",
      snapshot: Array.from({ length: 25 }, (_, i) => `@e${i + 1} link "Item ${i}"`).join("\n"),
      text: "This guide explains how Verify you are human challenges work.",
      interactiveCount: 25,
    });
    expect(richArticle).toBeUndefined();
  });
});

describe("Loopback CDP attach URL validator and humanized pointer kinematics", () => {
  it("allows loopback ws:/http: CDP endpoints and fails closed on non-loopback or credentials", () => {
    expect(assertLoopbackAttachCdpUrl("ws://127.0.0.1:9222/devtools/browser/abc")).toContain(
      "ws://127.0.0.1:9222",
    );
    expect(assertLoopbackAttachCdpUrl("http://127.0.0.1:9222")).toBe("http://127.0.0.1:9222/");
    expect(assertLoopbackAttachCdpUrl("http://localhost:9222/")).toBe("http://localhost:9222/");
    expect(assertLoopbackAttachCdpUrl("http://[::1]:9222")).toBe("http://[::1]:9222/");

    expect(() => assertLoopbackAttachCdpUrl("http://192.168.1.50:9222")).toThrow(
      CdpNonLoopbackError,
    );
    expect(() => assertLoopbackAttachCdpUrl("https://127.0.0.1:9222")).toThrow(CdpNonLoopbackError);
    expect(() => assertLoopbackAttachCdpUrl("ws://user:pass@127.0.0.1:9222/")).toThrow(
      CdpNonLoopbackError,
    );
  });

  it("computes bounded off-center targets and smooth Bezier trajectories", () => {
    const rect = { left: 100, top: 200, width: 120, height: 40 };
    const pt = computeHumanPointerTarget(rect, () => 0.75);
    expect(pt.x).toBeGreaterThan(rect.left);
    expect(pt.x).toBeLessThan(rect.left + rect.width);
    expect(pt.y).toBeGreaterThan(rect.top);
    expect(pt.y).toBeLessThan(rect.top + rect.height);
    expect(pt.x).not.toBe(rect.left + rect.width / 2);

    const traj = buildPointerTrajectory({ x: 10, y: 20 }, pt, 8, () => 0.6);
    expect(traj).toHaveLength(8);
    expect(traj[traj.length - 1]).toEqual(pt);
  });

  it("keeps instant mode 0ms single-move and emits multi-step trajectory + dwell in human mode", async () => {
    const dispatched: Array<{ type: string; x: number; y: number; ts: number }> = [];

    class FakeCdpSocket extends EventEmitter {
      public readyState: number = WebSocket.OPEN;
      public send(raw: string): void {
        const msg = JSON.parse(raw) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        if (msg.method === "Target.attachToTarget") {
          queueMicrotask(() =>
            this.emit("message", JSON.stringify({ id: msg.id, result: { sessionId: "s1" } })),
          );
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          queueMicrotask(() =>
            this.emit(
              "message",
              JSON.stringify({
                id: msg.id,
                sessionId: msg.sessionId,
                result: {
                  result: {
                    value: {
                      ok: true,
                      x: 160,
                      y: 220,
                      left: 100,
                      top: 200,
                      width: 120,
                      height: 40,
                      stableLocators: ["#verify-btn"],
                      tagName: "button",
                    },
                  },
                },
              }),
            ),
          );
          return;
        }
        if (msg.method === "Input.dispatchMouseEvent") {
          dispatched.push({
            type: String(msg.params?.type),
            x: Number(msg.params?.x),
            y: Number(msg.params?.y),
            ts: Date.now(),
          });
        }
        queueMicrotask(() =>
          this.emit("message", JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: {} })),
        );
      }
      public close(): void {
        this.readyState = WebSocket.CLOSED;
        this.emit("close");
      }
    }

    const pool = new BrowserCdpHotChannelPool({
      createWebSocket: () => new FakeCdpSocket() as unknown as WebSocket,
    });
    try {
      const conn = await pool.getOrConnect("sess_kinematics", "ws://127.0.0.1:9222/devtools/browser/1");
      const sid = await conn.attachTarget("target_1");

      // 1. instant mode: 1 mouseMoved at exact center + mousePressed + mouseReleased
      await pool.pointerAction(conn, sid, "#verify-btn", "click", { inputMode: "instant" });
      expect(dispatched.map((e) => e.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
      expect(dispatched[0]!.x).toBe(160);
      expect(dispatched[0]!.y).toBe(220);

      // 2. human mode: 10 mouseMoved steps + mousePressed + dwell >= 30ms + mouseReleased
      dispatched.length = 0;
      await pool.pointerAction(conn, sid, "#verify-btn", "click", { inputMode: "human" });
      const moves = dispatched.filter((e) => e.type === "mouseMoved");
      const pressed = dispatched.find((e) => e.type === "mousePressed")!;
      const released = dispatched.find((e) => e.type === "mouseReleased")!;
      expect(moves.length).toBeGreaterThanOrEqual(8);
      expect(pressed.x).toBeGreaterThan(100);
      expect(pressed.x).toBeLessThan(220);
      expect(pressed.y).toBeGreaterThan(200);
      expect(pressed.y).toBeLessThan(240);
      expect(released.ts - pressed.ts).toBeGreaterThanOrEqual(25);
    } finally {
      pool.dispose();
    }
  });
});

describe("BrowserBridge launch modes, attach safety invariants, escalation, and native focus", () => {
  it("passes --headed --hide-scrollbars false + --input-mode for headed and fails cleanly without display", async () => {
    const calls: string[][] = [];
    const executor: BrowserCliExecutor = {
      async run(args) {
        calls.push(args);
        if (args.includes("cdp-url")) return { stdout: JSON.stringify({ success: false }), stderr: "" };
        if (args.includes("tab") && args.includes("list")) {
          const label = calls
            .flat()
            .find((a) => a.startsWith("lease_"));
          return {
            stdout: JSON.stringify({
              data: {
                tabs: label
                  ? [{ tabId: "t1", targetId: "tgt1", label, url: "https://example.com/", title: "Example", active: true }]
                  : [{ tabId: "t0", targetId: "tgt0", url: "about:blank", active: true }],
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("get") && args.includes("url")) return { stdout: "https://example.com/", stderr: "" };
        if (args.includes("eval")) return { stdout: '"complete"', stderr: "" };
        return { stdout: "OK", stderr: "" };
      },
    };

    const headlessHostBridge = new BrowserBridge({
      profilesDir: makeTempProfilesDir(),
      executor,
      hasGraphicalDesktop: () => false,
    });
    await expect(
      headlessHostBridge.acquireTabLease({
        profileId: "p1",
        sessionId: "s1",
        initialUrl: "https://example.com/",
        launchMode: "headed",
      }),
    ).rejects.toMatchObject({ code: "BROWSER_HEADED_UNAVAILABLE" });

    const desktopBridge = new BrowserBridge({
      profilesDir: makeTempProfilesDir(),
      executor,
      hasGraphicalDesktop: () => true,
    });
    const lease = await desktopBridge.acquireTabLease({
      profileId: "p1",
      sessionId: "s1",
      initialUrl: "https://example.com/",
      launchMode: "headed",
      inputMode: "human",
    });
    expect(lease.launchMode).toBe("headed");
    expect(lease.inputMode).toBe("human");

    const openCall = calls.find((c) => c.includes("open") && c.includes("about:blank"));
    expect(openCall).toBeDefined();
    expect(openCall).toContain("--headed");
    expect(openCall).toContain("--hide-scrollbars");
    expect(openCall![openCall!.indexOf("--hide-scrollbars") + 1]).toBe("false");
    expect(openCall).toContain("--input-mode");
    expect(openCall![openCall!.indexOf("--input-mode") + 1]).toBe("human");

    await desktopBridge.dispose();
  });

  it("enforces all attach safety invariants: rejects ephemeral, omits --profile/--allowed-domains, and NEVER closes user Chrome", async () => {
    const calls: string[][] = [];
    const executor: BrowserCliExecutor = {
      async run(args) {
        calls.push(args);
        if (args.includes("tab") && args.includes("list")) {
          const label = calls.flat().find((a) => a.startsWith("lease_"));
          return {
            stdout: JSON.stringify({
              data: {
                tabs: [
                  { tabId: "user1", targetId: "user_tgt", url: "https://mail.example.org/", active: false },
                  ...(label
                    ? [{ tabId: "t1", targetId: "tgt1", label, url: "https://allowed.example.com/", title: "Allowed", active: true }]
                    : []),
                ],
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("get") && args.includes("url")) {
          return { stdout: "https://allowed.example.com/", stderr: "" };
        }
        if (args.includes("eval")) return { stdout: '"complete"', stderr: "" };
        return { stdout: "OK", stderr: "" };
      },
    };

    const bridge = new BrowserBridge({
      profilesDir: makeTempProfilesDir(),
      executor,
      hasGraphicalDesktop: () => true,
    });

    // 1. Reject ephemeral + attach
    await expect(
      bridge.acquireTabLease({
        profileId: "chrome",
        sessionId: "s1",
        ephemeral: true,
        launchMode: "attach",
      }),
    ).rejects.toMatchObject({ code: "BROWSER_ATTACH_UNSUPPORTED" });

    // 2. Reject non-loopback cdpUrl
    await expect(
      bridge.acquireTabLease({
        profileId: "chrome",
        sessionId: "s1",
        launchMode: "attach",
        cdpUrl: "http://10.0.0.5:9222",
      }),
    ).rejects.toThrow(CdpNonLoopbackError);

    // 3. Acquire attach lease with allowedDomains — domain checked by BrowserBridge, NOT CLI flag
    const lease = await bridge.acquireTabLease({
      profileId: "chrome",
      sessionId: "s1",
      initialUrl: "https://allowed.example.com/",
      allowedDomains: ["allowed.example.com"],
      launchMode: "attach",
    });
    expect(lease.launchMode).toBe("attach");
    expect(calls.some((c) => c.includes("--auto-connect"))).toBe(true);
    expect(calls.some((c) => c.includes("--profile"))).toBe(false);
    expect(calls.some((c) => c.includes("--allowed-domains"))).toBe(false);
    expect(calls.some((c) => c.includes("about:blank"))).toBe(false);

    // 4. Domain guard still blocks disallowed navigation
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "open",
        target: "https://evil.other.com/",
      }),
    ).rejects.toBeInstanceOf(BrowserGuardError);

    // 5. releaseTabLease(closeProfileIfLast=true) closes ONLY leased tab, NEVER calls `close`!
    await bridge.releaseTabLease(lease.leaseId, true);
    expect(calls.some((c) => c.includes("tab") && c.includes("close"))).toBe(true);
    expect(calls.some((c) => c[c.length - 1] === "close" && !c.includes("tab"))).toBe(false);

    // 6. Re-acquire + dispose() closes ONLY leased tab, NEVER calls `close`!
    const lease2 = await bridge.acquireTabLease({
      profileId: "chrome",
      sessionId: "s2",
      initialUrl: "https://allowed.example.com/",
      launchMode: "attach",
      cdpUrl: "http://127.0.0.1:9222",
    });
    expect(calls.some((c) => c.includes("--cdp") && c.includes("http://127.0.0.1:9222/"))).toBe(
      true,
    );
    await bridge.dispose();
    const bareCloseCalls = calls.filter(
      (c) => c[c.length - 1] === "close" && c[c.length - 2] !== "tab",
    );
    expect(bareCloseCalls).toHaveLength(0);
    expect(lease2.leaseId).toBeTruthy();
  });

  it("auto-escalates headless -> headed once on challenge detection preserving profileDir and leaseId, and focuses native window", async () => {
    const profilesDir = makeTempProfilesDir();
    const calls: string[][] = [];
    const focusCalls: Array<{ titleHint?: string }> = [];
    let isHeadedNow = false;
    let activeLabel = "";

    const executor: BrowserCliExecutor = {
      async run(args) {
        calls.push(args);
        if (args.includes("--headed")) isHeadedNow = true;
        const labelIdx = args.indexOf("--label");
        if (labelIdx >= 0 && args[labelIdx + 1]) {
          activeLabel = args[labelIdx + 1]!;
        }
        if (args.includes("cdp-url")) {
          return { stdout: JSON.stringify({ success: false }), stderr: "" };
        }
        if (args.includes("tab") && args.includes("list")) {
          return {
            stdout: JSON.stringify({
              data: {
                tabs: activeLabel
                  ? [
                      {
                        tabId: "t1",
                        targetId: isHeadedNow ? "tgt_headed" : "tgt_headless",
                        label: activeLabel,
                        url: isHeadedNow
                          ? "https://protected.example.com/dashboard"
                          : "https://protected.example.com/?__cf_chl_rt_tk=abc",
                        title: isHeadedNow ? "Dashboard" : "Just a moment...",
                        active: true,
                      },
                    ]
                  : [{ tabId: "t0", targetId: "tgt0", url: "about:blank", active: true }],
              },
            }),
            stderr: "",
          };
        }
        if (args.includes("get") && args.includes("url")) {
          return {
            stdout: isHeadedNow
              ? "https://protected.example.com/dashboard"
              : "https://protected.example.com/?__cf_chl_rt_tk=abc",
            stderr: "",
          };
        }
        if (args.includes("eval")) return { stdout: '"complete"', stderr: "" };
        if (args.includes("snapshot")) {
          return {
            stdout: isHeadedNow ? '@e1 button "Continue"\n@e2 link "Settings"' : "",
            stderr: "",
          };
        }
        return { stdout: "OK", stderr: "" };
      },
    };

    const bridge = new BrowserBridge({
      profilesDir,
      executor,
      hasGraphicalDesktop: () => true,
      focusNativeWindow: async (opts) => {
        focusCalls.push({ titleHint: opts?.titleHint });
        return { focused: true, method: "mock_os" };
      },
    });

    const acquired = await bridge.acquireTabLeaseWithSnapshot({
      profileId: "work-cf",
      sessionId: "sess_cf",
      initialUrl: "https://protected.example.com/",
      includeInitialSnapshot: true,
      autoEscalateHeaded: true,
    });

    // Should have automatically escalated from headless -> headed + human preserving the exact same profileDir
    expect(acquired.lease.launchMode).toBe("headed");
    expect(acquired.lease.inputMode).toBe("human");
    expect(acquired.stateSummary?.launchMode).toBe("headed");
    expect(acquired.stateSummary?.challenge).toBeUndefined();

    const expectedProfileDir = join(profilesDir, "work-cf");
    const closeHeadlessCall = calls.find(
      (c) => c.includes("--profile") && c.includes(expectedProfileDir) && c[c.length - 1] === "close",
    );
    const launchHeadedCall = calls.find(
      (c) =>
        c.includes("--profile") &&
        c.includes(expectedProfileDir) &&
        c.includes("--headed") &&
        c.includes("--input-mode"),
    );
    expect(closeHeadlessCall).toBeDefined();
    expect(launchHeadedCall).toBeDefined();

    // Explicit focusWindow brings tab & native OS window to front
    const focusRes = await bridge.focusWindow({
      profileId: "work-cf",
      leaseId: acquired.lease.leaseId,
    });
    expect(focusRes.focused).toBe(true);
    expect(focusCalls).toHaveLength(1);
    expect(focusCalls[0]?.titleHint).toBe("Dashboard");

    // Calling escalateProfileMode again is an idempotent no-op
    const escAgain = await bridge.escalateProfileMode({
      profileId: "work-cf",
      leaseId: acquired.lease.leaseId,
      targetMode: "headed",
      focusWindow: true,
    });
    expect(escAgain.escalated).toBe(false);
    expect(escAgain.launchMode).toBe("headed");
    expect(escAgain.focused).toBe(true);

    await bridge.dispose();
  });
});
