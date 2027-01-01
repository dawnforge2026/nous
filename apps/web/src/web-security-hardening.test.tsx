import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateWebPreviewAllowlistTransition,
  resolveWebPreviewIframeSandbox,
  WEB_PREVIEW_IFRAME_SANDBOX,
  WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX,
} from "./components/inspector/InspectorWebPreviewPane.js";
import { drawBrowserFrameToCanvas } from "./views/BrowserTakeoverView.js";
import {
  decodeMobileStreamFrame,
  type MobileFrameDecodeImage,
} from "./views/cua/MobileCuaDeck.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(...parts: string[]): string {
  return readFileSync(join(SRC_ROOT, ...parts), "utf8");
}

function makeFakeCanvas(opts?: { withContext?: boolean; drawThrows?: boolean }) {
  const drawCalls: Array<{ img: unknown; x: number; y: number; w: number; h: number }> = [];
  const ctx =
    opts?.withContext === false
      ? null
      : {
          drawImage: vi.fn((img: unknown, x: number, y: number, w: number, h: number) => {
            if (opts?.drawThrows) {
              throw new Error("canvas draw failed");
            }
            drawCalls.push({ img, x, y, w, h });
          }),
        };
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn((kind: string) => (kind === "2d" ? ctx : null)),
  } as unknown as HTMLCanvasElement;
  return { canvas, ctx, drawCalls };
}

