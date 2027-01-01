// @vitest-environment happy-dom
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { InlineVisualCard } from "./components/InlineVisualCard.js";
import {
  InspectorWebPreviewPane,
  WEB_PREVIEW_IFRAME_SANDBOX,
  WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX,
} from "./components/inspector/InspectorWebPreviewPane.js";
import {
  BrowserTakeoverView,
  drawBrowserFrameToCanvas,
} from "./views/BrowserTakeoverView.js";
import { StructuredApprovalCard } from "./components/conversation/StructuredApprovalCard.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import type { NodeSummary, SessionSummary } from "./lib/api.js";
import type { TurnApprovalItem } from "./lib/chat-stream.js";

function setHappyDomUrl(url: string): void {
  const w = window as unknown as { happyDOM?: { setURL?: (next: string) => void } };
  if (typeof w.happyDOM?.setURL === "function") {
    w.happyDOM.setURL(url);
  }
}

beforeEach(() => {
  setHappyDomUrl("http://127.0.0.1:8791/");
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

describe("DOM Component Tests — InlineVisualCard", () => {
  it("enforces sandbox='allow-scripts' (never allow-same-origin), zero-network CSP, and </script>-safe cardId escaping", () => {
    const maliciousId = "vis</script><script>alert(1)</script>";
    const { container } = render(
      <InlineVisualCard
        id={maliciousId}
        title="Latency Chart"
        html="<div id='chart'>OK</div>"
        theme="light"
      />,
    );

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");

    const srcDoc = iframe?.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );
    expect(srcDoc).toContain("\\u003c/script>");
    expect(srcDoc).not.toContain(`var id = "${maliciousId}"`);
  });

  it("handles iframe resize postMessage with strict source/id filtering and height clamping, plus source & fullscreen toggles", async () => {
    const { container } = render(
      <InlineVisualCard
        id="vis_resize_1"
        title="Architecture Card"
        html="<svg><rect width='100' height='50'/></svg>"
        theme="dark"
      />,
    );

    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.style.height).toBe("120px");

    const fakeContentWindow = {} as Window;
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeContentWindow,
      configurable: true,
    });

    // Ignored: mismatched source window
    fireEvent(
      window,
      new MessageEvent("message", {
        source: {} as Window,
        data: { type: "nous-visual-resize", id: "vis_resize_1", height: 400 },
      }),
    );
    expect(iframe.style.height).toBe("120px");

    // Ignored: mismatched card id from same source
    fireEvent(
      window,
      new MessageEvent("message", {
        source: fakeContentWindow,
        data: { type: "nous-visual-resize", id: "other_card", height: 400 },
      }),
    );
    expect(iframe.style.height).toBe("120px");

    // Accepted: matching source and id -> ceil(318.2) + 2 = 321px
    fireEvent(
      window,
      new MessageEvent("message", {
        source: fakeContentWindow,
        data: { type: "nous-visual-resize", id: "vis_resize_1", height: 318.2 },
      }),
    );
    await waitFor(() => {
      expect(iframe.style.height).toBe("321px");
    });

    // Clamped to MAX_HEIGHT (680px)
    fireEvent(
      window,
      new MessageEvent("message", {
        source: fakeContentWindow,
        data: { type: "nous-visual-resize", id: "vis_resize_1", height: 2400 },
      }),
    );
    await waitFor(() => {
      expect(iframe.style.height).toBe("680px");
    });

    // Toggle HTML source view and back
    fireEvent.click(screen.getByTestId("inline-visual-source-btn"));
    expect(screen.getByTestId("inline-visual-source").textContent).toContain("<svg>");
    fireEvent.click(screen.getByTestId("inline-visual-source-btn"));
    expect(container.querySelector("iframe")).not.toBeNull();

    // Open fullscreen lightbox and dismiss via Escape
    fireEvent.click(screen.getByTestId("inline-visual-fullscreen-btn"));
    expect(screen.getByTestId("inline-visual-lightbox")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("inline-visual-lightbox")).toBeNull();
    });
  });
});

