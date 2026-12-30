import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Check, Pin } from "lucide-react";
import {
  customTitlebarDragProps,
  isInteractiveTitlebarTarget,
  syncDesktopChromeAttributes,
} from "../../lib/platform.js";
import {
  closeDesktopWindow,
  getWindowAlwaysOnTop,
  isDesktopWindowMaximized,
  minimizeDesktopWindow,
  setWindowAlwaysOnTop,
  startDesktopWindowDragging,
  toggleMaximizeDesktopWindow,
  WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT,
} from "../../lib/tauri-bridge.js";
import "../../styles/desktop-chrome-v2.css";

/**
 * Windows Topbar Fusion: Fluent window controls live flush inside the right edge of the
 * 48px `.nous-topbar`, recovering 34px of vertical viewport height (`0px` extra titlebar bar).
 */
export const CUSTOM_TITLEBAR_HEIGHT_PX = 0;
export const DEFAULT_TOAST_TOP_OFFSET_PX = 56;
const TITLEBAR_CONTEXT_MENU_WIDTH_PX = 204;
const TITLEBAR_CONTEXT_MENU_HEIGHT_PX = 168;

/**
 * Clamps a Windows frameless titlebar context menu coordinate pair inside the visible viewport.
 */
export function clampTitlebarContextMenuPosition(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const maxX = Math.max(8, viewportWidth - TITLEBAR_CONTEXT_MENU_WIDTH_PX - 8);
  const maxY = Math.max(8, viewportHeight - TITLEBAR_CONTEXT_MENU_HEIGHT_PX - 8);
  return {
    x: Math.min(Math.max(8, Math.round(clientX)), maxX),
    y: Math.min(Math.max(8, Math.round(clientY)), maxY),
  };
}

export type TitlebarContextMenuAction =
  | "toggle-always-on-top"
  | "toggle-maximize"
  | "minimize"
  | "close";

/**
 * Executes a Windows frameless titlebar system menu action via Tauri desktop IPC wrappers.
 */
export async function runTitlebarContextMenuAction(
  action: TitlebarContextMenuAction,
  currentAlwaysOnTop: boolean,
): Promise<{ maximized?: boolean; alwaysOnTop?: boolean } | null> {
  switch (action) {
    case "toggle-always-on-top": {
      const next = await setWindowAlwaysOnTop(!currentAlwaysOnTop);
      return typeof next === "boolean" ? { alwaysOnTop: next } : null;
    }
    case "toggle-maximize": {
      const next = await toggleMaximizeDesktopWindow();
      return typeof next === "boolean" ? { maximized: next } : null;
    }
    case "minimize": {
      await minimizeDesktopWindow();
      return {};
    }
    case "close": {
      await closeDesktopWindow();
      return {};
    }
  }
}

/**
 * Computes the vertical `Toaster` top offset so notifications sit cleanly below the
 * unified 48px workbench topbar (Windows Topbar Fusion adds 0px extra top bar height).
 */
export function computeToastTopOffset(_customTitlebar: boolean): number {
  return DEFAULT_TOAST_TOP_OFFSET_PX;
}

export interface WindowControlsProps {
  /** Optional subtle title shown on the left edge of the custom titlebar strip. */
  title?: string;
  /** Optional initial maximized state (useful for deterministic SSR / unit tests). */
  initialMaximized?: boolean;
  /** Optional initial Always-on-Top state (useful for deterministic SSR / unit tests). */
  initialAlwaysOnTop?: boolean;
  /** Optional initial context menu coordinates (useful for deterministic SSR / unit tests). */
  initialContextMenuPosition?: { x: number; y: number } | null;
}

/**
 * Windows Topbar Fusion: Fluent Pin (Always-on-Top) / Minimize / Maximize-or-Restore / Close
 * controls integrated directly into the right edge of the 48px `.nous-topbar` (recovering 34px
 * of vertical height and eliminating `top: 34px !important` offset hacks), with a subtle
 * top-edge `data-tauri-drag-region` handle and Calm Precision right-click system menu.
 * Mounted ONLY when `desktopInfo?.customTitlebar` is true (Windows Desktop).
 */
