// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import {
  BrowserTakeoverView,
  formatNonRetryableBrowserWsCloseMessage,
  isNonRetryableBrowserWsClose,
} from "./views/BrowserTakeoverView.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import type { NodeSummary } from "./lib/api.js";

class MockBrowserWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockBrowserWebSocket[] = [];

  readonly url: string;
  readyState = MockBrowserWebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    MockBrowserWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = MockBrowserWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  emitOpen(): void {
    this.readyState = MockBrowserWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitServerClose(code: number, reason = ""): void {
    this.readyState = MockBrowserWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

const ONLINE_BROWSER_NODE: NodeSummary = {
  id: "node-browser-1",
  name: "Browser Node",
  platform: "linux",
  arch: "x64",
  status: "online",
  capabilities: {
    acpProviders: ["mock-acp"],
    herdrCore: true,
    agentBrowser: true,
    chromiumAvailable: true,
    osSandbox: "none",
    cow: "none",
  },
  allowedRoots: [],
  lastHeartbeat: Date.now(),
};

describe("BrowserTakeoverView non-retryable WebSocket close handling", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockBrowserWebSocket.instances = [];
    vi.useFakeTimers();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockBrowserWebSocket;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/browser/takeovers")) {
        return new Response(JSON.stringify({ takeovers: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/browser/profiles")) {
        return new Response(JSON.stringify({ profiles: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/browser/tabs")) {
        return new Response(JSON.stringify({ tabs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
  });

  it("classifies permanent policy/auth/unsupported close codes as non-retryable and transient drops as retryable", () => {
    expect(isNonRetryableBrowserWsClose(1008, "UNSUPPORTED_VIRTUAL_WS_PATH")).toBe(true);
    expect(isNonRetryableBrowserWsClose(4001, "DEVICE_REVOKED")).toBe(true);
    expect(isNonRetryableBrowserWsClose(4003, "FORBIDDEN_SCOPE")).toBe(true);
    expect(isNonRetryableBrowserWsClose(4404, "NOT_FOUND")).toBe(true);
    expect(isNonRetryableBrowserWsClose(1006, "")).toBe(false);
    expect(isNonRetryableBrowserWsClose(1012, "TRANSPORT_SWITCHED")).toBe(false);

    expect(formatNonRetryableBrowserWsCloseMessage(1008, "UNSUPPORTED_VIRTUAL_WS_PATH")).toContain(
      "已停止自动重连",
    );
    expect(formatNonRetryableBrowserWsCloseMessage(4001, "DEVICE_REVOKED")).toContain("已吊销");
    expect(formatNonRetryableBrowserWsCloseMessage(4003, "FORBIDDEN_SCOPE")).toContain("无权");
  });

  it("immediately stops auto-reconnect loop on permanent close code 1008 and displays clear status message", async () => {
    render(
      <ConfirmProvider>
        <BrowserTakeoverView
          hubUrl="http://127.0.0.1:18787"
          nodes={[ONLINE_BROWSER_NODE]}
          routeParams={{ nodeId: "node-browser-1", profileId: "work-sso", mode: "spectate" }}
        />
      </ConfirmProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(MockBrowserWebSocket.instances).toHaveLength(1);
    const ws1 = MockBrowserWebSocket.instances[0]!;
    expect(ws1.url).toContain("/ws/browser/node-browser-1/work-sso");

    act(() => {
      ws1.emitServerClose(1008, "UNSUPPORTED_VIRTUAL_WS_PATH");
    });

    const badge = screen.getByTestId("browser-status-msg");
    expect(badge.textContent).toContain("已停止自动重连");
    expect(badge.textContent).toContain("1008");
    expect(badge.textContent).not.toContain("(1/4)");

    // Advance well past all 4 exponential backoff windows -> strictly ZERO reconnect attempts
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(MockBrowserWebSocket.instances).toHaveLength(1);
  });

  it("immediately stops auto-reconnect loop on revoked close code 4001 while still auto-reconnecting on transient 1006", async () => {
    const { unmount } = render(
      <ConfirmProvider>
        <BrowserTakeoverView
          hubUrl="http://127.0.0.1:18787"
          nodes={[ONLINE_BROWSER_NODE]}
          routeParams={{ nodeId: "node-browser-1", profileId: "work-sso", mode: "spectate" }}
        />
      </ConfirmProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(MockBrowserWebSocket.instances).toHaveLength(1);

    act(() => {
      MockBrowserWebSocket.instances[0]!.emitServerClose(4001, "DEVICE_REVOKED");
    });

    expect(screen.getByTestId("browser-status-msg").textContent).toContain("4001");
    expect(screen.getByTestId("browser-status-msg").textContent).toContain("已停止自动重连");

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(MockBrowserWebSocket.instances).toHaveLength(1);
    unmount();

    // Contrast: transient abnormal drop 1006 still triggers auto-reconnect (1/4)
    MockBrowserWebSocket.instances = [];
    render(
      <ConfirmProvider>
        <BrowserTakeoverView
          hubUrl="http://127.0.0.1:18787"
          nodes={[ONLINE_BROWSER_NODE]}
          routeParams={{ nodeId: "node-browser-1", profileId: "work-sso", mode: "spectate" }}
        />
      </ConfirmProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(MockBrowserWebSocket.instances).toHaveLength(1);

    act(() => {
      MockBrowserWebSocket.instances[0]!.emitOpen();
      MockBrowserWebSocket.instances[0]!.emitServerClose(1006, "");
    });

    expect(screen.getByTestId("browser-status-msg").textContent).toContain("(1/4)");

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(MockBrowserWebSocket.instances).toHaveLength(2);
  });
});