describe("DOM Component Tests — InspectorWebPreviewPane", () => {
  it("drops allow-same-origin for same-origin Hub proxy URLs while preserving cross-origin preview sandbox", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: false }), { status: 404 }),
    );
    const onConsumed = vi.fn();

    const sameOriginProxyUrl = "http://127.0.0.1:8791/api/v1/nodes/node_1/proxy/5173/index.html";
    const { container, rerender } = render(
      <InspectorWebPreviewPane
        active
        sessionId="sess_preview_same"
        requestedUrl={sameOriginProxyUrl}
        onConsumedRequestedUrl={onConsumed}
        hubUrl="http://127.0.0.1:8791"
      />,
    );

    await waitFor(() => {
      const iframe = container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("src")).toBe(sameOriginProxyUrl);
      expect(iframe?.getAttribute("sandbox")).toBe(WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX);
      expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe?.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    });
    expect(onConsumed).toHaveBeenCalledTimes(1);

    // Cross-origin preview URL preserves allow-same-origin (still never allow-top-navigation)
    const crossOriginUrl = "https://docs.example.com/guide";
    rerender(
      <InspectorWebPreviewPane
        active
        sessionId="sess_preview_same"
        requestedUrl={crossOriginUrl}
        onConsumedRequestedUrl={onConsumed}
        hubUrl="http://127.0.0.1:8791"
      />,
    );

    await waitFor(() => {
      const iframe = container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("src")).toBe(crossOriginUrl);
      expect(iframe?.getAttribute("sandbox")).toBe(WEB_PREVIEW_IFRAME_SANDBOX);
      expect(iframe?.getAttribute("sandbox")).toContain("allow-same-origin");
      expect(iframe?.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    });

    // Forbidden scheme submitted via address bar is rejected cleanly without mutating iframe src
    const addressInput = container.querySelector("input[type='text']") as HTMLInputElement;
    expect(addressInput).not.toBeNull();
    fireEvent.change(addressInput, { target: { value: "javascript:alert(1)" } });
    fireEvent.submit(addressInput.closest("form")!);

    await waitFor(() => {
      expect(container.textContent).toContain("http:// 与 https://");
      const iframe = container.querySelector("iframe");
      expect(iframe?.getAttribute("src")).toBe(crossOriginUrl);
    });

    fetchMock.mockRestore();
  });
});