export function WindowControls({
  title = "Nous",
  initialMaximized = false,
  initialAlwaysOnTop = false,
  initialContextMenuPosition = null,
}: WindowControlsProps) {
  const [maximized, setMaximized] = useState<boolean>(initialMaximized);
  const [alwaysOnTop, setAlwaysOnTop] = useState<boolean>(initialAlwaysOnTop);
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(
    initialContextMenuPosition,
  );
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    const syncMaximized = () => {
      void isDesktopWindowMaximized().then((next) => {
        if (active) setMaximized(next);
      });
    };

    syncMaximized();
    void getWindowAlwaysOnTop().then((pinned) => {
      if (active) setAlwaysOnTop(pinned);
    });

    if (typeof window === "undefined") {
      return () => {
        active = false;
      };
    }

    let rafId: number | null = null;
    const onResize = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncMaximized();
      });
    };
    const onAlwaysOnTopChanged = (evt: Event) => {
      const detail = (evt as CustomEvent<{ alwaysOnTop?: boolean } | undefined>).detail;
      if (active && typeof detail?.alwaysOnTop === "boolean") {
        setAlwaysOnTop(detail.alwaysOnTop);
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener(WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT, onAlwaysOnTopChanged);
    return () => {
      active = false;
      window.removeEventListener("resize", onResize);
      window.removeEventListener(WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT, onAlwaysOnTopChanged);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  useEffect(() => {
    if (!contextMenuPos || typeof window === "undefined") return undefined;

    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target as Node | null;
      if (contextMenuRef.current && target && contextMenuRef.current.contains(target)) {
        return;
      }
      setContextMenuPos(null);
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === "Escape") {
        evt.preventDefault();
        setContextMenuPos(null);
      }
    };
    const onBlur = () => setContextMenuPos(null);

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [contextMenuPos]);

  const handleToggleMaximize = useCallback(() => {
    void toggleMaximizeDesktopWindow().then((next) => {
      if (typeof next === "boolean") {
        setMaximized(next);
      }
    });
  }, []);

  const handleToggleAlwaysOnTop = useCallback(() => {
    const desired = !alwaysOnTop;
    void setWindowAlwaysOnTop(desired).then((next) => {
      if (typeof next === "boolean") {
        setAlwaysOnTop(next);
      }
    });
  }, [alwaysOnTop]);

  const handleDragMouseDown = useCallback((e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.detail !== 1) return;
    if (isInteractiveTitlebarTarget(e.target)) return;
    setContextMenuPos(null);
    void startDesktopWindowDragging();
  }, []);

  const handleDragDoubleClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (isInteractiveTitlebarTarget(e.target)) return;
      setContextMenuPos(null);
      handleToggleMaximize();
    },
    [handleToggleMaximize],
  );

  const handleDragContextMenu = useCallback((e: MouseEvent<HTMLDivElement>) => {
    if (isInteractiveTitlebarTarget(e.target)) return;
    e.preventDefault();
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    setContextMenuPos(clampTitlebarContextMenuPosition(e.clientX, e.clientY, vw, vh));
  }, []);

  const handleContextMenuAction = useCallback(
    (action: TitlebarContextMenuAction) => {
      setContextMenuPos(null);
      void runTitlebarContextMenuAction(action, alwaysOnTop).then((res) => {
        if (!res) return;
        if (typeof res.alwaysOnTop === "boolean") setAlwaysOnTop(res.alwaysOnTop);
        if (typeof res.maximized === "boolean") setMaximized(res.maximized);
      });
    },
    [alwaysOnTop],
  );

  const stopDragPropagation = useCallback((e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
  }, []);

  return (
    <div
      className="nous-win-titlebar nous-win-topbar-fused"
      data-testid="desktop-window-controls"
      data-titlebar-mode="fused"
      role="region"
      aria-label={`${title} 窗口控制`}
    >
      {/* Fused top-edge drag handle inside the 48px topbar zone — zero extra vertical bar height */}
      <div
        className="nous-win-titlebar-drag nous-win-fused-drag-strip"
        {...customTitlebarDragProps(true)}
        data-testid="desktop-titlebar-drag"
        onMouseDown={handleDragMouseDown}
        onDoubleClick={handleDragDoubleClick}
        onContextMenu={handleDragContextMenu}
      />

      <div className="nous-win-controls" data-no-drag="true">
        <button
          type="button"
          className="nous-win-ctrl-btn nous-win-ctrl-pin"
          data-testid="win-btn-always-on-top"
          data-pinned={alwaysOnTop ? "true" : "false"}
          data-no-drag="true"
          title={alwaysOnTop ? "取消置顶窗口" : "置顶窗口"}
          aria-label={alwaysOnTop ? "取消置顶窗口" : "置顶窗口"}
          aria-pressed={alwaysOnTop}
          onMouseDown={stopDragPropagation}
          onClick={handleToggleAlwaysOnTop}
        >
          <Pin size={12} strokeWidth={1.75} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="nous-win-ctrl-btn"
          data-testid="win-btn-minimize"
          data-no-drag="true"
          title="最小化"
          aria-label="最小化窗口"
          onMouseDown={stopDragPropagation}
          onClick={() => void minimizeDesktopWindow()}
        >
          <svg
            className="nous-win-ctrl-icon"
            viewBox="0 0 10 10"
            fill="none"
            aria-hidden="true"
          >
            <path d="M0.5 5H9.5" stroke="currentColor" strokeWidth="1" />
          </svg>
        </button>

        <button
          type="button"
          className="nous-win-ctrl-btn"
          data-testid="win-btn-maximize"
          data-no-drag="true"
          title={maximized ? "还原" : "最大化"}
          aria-label={maximized ? "还原窗口" : "最大化窗口"}
          aria-pressed={maximized}
          onMouseDown={stopDragPropagation}
          onClick={handleToggleMaximize}
        >
          {maximized ? (
            <svg
              className="nous-win-ctrl-icon"
              viewBox="0 0 10 10"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M2.5 2.5V0.75H9.25V7.5H7.5"
                stroke="currentColor"
                strokeWidth="1"
              />
              <rect
                x="0.75"
                y="2.5"
                width="6.75"
                height="6.75"
                stroke="currentColor"
                strokeWidth="1"
              />
            </svg>
          ) : (
            <svg
              className="nous-win-ctrl-icon"
              viewBox="0 0 10 10"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="0.75"
                y="0.75"
                width="8.5"
                height="8.5"
                stroke="currentColor"
                strokeWidth="1"
              />
            </svg>
          )}
        </button>

        <button
          type="button"
          className="nous-win-ctrl-btn nous-win-ctrl-close"
          data-testid="win-btn-close"
          data-no-drag="true"
          title="关闭"
          aria-label="关闭窗口"
          onMouseDown={stopDragPropagation}
          onClick={() => void closeDesktopWindow()}
        >
          <svg
            className="nous-win-ctrl-icon"
            viewBox="0 0 10 10"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M1 1L9 9M9 1L1 9"
              stroke="currentColor"
              strokeWidth="1.05"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>

      {contextMenuPos && (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="窗口系统菜单"
          className="nous-win-ctx-menu"
          data-testid="win-titlebar-context-menu"
          data-no-drag="true"
          style={{ left: contextMenuPos.x, top: contextMenuPos.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={alwaysOnTop}
            className="nous-win-ctx-item"
            data-testid="win-ctx-always-on-top"
            onClick={() => handleContextMenuAction("toggle-always-on-top")}
          >
            <span className="nous-win-ctx-item-label">
              <Pin size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{alwaysOnTop ? "取消置顶窗口" : "置顶窗口"}</span>
            </span>
            {alwaysOnTop && <Check size={13} strokeWidth={2} aria-hidden="true" />}
          </button>

          <div className="nous-win-ctx-sep" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="nous-win-ctx-item"
            data-testid="win-ctx-maximize"
            onClick={() => handleContextMenuAction("toggle-maximize")}
          >
            <span>{maximized ? "还原" : "最大化"}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="nous-win-ctx-item"
            data-testid="win-ctx-minimize"
            onClick={() => handleContextMenuAction("minimize")}
          >
            <span>最小化</span>
          </button>

          <div className="nous-win-ctx-sep" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="nous-win-ctx-item nous-win-ctx-item-danger"
            data-testid="win-ctx-close"
            onClick={() => handleContextMenuAction("close")}
          >
            <span>关闭</span>
          </button>
        </div>
      )}
    </div>
  );
}

export interface DesktopChromeFrameProps {
  customTitlebar: boolean;
  macVibrancy: boolean;
  opaqueBackground?: boolean;
  children: ReactNode;
}

/**
 * Keeps document-root desktop chrome attributes (`data-custom-titlebar`, `data-mac-vibrancy`)
 * synced and mounts the Windows Topbar Fusion Fluent controls flush in the 48px topbar edge
 * when `customTitlebar` is active (recovering 34px of vertical viewport height).
 */
export function DesktopChromeFrame({
  customTitlebar,
  macVibrancy,
  opaqueBackground = false,
  children,
}: DesktopChromeFrameProps) {
  useEffect(() => {
    syncDesktopChromeAttributes({ customTitlebar, macVibrancy });
  }, [customTitlebar, macVibrancy]);

  return (
    <div
      style={{
        height: "100%",
        width: "100%",
        overflow: "hidden",
        position: "relative",
        display: "flex",
        flexDirection: "column",
        ...(opaqueBackground ? { background: "var(--bg-canvas)" } : {}),
      }}
    >
      {customTitlebar && <WindowControls />}
      {children}
    </div>
  );
}
