import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeToastTopOffset,
  CUSTOM_TITLEBAR_HEIGHT_PX,
  WindowControls,
} from "./components/layout/WindowControls.js";
import {
  isInteractiveTitlebarTarget,
  syncDesktopChromeAttributes,
} from "./lib/platform.js";
import {
  closeDesktopWindow,
  isDesktopWindowMaximized,
  isValidPopoutHashRoute,
  minimizeDesktopWindow,
  openRouteWindow,
  startDesktopWindowDragging,
  toggleMaximizeDesktopWindow,
} from "./lib/tauri-bridge.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function mockTauriWindow(
  invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: invokeImpl,
    },
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  };
}

describe("UI v2 Desktop Native Chrome (Windows Custom Titlebar, macOS Vibrancy, Multi-Window)", () => {
  let restoreWindow: (() => void) | null = null;

  afterEach(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  it("renders WindowControls with drag region and Fluent Minimize/Maximize/Restore/Close buttons", () => {
    const htmlNormal = renderToStaticMarkup(createElement(WindowControls, { title: "Nous" }));
    expect(htmlNormal).toContain('data-testid="desktop-window-controls"');
    expect(htmlNormal).toContain('data-testid="desktop-titlebar-drag"');
    expect(htmlNormal).toContain("data-tauri-drag-region");
    expect(htmlNormal).toContain('data-testid="win-btn-minimize"');
    expect(htmlNormal).toContain('data-testid="win-btn-maximize"');
    expect(htmlNormal).toContain('data-testid="win-btn-close"');
    expect(htmlNormal).toContain('aria-label="最小化窗口"');
    expect(htmlNormal).toContain('aria-label="最大化窗口"');
    expect(htmlNormal).toContain('aria-label="关闭窗口"');
    expect(htmlNormal).toContain('aria-pressed="false"');
    expect(htmlNormal).toContain("nous-win-ctrl-close");

    const htmlMaximized = renderToStaticMarkup(
      createElement(WindowControls, { title: "Nous", initialMaximized: true }),
    );
    expect(htmlMaximized).toContain('aria-label="还原窗口"');
    expect(htmlMaximized).toContain('aria-pressed="true"');
  });

  it("blocks window drag on interactive titlebar targets (buttons, inputs, headings, data-no-drag)", () => {
    expect(isInteractiveTitlebarTarget(null)).toBe(false);
    expect(
      isInteractiveTitlebarTarget({ tagName: "DIV", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(false);
    expect(
      isInteractiveTitlebarTarget({ tagName: "BUTTON", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({ tagName: "INPUT", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({ tagName: "H1", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({
        tagName: "SPAN",
        getAttribute: (name: string) => (name === "data-no-drag" ? "true" : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({
        tagName: "SVG",
        closest: (selector: string) => (selector.includes("button") ? {} : null),
      } as unknown as EventTarget),
    ).toBe(true);
  });

  it("invokes all desktop window control IPC commands and degrades cleanly outside Tauri", async () => {
    // Graceful no-ops outside Tauri desktop
    expect(await minimizeDesktopWindow()).toBe(false);
    expect(await toggleMaximizeDesktopWindow()).toBeNull();
    expect(await closeDesktopWindow()).toBe(false);
    expect(await isDesktopWindowMaximized()).toBe(false);
    expect(await startDesktopWindowDragging()).toBe(false);
    expect(await openRouteWindow("#/session/sess_1")).toBeNull();

    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "window_minimize":
        case "window_close":
        case "window_start_dragging":
          return undefined;
        case "window_toggle_maximize":
          return true;
        case "window_is_maximized":
          return true;
        case "open_route_window":
          return `nous-popout-${String(args?.hashRoute ?? "").length}abcdef`.slice(0, 20);
        default:
          throw new Error(`unexpected cmd: ${cmd}`);
      }
    });
    restoreWindow = mockTauriWindow(invoke);

    expect(await minimizeDesktopWindow()).toBe(true);
    expect(await toggleMaximizeDesktopWindow()).toBe(true);
    expect(await closeDesktopWindow()).toBe(true);
    expect(await isDesktopWindowMaximized()).toBe(true);
    expect(await startDesktopWindowDragging()).toBe(true);

    const label = await openRouteWindow("#/session/sess_123", "Session Pop-out");
    expect(label).toMatch(/^nous-popout-/);
    expect(invoke).toHaveBeenCalledWith("window_minimize");
    expect(invoke).toHaveBeenCalledWith("window_toggle_maximize");
    expect(invoke).toHaveBeenCalledWith("window_close");
    expect(invoke).toHaveBeenCalledWith("window_is_maximized");
    expect(invoke).toHaveBeenCalledWith("window_start_dragging");
    expect(invoke).toHaveBeenCalledWith("open_route_window", {
      hashRoute: "#/session/sess_123",
      title: "Session Pop-out",
    });

    // Rejects dangerous or non-hash routes before invoking Rust IPC
    const callsBefore = invoke.mock.calls.length;
    for (const badRoute of [
      "",
      "https://evil.com",
      "javascript:alert(1)",
      "#/javascript:alert(1)",
      "#//evil.com",
      "#/session/bad\nroute",
      "#/session/bad route",
    ]) {
      expect(isValidPopoutHashRoute(badRoute)).toBe(false);
      expect(await openRouteWindow(badRoute)).toBeNull();
    }
    expect(invoke.mock.calls.length).toBe(callsBefore);
  });

  it("toggles data-mac-vibrancy and data-custom-titlebar attributes cleanly on document root", () => {
    const attrs = new Map<string, string>();
    const fakeRoot = {
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      removeAttribute: (k: string) => {
        attrs.delete(k);
      },
    };

    // macOS vibrancy active, no custom Windows titlebar
    syncDesktopChromeAttributes({ customTitlebar: false, macVibrancy: true }, fakeRoot);
    expect(attrs.get("data-mac-vibrancy")).toBe("true");
    expect(attrs.has("data-custom-titlebar")).toBe(false);

    // Windows custom titlebar active, no macOS vibrancy
    syncDesktopChromeAttributes({ customTitlebar: true, macVibrancy: false }, fakeRoot);
    expect(attrs.get("data-custom-titlebar")).toBe("true");
    expect(attrs.has("data-mac-vibrancy")).toBe(false);

    // Web / Linux: both cleared
    syncDesktopChromeAttributes({ customTitlebar: false, macVibrancy: false }, fakeRoot);
    expect(attrs.has("data-custom-titlebar")).toBe(false);
    expect(attrs.has("data-mac-vibrancy")).toBe(false);
  });

  it("defines 34px Windows titlebar Fluent styling and translucent macOS sidebar vibrancy CSS", () => {
    const css = readFileSync(join(__dirname, "styles", "desktop-chrome-v2.css"), "utf-8");
    expect(css).toContain("--custom-titlebar-height: 34px;");
    expect(css).toContain(".nous-win-ctrl-close:hover");
    expect(css).toContain("#e81123");
    expect(css).toContain('html[data-mac-vibrancy="true"]');
    expect(css).toContain("color-mix(in srgb, var(--bg-sidebar) 78%, transparent)");
    expect(css).toContain(".nous-vibrancy-canvas-host");
    expect(css).toContain("background: var(--bg-canvas);");
  });

  it("offsets Toaster below both the 34px Windows custom titlebar and 48px workbench topbar", () => {
    expect(CUSTOM_TITLEBAR_HEIGHT_PX).toBe(34);
    expect(computeToastTopOffset(false)).toBe(56);
    expect(computeToastTopOffset(true)).toBe(90);
    // 34px titlebar + 48px ConversationHeader = 82px; toast offset must clear both with breathing room
    expect(computeToastTopOffset(true)).toBeGreaterThanOrEqual(CUSTOM_TITLEBAR_HEIGHT_PX + 48 + 8);
  });
});