describe("DOM Component Tests — BrowserTakeoverView", () => {
  it("sends real end-to-end ack strictly AFTER canvas drawImage succeeds, and never on null canvas/ctx or draw failure", () => {
    const img = {} as CanvasImageSource;
    const send = vi.fn();
    const openWs = { readyState: 1, send };

    // 1. Null canvas -> false, zero ack
    expect(
      drawBrowserFrameToCanvas({
        canvas: null,
        img,
        width: 1280,
        height: 720,
        ws: openWs,
        seq: 1,
      }),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // 2. Canvas returning null 2D context -> false, zero ack
    const canvasNoCtx = document.createElement("canvas");
    vi.spyOn(canvasNoCtx, "getContext").mockReturnValue(null);
    expect(
      drawBrowserFrameToCanvas({
        canvas: canvasNoCtx,
        img,
        width: 1280,
        height: 720,
        ws: openWs,
        seq: 2,
      }),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // 3. drawImage throws -> exception propagates and NO ack is sent
    const canvasThrow = document.createElement("canvas");
    vi.spyOn(canvasThrow, "getContext").mockReturnValue({
      drawImage: () => {
        throw new Error("decode draw failed");
      },
    } as unknown as CanvasRenderingContext2D);
    expect(() =>
      drawBrowserFrameToCanvas({
        canvas: canvasThrow,
        img,
        width: 640,
        height: 360,
        ws: openWs,
        seq: 3,
      }),
    ).toThrow("decode draw failed");
    expect(send).not.toHaveBeenCalled();

    // 4. drawImage succeeds -> canvas resized, drawImage called strictly BEFORE ws.send(ack)
    const callOrder: string[] = [];
    const canvasOk = document.createElement("canvas");
    const drawImage = vi.fn(() => {
      callOrder.push("drawImage");
    });
    vi.spyOn(canvasOk, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    const orderedSend = vi.fn((payload: string) => {
      callOrder.push(`send:${payload}`);
    });

    const painted = drawBrowserFrameToCanvas({
      canvas: canvasOk,
      img,
      width: 1024,
      height: 600,
      ws: { readyState: 1, send: orderedSend },
      seq: 42,
    });
    expect(painted).toBe(true);
    expect(canvasOk.width).toBe(1024);
    expect(canvasOk.height).toBe(600);
    expect(drawImage).toHaveBeenCalledWith(img, 0, 0, 1024, 600);
    expect(callOrder).toEqual(["drawImage", 'send:{"type":"ack","seq":42}']);

    // 5. Closed WS -> still draws to canvas, skips ack send
    const closedSend = vi.fn();
    expect(
      drawBrowserFrameToCanvas({
        canvas: canvasOk,
        img,
        width: 1024,
        height: 600,
        ws: { readyState: 3, send: closedSend },
        seq: 43,
      }),
    ).toBe(true);
    expect(closedSend).not.toHaveBeenCalled();
  });

  it("mounts BrowserTakeoverView cleanly and renders unready diagnostic state when no browser-capable node is online", () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ profiles: [], takeovers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const offlineNode: NodeSummary = {
      id: "node_offline",
      name: "Offline DevBox",
      platform: "linux",
      arch: "x64",
      status: "offline",
      lastHeartbeat: Date.now() - 60_000,
      capabilities: {
        acpProviders: ["agy-acp"],
        herdrCore: false,
        agentBrowser: false,
        chromiumAvailable: false,
        osSandbox: "none",
        cow: "none",
      },
    };

    const { container } = render(
      <ConfirmProvider>
        <BrowserTakeoverView hubUrl="http://127.0.0.1:8791" nodes={[offlineNode]} />
      </ConfirmProvider>,
    );
    expect(container.textContent).toContain("Offline DevBox");
  });
});

describe("DOM Component Tests — StructuredApprovalCard & ConversationComposer", () => {
  const baseApproval: TurnApprovalItem = {
    approvalId: "appr_dom_1",
    toolName: "run_command",
    summary: "Run deployment cleanup script",
    commandPreview: Array.from({ length: 14 }, (_, idx) => `echo "step-${idx + 1}"`).join("\n"),
    matchedSnippet: 'echo "step-9"',
    matchedRule: "shell_exec",
    riskTier: "hard_l2",
    level: "L2",
    denyAllowSession: false,
    createdAt: Date.now(),
  };

  it("transitions StructuredApprovalCard across non-cacheable redline, cacheable actions, command expand/collapse, and post-reject capture", () => {
    const onResolve = vi.fn();
    const onQuickCapture = vi.fn();

    // 1. Non-cacheable redline: only Allow Once & Reject (NO Allow Session button)
    const { rerender } = render(
      <StructuredApprovalCard
        approval={{ ...baseApproval, denyAllowSession: true }}
        isCancelled={false}
        onResolve={onResolve}
        onQuickCapture={onQuickCapture}
      />,
    );

    expect(screen.getByTestId("approval-allow-once-btn")).toBeTruthy();
    expect(screen.queryByTestId("approval-allow-session-btn")).toBeNull();
    expect(screen.getByTestId("approval-deny-btn")).toBeTruthy();

    fireEvent.click(screen.getByTestId("approval-allow-once-btn"));
    expect(onResolve).toHaveBeenLastCalledWith("appr_dom_1", "allow_once");

    // Long command (>10 lines) starts collapsed and toggles open/closed
    const toggleBtn = screen.getByTestId("approval-command-toggle");
    expect(toggleBtn.textContent).toContain("展开完整命令 (共 14 行)");
    fireEvent.click(toggleBtn);
    expect(toggleBtn.textContent).toContain("收起命令");

    // 2. Cacheable approval exposes Allow This Session button
    rerender(
      <StructuredApprovalCard
        approval={{ ...baseApproval, denyAllowSession: false }}
        isCancelled={false}
        onResolve={onResolve}
        onQuickCapture={onQuickCapture}
      />,
    );
    fireEvent.click(screen.getByTestId("approval-allow-session-btn"));
    expect(onResolve).toHaveBeenLastCalledWith("appr_dom_1", "allow_session");

    fireEvent.click(screen.getByTestId("approval-deny-btn"));
    expect(onResolve).toHaveBeenLastCalledWith("appr_dom_1", "reject");

    // 3. Resolved rejected state hides action buttons and shows post-reject capture bar
    rerender(
      <StructuredApprovalCard
        approval={{ ...baseApproval, resolvedDecision: "reject" }}
        isCancelled={false}
        onResolve={onResolve}
        onQuickCapture={onQuickCapture}
      />,
    );
    expect(screen.queryByTestId("approval-allow-once-btn")).toBeNull();
    expect(screen.queryByTestId("approval-deny-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("approval-post-reject-capture-btn"));
    expect(onQuickCapture).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "appr_dom_1" }),
      { rejected: true },
    );
  });

  it("handles ConversationComposer typing, submit enablement, send action, and running cancel transition", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ templates: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const setPromptState = vi.fn();
    const setPromptProgrammatically = vi.fn();
    const onSendOrSteer = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn().mockResolvedValue(undefined);

    const session: SessionSummary = {
      id: "sess_composer_dom",
      botId: "bot_1",
      nodeId: "node_1",
      title: "DOM Test Session",
      status: "idle",
      provider: "agy-acp",
      model: "gemini-4-neon",
      effort: "medium",
      permissionMode: "auto_edit",
      generation: 1,
      turnCount: 0,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const sharedProps = {
      hubUrl: "http://127.0.0.1:8791",
      session,
      sending: false,
      isViewingOlderSegment: false,
      setPromptState,
      setPromptProgrammatically,
      syncTextareaHeight: vi.fn(),
      textareaRef: createRef<HTMLTextAreaElement>(),
      fileInputRef: createRef<HTMLInputElement>(),
      attachments: [],
      onRemoveAttachment: vi.fn(),
      onUploadFiles: vi.fn().mockResolvedValue(undefined),
      onPaste: vi.fn(),
      matchedSlashCommands: [],
      showSlashHints: false,
      slashActiveIdx: 0,
      setSlashActiveIdx: vi.fn(),
      executeSlashCommand: vi.fn().mockReturnValue(false),
      modelGroups: {
        primary: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
        others: [],
      },
      customModelInput: "",
      setCustomModelInput: vi.fn(),
      onSwitchModel: vi.fn().mockResolvedValue(undefined),
      permissionMode: "auto_edit" as const,
      onChangePermissionMode: vi.fn(),
      pasteShortcutLabel: "Ctrl+V",
      onCancel,
      onSendOrSteer,
    };

    // 1. Empty idle composer: textarea updates state; send button disabled
    const { container, rerender } = render(
      <ConversationComposer {...sharedProps} isRunning={false} prompt="" />,
    );
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea, { target: { value: "Verify protocol alignment" } });
    expect(setPromptState).toHaveBeenCalledWith("Verify protocol alignment");

    const sendBtnEmpty = container.querySelector("#send-turn-btn") as HTMLButtonElement;
    expect(sendBtnEmpty).not.toBeNull();
    expect(sendBtnEmpty.disabled).toBe(true);

    // 2. Non-empty idle composer: send button enabled and invokes onSendOrSteer
    rerender(
      <ConversationComposer
        {...sharedProps}
        isRunning={false}
        prompt="Verify protocol alignment"
      />,
    );
    const sendBtnReady = container.querySelector("#send-turn-btn") as HTMLButtonElement;
    expect(sendBtnReady).not.toBeNull();
    expect(sendBtnReady.disabled).toBe(false);
    fireEvent.click(sendBtnReady);
    await waitFor(() => {
      expect(onSendOrSteer).toHaveBeenCalledTimes(1);
    });

    // 3. Running composer: exposes stop button and invokes onCancel
    rerender(
      <ConversationComposer
        {...sharedProps}
        session={{ ...session, status: "running" }}
        isRunning
        prompt=""
      />,
    );
    const stopBtn = container.querySelector(".nous-composer-stop-btn") as HTMLButtonElement;
    expect(stopBtn).not.toBeNull();
    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledTimes(1);
    });
  });
});
