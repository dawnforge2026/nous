import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import {
  customTitlebarDragProps,
  isInteractiveTitlebarTarget,
  syncDesktopChromeAttributes,
} from "../../lib/platform.js";
import {
  closeDesktopWindow,
  isDesktopWindowMaximized,
  minimizeDesktopWindow,
  startDesktopWindowDragging,
  toggleMaximizeDesktopWindow,
} from "../../lib/tauri-bridge.js";
import "../../styles/desktop-chrome-v2.css";

export const CUSTOM_TITLEBAR_HEIGHT_PX = 34;
export const DEFAULT_TOAST_TOP_OFFSET_PX = 56;

/**
 * Computes the vertical `Toaster` top offset so notifications sit cleanly below both the
 * 48px workbench topbar and (when active on Windows) the 34px custom titlebar strip (`90px`).
 */
export function computeToastTopOffset(customTitlebar: boolean): number {
  return customTitlebar
    ? DEFAULT_TOAST_TOP_OFFSET_PX + CUSTOM_TITLEBAR_HEIGHT_PX
    : DEFAULT_TOAST_TOP_OFFSET_PX;
}

export interface WindowControlsProps {
  /** Optional subtle title shown on the left edge of the custom titlebar strip. */
  title?: string;
  /** Optional initial maximized state (useful for deterministic SSR / unit tests). */
  initialMaximized?: boolean;
}

/**
 * Windows integrated frameless custom titlebar (`34px` slim strip) with Fluent-style
 * Minimize / Maximize-or-Restore / Close controls and native OS window dragging.
 * Mounted ONLY when `desktopInfo?.customTitlebar` is true (Windows Desktop).
 */
export function WindowControls({
  title = "Nous",
  initialMaximized = false,
}: WindowControlsProps) {
  const [maximized, setMaximized] = useState<boolean>(initialMaximized);

  useEffect(() => {
    let active = true;
    const syncMaximized = () => {
      void isDesktopWindowMaximized().then((next) => {
        if (active) setMaximized(next);
      });
    };

    syncMaximized();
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
    window.addEventListener("resize", onResize);
    return () => {
      active = false;
      window.removeEventListener("resize", onResize);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  const handleToggleMaximize = useCallback(() => {
    void toggleMaximizeDesktopWindow().then((next) => {
      if (typeof next === "boolean") {
        setMaximized(next);
      }
    });
  }, []);

  const handleDragMouseDown = useCallback((e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.detail !== 1) return;
    if (isInteractiveTitlebarTarget(e.target)) return;
    void startDesktopWindowDragging();
  }, []);

  const handleDragDoubleClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (isInteractiveTitlebarTarget(e.target)) return;
      handleToggleMaximize();
    },
    [handleToggleMaximize],
  );

  const stopDragPropagation = useCallback((e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
  }, []);

  return (
    <header
      className="nous-win-titlebar"
      data-testid="desktop-window-controls"
      aria-label="窗口标题栏"
    >
      <div
        className="nous-win-titlebar-drag"
        {...customTitlebarDragProps(true)}
        data-testid="desktop-titlebar-drag"
        onMouseDown={handleDragMouseDown}
        onDoubleClick={handleDragDoubleClick}
      >
        <span className="nous-win-titlebar-brand" aria-hidden="true">
          <span className="nous-win-titlebar-dot" />
          <span className="nous-win-titlebar-label">{title}</span>
        </span>
      </div>

      <div className="nous-win-controls" data-no-drag="true">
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
    </header>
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
 * synced and mounts the 34px Windows custom titlebar strip when `customTitlebar` is active.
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