describe("Web Security Hardening: Same-Origin Sandbox, Allowlist Scoping & Strict Real-Ack", () => {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

  afterEach(() => {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  });

  describe("P0: resolveWebPreviewIframeSandbox (same-origin sandbox bypass prevention)", () => {
    it("drops allow-same-origin for absolute same-origin URLs including Hub reverse-proxy endpoints", () => {
      const sameOriginCases: Array<[string, string]> = [
        [
          "http://127.0.0.1:8787/api/v1/nodes/node-1/proxy/5173/index.html",
          "http://127.0.0.1:8787",
        ],
        [
          "https://hub.example.com/api/v1/nodes/node-2/proxy/3000/?__nous_proxy_ticket=tok",
          "https://hub.example.com",
        ],
        [
          "https://hub.example.com:443/api/v1/nodes/node-2/proxy/3000/app",
          "https://hub.example.com",
        ],
        [
          "HTTP://LOCALHOST:8787/api/v1/nodes/node-1/proxy/8080/",
          "http://localhost:8787",
        ],
        [
          "http://tauri.localhost/api/v1/nodes/node-1/proxy/5173/",
          "http://tauri.localhost",
        ],
      ];

      for (const [src, hostOrigin] of sameOriginCases) {
        const sandbox = resolveWebPreviewIframeSandbox(src, hostOrigin);
        expect(sandbox, `same-origin case: ${src}`).toBe(WEB_PREVIEW_SAME_ORIGIN_IFRAME_SANDBOX);
        expect(sandbox).toBe("allow-scripts allow-forms allow-popups");
        expect(sandbox).not.toContain("allow-same-origin");
        expect(sandbox).not.toContain("allow-top-navigation");
      }
    });

    it("drops allow-same-origin for relative and protocol-relative same-origin URLs", () => {
      const relativeCases = [
        "/api/v1/nodes/node-1/proxy/5173/",
        "/api/v1/nodes/node-1/proxy/5173/assets/app.html?x=1",
        "./preview/index.html",
        "//127.0.0.1:8787/api/v1/nodes/node-1/proxy/5173/",
      ];

      for (const src of relativeCases) {
        const sandbox = resolveWebPreviewIframeSandbox(src, "http://127.0.0.1:8787");
        expect(sandbox, `relative case: ${src}`).toBe("allow-scripts allow-forms allow-popups");
        expect(sandbox).not.toContain("allow-same-origin");
      }
    });

    it("fails closed (drops allow-same-origin) for unparseable, empty, non-http(s), internal pseudo-host, or missing hostOrigin inputs", () => {
      const failClosedCases: Array<[string, string | undefined]> = [
        ["", "http://127.0.0.1:8787"],
        ["   ", "http://127.0.0.1:8787"],
        ["http://[invalid-ipv6", "http://127.0.0.1:8787"],
        ["javascript:alert(1)", "http://127.0.0.1:8787"],
        ["data:text/html,<script>alert(1)</script>", "http://127.0.0.1:8787"],
        ["blob:http://127.0.0.1:8787/1234", "http://127.0.0.1:8787"],
        ["about:blank", "http://127.0.0.1:8787"],
        ["file:///etc/passwd", "http://127.0.0.1:8787"],
        ["http://tauri.localhost/secret", "http://127.0.0.1:8787"],
        ["http://sub.tauri.localhost/secret", "http://127.0.0.1:8787"],
        ["http://nous-app.localhost/secret", "http://127.0.0.1:8787"],
        ["http://nous-visual.localhost/secret", "http://127.0.0.1:8787"],
        ["/api/v1/nodes/n1/proxy/5173/", "tauri://localhost"],
        ["https://example.com", ""],
        ["https://example.com", "null"],
        ["https://example.com", "not-a-valid-origin"],
        ["https://example.com", undefined],
      ];

      for (const [src, hostOrigin] of failClosedCases) {
        const sandbox = resolveWebPreviewIframeSandbox(src, hostOrigin);
        expect(sandbox, `fail-closed case: src=${src} host=${String(hostOrigin)}`).toBe(
          "allow-scripts allow-forms allow-popups",
        );
        expect(sandbox).not.toContain("allow-same-origin");
      }
    });

    it("preserves allow-same-origin for verified cross-origin http(s) URLs", () => {
      const crossOriginCases: Array<[string, string]> = [
        ["https://example.com", "http://127.0.0.1:8787"],
        ["https://docs.example.com/guide?a=1#top", "https://hub.example.com"],
        ["http://localhost:5173/", "http://127.0.0.1:8787"],
        ["http://127.0.0.1:5173/", "http://127.0.0.1:8787"],
        ["https://example.com/app", "tauri://localhost"],
        ["https://example.com/app", "http://tauri.localhost"],
      ];

      for (const [src, hostOrigin] of crossOriginCases) {
        const sandbox = resolveWebPreviewIframeSandbox(src, hostOrigin);
        expect(sandbox, `cross-origin case: ${src}`).toBe(WEB_PREVIEW_IFRAME_SANDBOX);
        expect(sandbox).toBe("allow-same-origin allow-scripts allow-forms allow-popups");
        expect(sandbox).not.toContain("allow-top-navigation");
      }
    });

    it("falls back to window.location.origin when hostOrigin is omitted", () => {
      Object.defineProperty(globalThis, "window", {
        value: { location: { origin: "https://cockpit.example.com" } },
        configurable: true,
        writable: true,
      });

      expect(
        resolveWebPreviewIframeSandbox("/api/v1/nodes/n1/proxy/5173/index.html"),
      ).toBe("allow-scripts allow-forms allow-popups");
      expect(
        resolveWebPreviewIframeSandbox("https://cockpit.example.com/api/v1/nodes/n1/proxy/5173/"),
      ).toBe("allow-scripts allow-forms allow-popups");
      expect(resolveWebPreviewIframeSandbox("https://example.com/")).toBe(
        "allow-same-origin allow-scripts allow-forms allow-popups",
      );
    });

    it("wires resolveWebPreviewIframeSandbox directly on the InspectorWebPreviewPane <iframe>", () => {
      const src = readSrc("components", "inspector", "InspectorWebPreviewPane.tsx");
      expect(src).toContain("sandbox={resolveWebPreviewIframeSandbox(iframeSrc)}");
      expect(src).not.toContain("sandbox={WEB_PREVIEW_IFRAME_SANDBOX}");
    });
  });

  describe("Web Preview allowlist scoping (iframe-fallback only + clear on exit)", () => {
    it("allows allowlisting ONLY in active iframe-fallback mode and clears when exiting via empty URL, tab switch, or native webview switch", () => {
      // Native child webview mode: never allows iframe allowlist
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: true, useNativeWebview: true, activeUrl: null },
          { active: true, useNativeWebview: true, activeUrl: "https://example.com" },
        ),
      ).toEqual({ shouldAllowUrl: false, shouldClearAllowlist: false });

      // Entering active iframe-fallback mode
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: true, useNativeWebview: false, activeUrl: null },
          { active: true, useNativeWebview: false, activeUrl: "https://example.com" },
        ),
      ).toEqual({ shouldAllowUrl: true, shouldClearAllowlist: false });

      // Leaving iframe-fallback mode: activeUrl becomes null
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: true, useNativeWebview: false, activeUrl: "https://example.com" },
          { active: true, useNativeWebview: false, activeUrl: null },
        ),
      ).toEqual({ shouldAllowUrl: false, shouldClearAllowlist: true });

      // Leaving iframe-fallback mode: activeUrl becomes empty string
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: true, useNativeWebview: false, activeUrl: "https://example.com" },
          { active: true, useNativeWebview: false, activeUrl: "   " },
        ),
      ).toEqual({ shouldAllowUrl: false, shouldClearAllowlist: true });

      // Leaving iframe-fallback mode: switching to native child webview mode
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: true, useNativeWebview: false, activeUrl: "https://example.com" },
          { active: true, useNativeWebview: true, activeUrl: "https://example.com" },
        ),
      ).toEqual({ shouldAllowUrl: false, shouldClearAllowlist: true });

      // Leaving iframe-fallback mode: tab switched away (active -> false)
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: true, useNativeWebview: false, activeUrl: "https://example.com" },
          { active: false, useNativeWebview: false, activeUrl: "https://example.com" },
        ),
      ).toEqual({ shouldAllowUrl: false, shouldClearAllowlist: true });

      // Inactive iframe-fallback mode must not allowlist
      expect(
        evaluateWebPreviewAllowlistTransition(
          { active: false, useNativeWebview: false, activeUrl: null },
          { active: false, useNativeWebview: false, activeUrl: "https://example.com" },
        ),
      ).toEqual({ shouldAllowUrl: false, shouldClearAllowlist: false });
    });

    it("guards allowWebPreviewUrl strictly behind !useNativeWebview and clears allowlist on exit/unmount/cancel", () => {
      const src = readSrc("components", "inspector", "InspectorWebPreviewPane.tsx");
      const nativeSectionStart = src.indexOf("// Native Tauri v2 child webview mode");
      const iframeSectionStart = src.indexOf("// Standard Web / iframe-fallback mode");
      expect(nativeSectionStart).toBeGreaterThan(-1);
      expect(iframeSectionStart).toBeGreaterThan(nativeSectionStart);

      const nativeSection = src
        .slice(nativeSectionStart, iframeSectionStart)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      expect(nativeSection).not.toContain("allowWebPreviewUrl");

      const iframeSection = src.slice(iframeSectionStart, iframeSectionStart + 1600);
      expect(iframeSection).toContain("if (useNativeWebview)");
      expect(iframeSection).toContain("await allowWebPreviewUrl(loadUrl);");
      expect(iframeSection).toContain("void clearWebPreviewAllowlist();");

      // Unmount cleanup preserved
      expect(src).toMatch(/return \(\) => \{\s*void clearWebPreviewAllowlist\(\);\s*\};/);
    });
  });

  describe("P1: BrowserTakeoverView strict real-ack null-canvas / null-context guard", () => {
    it("does NOT send ack when canvas is null", () => {
      const send = vi.fn();
      const painted = drawBrowserFrameToCanvas({
        canvas: null,
        img: {} as CanvasImageSource,
        width: 1280,
        height: 720,
        ws: { readyState: 1, send },
        seq: 42,
      });

      expect(painted).toBe(false);
      expect(send).not.toHaveBeenCalled();
    });

    it("does NOT send ack when canvas 2d context is unavailable", () => {
      const { canvas } = makeFakeCanvas({ withContext: false });
      const send = vi.fn();
      const painted = drawBrowserFrameToCanvas({
        canvas,
        img: {} as CanvasImageSource,
        width: 1280,
        height: 720,
        ws: { readyState: 1, send },
        seq: 43,
      });

      expect(painted).toBe(false);
      expect(send).not.toHaveBeenCalled();
    });

    it("draws onto canvas first and sends real ack ONLY after ctx.drawImage completes", () => {
      const { canvas, ctx } = makeFakeCanvas({ withContext: true });
      const events: string[] = [];
      ctx!.drawImage.mockImplementation(() => {
        events.push("drawImage");
      });
      const send = vi.fn((payload: string) => {
        events.push(`send:${payload}`);
      });

      const fakeImg = { id: "frame-1" } as unknown as CanvasImageSource;
      const painted = drawBrowserFrameToCanvas({
        canvas,
        img: fakeImg,
        width: 1440,
        height: 900,
        ws: { readyState: 1, send },
        seq: 99,
      });

      expect(painted).toBe(true);
      expect(canvas.width).toBe(1440);
      expect(canvas.height).toBe(900);
      expect(ctx!.drawImage).toHaveBeenCalledWith(fakeImg, 0, 0, 1440, 900);
      expect(events).toEqual([
        "drawImage",
        `send:${JSON.stringify({ type: "ack", seq: 99 })}`,
      ]);
    });

    it("does NOT send ack when drawImage throws or WebSocket is not OPEN", () => {
      const { canvas: throwingCanvas } = makeFakeCanvas({ drawThrows: true });
      const sendOnThrow = vi.fn();
      expect(() =>
        drawBrowserFrameToCanvas({
          canvas: throwingCanvas,
          img: {} as CanvasImageSource,
          width: 800,
          height: 600,
          ws: { readyState: 1, send: sendOnThrow },
          seq: 5,
        }),
      ).toThrow("canvas draw failed");
      expect(sendOnThrow).not.toHaveBeenCalled();

      const { canvas: closedCanvas, ctx } = makeFakeCanvas({ withContext: true });
      const sendOnClosed = vi.fn();
      const painted = drawBrowserFrameToCanvas({
        canvas: closedCanvas,
        img: {} as CanvasImageSource,
        width: 800,
        height: 600,
        ws: { readyState: 3, send: sendOnClosed },
        seq: 6,
      });
      expect(painted).toBe(true);
      expect(ctx!.drawImage).toHaveBeenCalledTimes(1);
      expect(sendOnClosed).not.toHaveBeenCalled();
    });
  });

  describe("P1: MobileCuaDeck img.onerror cleanup & non-stalling real-ack flow control", () => {
    it("cleans up image handlers and surfaces decode error without fabricating ack or stalling subsequent frames", () => {
      const { canvas, ctx } = makeFakeCanvas({ withContext: true });
      const sentPayloads: string[] = [];
      const ws = {
        readyState: 1,
        send: vi.fn((payload: string) => {
          sentPayloads.push(payload);
        }),
      };
      const rendered: Array<{ width: number; height: number }> = [];
      const errors: string[] = [];

      const createdImages: MobileFrameDecodeImage[] = [];
      const createImage = (): MobileFrameDecodeImage => {
        const img: MobileFrameDecodeImage = {
          onload: null,
          onerror: null,
          src: "",
          naturalWidth: 720,
          naturalHeight: 1280,
        };
        createdImages.push(img);
        return img;
      };

      // Frame 1: corrupt / undecodable frame triggers onerror
      const badImg = decodeMobileStreamFrame({
        msg: { seq: 1, mimeType: "image/jpeg", dataBase64: "!!!corrupt!!!" },
        ws,
        isCurrentSocket: () => true,
        getCanvas: () => canvas,
        onFrameRendered: (dims) => rendered.push(dims),
        onFrameDecodeError: (err) => errors.push(err),
        createImage,
      });

      expect(typeof badImg.onerror).toBe("function");
      expect(typeof badImg.onload).toBe("function");
      (badImg.onerror as (() => void) | null)?.();

      // Handlers detached, error surfaced, ZERO drawImage / ZERO fabricated ack
      expect(badImg.onload).toBeNull();
      expect(badImg.onerror).toBeNull();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("解码异常");
      expect(rendered).toHaveLength(0);
      expect(ctx!.drawImage).not.toHaveBeenCalled();
      expect(sentPayloads).toEqual([]);

      // Frame 2: subsequent valid frame still decodes, paints, and sends real ack (no stall!)
      const goodImg = decodeMobileStreamFrame({
        msg: {
          seq: 2,
          mimeType: "image/jpeg",
          dataBase64: "validBase64",
          width: 720,
          height: 1560,
        },
        ws,
        isCurrentSocket: () => true,
        getCanvas: () => canvas,
        onFrameRendered: (dims) => rendered.push(dims),
        onFrameDecodeError: (err) => errors.push(err),
        createImage,
      });

      (goodImg.onload as (() => void) | null)?.();

      expect(goodImg.onload).toBeNull();
      expect(goodImg.onerror).toBeNull();
      expect(ctx!.drawImage).toHaveBeenCalledTimes(1);
      expect(rendered).toEqual([{ width: 720, height: 1560 }]);
      expect(sentPayloads).toEqual([JSON.stringify({ type: "ack", seq: 2 })]);
    });

    it("ignores stale sockets and missing canvas/2d-context without sending ack", () => {
      const { canvas: nullCtxCanvas } = makeFakeCanvas({ withContext: false });
      const send = vi.fn();
      const rendered = vi.fn();
      const onError = vi.fn();

      // Missing 2d context on onload
      const imgNoCtx = decodeMobileStreamFrame({
        msg: { seq: 10, mimeType: "image/png", dataBase64: "abc" },
        ws: { readyState: 1, send },
        isCurrentSocket: () => true,
        getCanvas: () => nullCtxCanvas,
        onFrameRendered: rendered,
        onFrameDecodeError: onError,
        createImage: () => ({ onload: null, onerror: null, src: "" }),
      });
      (imgNoCtx.onload as (() => void) | null)?.();
      expect(imgNoCtx.onload).toBeNull();
      expect(imgNoCtx.onerror).toBeNull();
      expect(rendered).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      // Stale socket on onerror
      const imgStale = decodeMobileStreamFrame({
        msg: { seq: 11, mimeType: "image/jpeg", dataBase64: "bad" },
        ws: { readyState: 1, send },
        isCurrentSocket: () => false,
        getCanvas: () => nullCtxCanvas,
        onFrameRendered: rendered,
        onFrameDecodeError: onError,
        createImage: () => ({ onload: null, onerror: null, src: "" }),
      });
      (imgStale.onerror as (() => void) | null)?.();
      expect(imgStale.onload).toBeNull();
      expect(imgStale.onerror).toBeNull();
      expect(onError).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("preserves MobileCuaDeck single real-ack site and cleans up activeFrameImgRef on stop", () => {
      const src = readSrc("views", "cua", "MobileCuaDeck.tsx");
      expect(src).toContain("img.onerror = () =>");
      expect(src).toContain("activeFrameImgRef");
      expect(src.match(/type:\s*["']ack["']/g)).toHaveLength(1);
    });
  });
});
