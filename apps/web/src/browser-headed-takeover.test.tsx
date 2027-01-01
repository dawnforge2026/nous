// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  escalateBrowserProfileMode,
  focusBrowserWindow,
  type BrowserTakeoverRecord,
} from "./lib/api.js";
import {
  BROWSER_MOUSE_MOVE_THROTTLE_MS,
  formatBrowserEscalateError,
  getBrowserLaunchModeMeta,
  shouldForwardThrottledMouseMove,
} from "./lib/browser-takeover-ux.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";
import { BrowserTakeoverCard } from "./components/conversation/BrowserTakeoverCard.js";
import { BrowserChromeToolbar } from "./views/browser-takeover/BrowserToolbarAndTabs.js";
import { toTakeoverCardItem } from "./components/needs-you/helpers.js";

const HUB_URL = "http://127.0.0.1:8791";

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    // ignore
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Browser headed/attach launch modes, native takeover & 16ms mouseMoved throttle", () => {
  it("exposes escalateBrowserProfileMode and focusBrowserWindow REST API helpers", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        mockJsonResponse({
          profileId: "work-sso",
          launchMode: "headed",
          inputMode: "human",
          escalated: true,
          focused: true,
          leaseIds: ["lease-1"],
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          profileId: "work-sso",
          leaseId: "lease-1",
          focused: true,
          tabBroughtToFront: true,
          method: "osascript",
        }),
      );

    const esc = await escalateBrowserProfileMode(HUB_URL, "node/1", "work sso", {
      leaseId: "lease-1",
      targetMode: "headed",
      inputMode: "human",
      focusWindow: true,
    });
    expect(esc.launchMode).toBe("headed");
    expect(esc.escalated).toBe(true);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      `${HUB_URL}/api/v1/nodes/node%2F1/browser/profiles/work%20sso/escalate`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          leaseId: "lease-1",
          targetMode: "headed",
          inputMode: "human",
          focusWindow: true,
        }),
      }),
    );

    const focus = await focusBrowserWindow(HUB_URL, "node/1", "work sso", {
      leaseId: "lease-1",
    });
    expect(focus.focused).toBe(true);
    expect(focus.tabBroughtToFront).toBe(true);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      `${HUB_URL}/api/v1/nodes/node%2F1/browser/profiles/work%20sso/focus-window`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ leaseId: "lease-1" }),
      }),
    );
  });

  it("projects handoffKind, launchMode, and autoResumeOnClear from durable browser_takeover_req and BrowserTakeoverRecord", () => {
    const turns = buildConversationTimeline(
      [
        {
          seq: 1,
          eventId: "ev_u1",
          sessionId: "sess-1",
          turnIndex: 1,
          generation: 1,
          kind: "user_msg",
          payload: { text: "请帮我登录系统" },
          createdAt: 1_760_000_000_000,
        },
        {
          seq: 2,
          eventId: "ev_tk_1",
          sessionId: "sess-1",
          turnIndex: 1,
          generation: 1,
          kind: "browser_takeover_req",
          payload: {
            takeoverId: "tk_native_1",
            nodeId: "node-mac",
            profileId: "work-sso",
            leaseId: "lease-mac-1",
            origin: "bot_request",
            status: "waiting_human",
            reason: "遇到 Cloudflare 验证，请在本机浏览器窗口完成验证",
            handoffKind: "native_window",
            launchMode: "headed",
            autoResumeOnClear: true,
          },
          createdAt: 1_760_000_001_000,
        },
      ],
      [],
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]!.takeovers).toHaveLength(1);
    expect(turns[0]!.takeovers[0]).toMatchObject({
      takeoverId: "tk_native_1",
      handoffKind: "native_window",
      launchMode: "headed",
      autoResumeOnClear: true,
    });

    const record: BrowserTakeoverRecord = {
      id: "tk_rec_1",
      sessionId: "sess-1",
      nodeId: "node-mac",
      profileId: "work-sso",
      leaseId: "lease-mac-1",
      origin: "bot_request",
      status: "waiting_human",
      reason: "请完成验证",
      requestedGeneration: 1,
      createdAt: 1_760_000_001_000,
      updatedAt: 1_760_000_001_000,
      handoffKind: "native_window",
      launchMode: "attach",
      autoResumeOnClear: true,
    };
    expect(toTakeoverCardItem(record)).toMatchObject({
      takeoverId: "tk_rec_1",
      handoffKind: "native_window",
      launchMode: "attach",
      autoResumeOnClear: true,
    });
  });

  it("renders native_window BrowserTakeoverCard CTAs (focus window, direct complete, canvas fallback) and auto-resume hint", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        mockJsonResponse({
          profileId: "work-sso",
          leaseId: "lease-1",
          focused: true,
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          resumed: true,
          takeover: { id: "tk_native_2", status: "completed" },
        }),
      );
    const onTakeover = vi.fn();
    const onCompleted = vi.fn();

    render(
      <BrowserTakeoverCard
        hubUrl={HUB_URL}
        takeover={{
          takeoverId: "tk_native_2",
          nodeId: "node-mac",
          profileId: "work-sso",
          leaseId: "lease-1",
          origin: "bot_request",
          status: "waiting_human",
          reason: "Cloudflare Turnstile 验证",
          handoffKind: "native_window",
          launchMode: "headed",
          autoResumeOnClear: true,
          createdAt: 1_760_000_000_000,
        }}
        cancelling={false}
        onTakeover={onTakeover}
        onCancel={() => undefined}
        onCompleted={onCompleted}
      />,
    );

    expect(screen.getByTestId("browser-takeover-launch-mode").textContent).toBe("有头窗口");
    expect(screen.getByTestId("browser-takeover-auto-resume-hint").textContent).toContain("自动检测并恢复");
    expect(screen.queryByTestId("browser-takeover-escalate-headed")).toBeNull();

    const focusBtn = screen.getByTestId("browser-takeover-focus-window");
    expect(focusBtn.textContent).toContain("唤起本机浏览器窗口");
    fireEvent.click(focusBtn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `${HUB_URL}/api/v1/nodes/node-mac/browser/profiles/work-sso/focus-window`,
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(screen.getByTestId("browser-takeover-action-feedback").textContent).toContain("已唤起本机浏览器窗口");

    const canvasBtn = screen.getByTestId("browser-takeover-open-canvas");
    expect(canvasBtn.textContent).toContain("远程画面接管");
    fireEvent.click(canvasBtn);
    expect(onTakeover).toHaveBeenCalledWith({
      nodeId: "node-mac",
      profileId: "work-sso",
      leaseId: "lease-1",
      takeoverId: "tk_native_2",
      mode: "interactive",
    });

    const completeBtn = screen.getByTestId("browser-takeover-complete-direct");
    expect(completeBtn.textContent).toContain("已完成验证，交回 Bot");
    fireEvent.click(completeBtn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `${HUB_URL}/api/v1/browser/takeovers/tk_native_2/complete`,
        expect.objectContaining({ method: "POST" }),
      );
      expect(onCompleted).toHaveBeenCalledWith("tk_native_2");
      expect(screen.getByTestId("browser-takeover-card").getAttribute("data-status")).toBe("completed");
    });
  });

  it("renders headless BrowserTakeoverCard with one-click escalate-headed CTA, transitions to native_window on success, and surfaces BROWSER_HEADED_UNAVAILABLE cleanly", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        mockJsonResponse(
          { error: "BROWSER_HEADED_UNAVAILABLE: no graphical display detected" },
          409,
        ),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          profileId: "work-sso",
          launchMode: "headed",
          inputMode: "human",
          escalated: true,
          focused: true,
          leaseIds: ["lease-h1"],
        }),
      );

    render(
      <BrowserTakeoverCard
        hubUrl={HUB_URL}
        takeover={{
          takeoverId: "tk_headless_1",
          nodeId: "node-linux",
          profileId: "work-sso",
          leaseId: "lease-h1",
          origin: "bot_request",
          status: "waiting_human",
          reason: "需要通过人机校验",
          handoffKind: "canvas_stream",
          launchMode: "headless",
          createdAt: 1_760_000_000_000,
        }}
        cancelling={false}
        onTakeover={() => undefined}
        onCancel={() => undefined}
      />,
    );

    expect(screen.getByTestId("browser-takeover-launch-mode").textContent).toBe("无头");
    const escalateBtn = screen.getByTestId("browser-takeover-escalate-headed");
    expect(escalateBtn.textContent).toContain("切换有头真窗口");

    // 1st click: fails with BROWSER_HEADED_UNAVAILABLE -> clean error feedback, stays canvas_stream
    fireEvent.click(escalateBtn);
    await waitFor(() => {
      expect(screen.getByTestId("browser-takeover-action-feedback").textContent).toContain(
        "BROWSER_HEADED_UNAVAILABLE",
      );
    });
    expect(screen.queryByTestId("browser-takeover-focus-window")).toBeNull();

    // 2nd click: succeeds -> updates card locally to headed + native_window CTAs
    fireEvent.click(screen.getByTestId("browser-takeover-escalate-headed"));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith(
        `${HUB_URL}/api/v1/nodes/node-linux/browser/profiles/work-sso/escalate`,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            leaseId: "lease-h1",
            targetMode: "headed",
            inputMode: "human",
            focusWindow: true,
          }),
        }),
      );
      expect(screen.getByTestId("browser-takeover-launch-mode").textContent).toBe("有头窗口");
      expect(screen.getByTestId("browser-takeover-focus-window").textContent).toContain(
        "唤起本机浏览器窗口",
      );
      expect(screen.getByTestId("browser-takeover-complete-direct").textContent).toContain(
        "已完成验证，交回 Bot",
      );
    });
  });

  it("renders BrowserChromeToolbar launch mode badge labels and headed/focus actions cleanly", () => {
    expect(getBrowserLaunchModeMeta("headless")?.label).toBe("无头");
    expect(getBrowserLaunchModeMeta("headed")?.label).toBe("有头窗口");
    expect(getBrowserLaunchModeMeta("attach")?.label).toBe("系统浏览器");
    expect(getBrowserLaunchModeMeta(null)).toBeNull();
    expect(formatBrowserEscalateError(new Error("BROWSER_HEADED_UNAVAILABLE"))).toContain(
      "无图形桌面环境",
    );

    const onFocusWindow = vi.fn().mockResolvedValue(undefined);
    const onEscalateHeaded = vi.fn().mockResolvedValue(undefined);

    const baseProps = {
      profileId: "work-sso",
      tabs: [],
      tabsBusy: false,
      nodeOnline: true,
      browserCapable: true,
      streaming: false,
      streamMode: "interactive" as const,
      navBusy: false,
      urlInput: "https://example.com",
      currentUrl: "https://example.com",
      urlError: null,
      onFocusTab: async () => undefined,
      onCloseTab: async () => undefined,
      onNewTab: async () => undefined,
      onNavigateAction: async () => undefined,
      onUrlSubmit: async () => undefined,
      onUrlFocus: () => undefined,
      onUrlBlur: () => undefined,
      onUrlChange: () => undefined,
      onUrlEscape: () => undefined,
      onFocusWindow,
      onEscalateHeaded,
      connectionControls: null,
    };

    const { rerender } = render(<BrowserChromeToolbar {...baseProps} launchMode="headless" />);
    expect(screen.getByTestId("browser-launch-mode-badge").textContent).toBe("无头");
    const escBtn = screen.getByTestId("browser-toolbar-escalate-headed");
    expect(escBtn.textContent).toContain("切有头模式");
    expect(screen.queryByTestId("browser-toolbar-focus-window")).toBeNull();
    fireEvent.click(escBtn);
    expect(onEscalateHeaded).toHaveBeenCalledTimes(1);

    rerender(<BrowserChromeToolbar {...baseProps} launchMode="headed" />);
    expect(screen.getByTestId("browser-launch-mode-badge").textContent).toBe("有头窗口");
    const focusBtn = screen.getByTestId("browser-toolbar-focus-window");
    expect(focusBtn.textContent).toContain("置前真窗口");
    expect(screen.queryByTestId("browser-toolbar-escalate-headed")).toBeNull();
    fireEvent.click(focusBtn);
    expect(onFocusWindow).toHaveBeenCalledTimes(1);

    rerender(<BrowserChromeToolbar {...baseProps} launchMode="attach" />);
    expect(screen.getByTestId("browser-launch-mode-badge").textContent).toBe("系统浏览器");
    expect(screen.getByTestId("browser-toolbar-focus-window").textContent).toContain("置前真窗口");
  });

  it("enforces 16ms mouseMoved throttle while preserving strict real end-to-end ack after drawImage()", () => {
    expect(BROWSER_MOUSE_MOVE_THROTTLE_MS).toBe(16);
    expect(shouldForwardThrottledMouseMove(1000, 1015)).toBe(false);
    expect(shouldForwardThrottledMouseMove(1000, 1016)).toBe(true);
    expect(shouldForwardThrottledMouseMove(1000, 1020)).toBe(true);

    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const viewSrc = readFileSync(join(srcRoot, "views", "BrowserTakeoverView.tsx"), "utf8");
    expect(viewSrc).toContain("shouldForwardThrottledMouseMove");
    expect(viewSrc).not.toContain("lastMouseMoveAtRef.current < 50");

    // Strict real-ack invariant (AGENTS.md §4.6)
    const drawIdx = viewSrc.indexOf("drawImage(");
    const ackIdx = viewSrc.indexOf('type: "ack"');
    expect(drawIdx).toBeGreaterThan(-1);
    expect(ackIdx).toBeGreaterThan(drawIdx);
    expect(viewSrc.match(/type:\s*["']ack["']/g)).toHaveLength(1);
  });
});
