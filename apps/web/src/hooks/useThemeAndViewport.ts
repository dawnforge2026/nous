import { useCallback, useEffect, useState } from "react";
import {
  loadPersistedThemePreference,
  resolveEffectiveTheme,
  savePersistedThemePreference,
  type ResolvedTheme,
  type ThemePreference,
} from "../lib/api.js";
import {
  getWindowFullscreenState,
  isTauriDesktop,
  loadUiZoomFactor,
  setDesktopWebviewZoom,
  setWindowTheme,
  setWindowThemeChrome,
  subscribeDesktopZoomChanged,
  subscribeWindowFullscreenChanged,
  syncMacFullscreenAttribute,
  UI_ZOOM_DEFAULT,
} from "../lib/tauri-bridge.js";

export type UiDensityPreference = "comfortable" | "compact";

export const UI_DENSITY_STORAGE_KEY = "nous.ui.density";
export const UI_DENSITY_CHANGED_EVENT = "nous:ui-density-changed";
export const ALLOW_PINCH_ZOOM_SELECTOR = '[data-allow-pinch-zoom="true"]';
export const PHONE_VIEWPORT_MAX_WIDTH_PX = 768;

/** Canonical `<meta name="theme-color">` values aligned with Craft 3.0 Obsidian Dark & Alabaster Light surfaces. */
export function resolveThemeMetaColor(theme: ResolvedTheme): "#090a0d" | "#f8f8fa" {
  return theme === "dark" ? "#090a0d" : "#f8f8fa";
}

interface TouchPinchCapableWindow {
  matchMedia?: (query: string) => { matches: boolean };
  innerWidth?: number;
  ontouchstart?: unknown;
}

/**
 * Returns `true` for touch mobile web browsers (`pointer: coarse` or non-Tauri touch mobile viewport)
 * where native pinch-to-zoom accessibility MUST NOT be blocked.
 * Always returns `false` on Tauri desktop shells and fine-pointer desktop browsers so trackpad
 * pinch-zoom stability stays strictly guarded.
 */
export function shouldAllowNativeTouchPinchZoom(
  targetWindow?: TouchPinchCapableWindow | null,
  opts?: { isTauri?: boolean },
): boolean {
  const isTauri = opts?.isTauri ?? isTauriDesktop();
  if (isTauri) return false;
  const win = targetWindow ?? (typeof window !== "undefined" ? window : null);
  if (!win) return false;
  const isCoarsePointer =
    typeof win.matchMedia === "function" && Boolean(win.matchMedia("(pointer: coarse)")?.matches);
  if (isCoarsePointer) return true;
  const isHoverNone =
    typeof win.matchMedia === "function" && Boolean(win.matchMedia("(hover: none)")?.matches);
  const isNarrowMobile =
    typeof win.innerWidth === "number" && win.innerWidth <= PHONE_VIEWPORT_MAX_WIDTH_PX;
  return Boolean(isNarrowMobile && (isHoverNone || "ontouchstart" in win));
}

/**
 * Returns `true` when running on a coarse-pointer touch layout without a desktop hover cursor
 * (used to suppress desktop-only keyboard shortcut hints like Ctrl+V / ⌘K / Alt+Enter).
 */
export function isTouchOnlyViewport(targetWindow?: TouchPinchCapableWindow | null): boolean {
  const win = targetWindow ?? (typeof window !== "undefined" ? window : null);
  if (!win) return false;
  if (typeof win.matchMedia === "function") {
    if (win.matchMedia("(pointer: coarse)").matches && win.matchMedia("(hover: none)").matches) {
      return true;
    }
    if (
      win.matchMedia("(pointer: coarse)").matches &&
      typeof win.innerWidth === "number" &&
      win.innerWidth <= PHONE_VIEWPORT_MAX_WIDTH_PX
    ) {
      return true;
    }
  }
  return false;
}

interface ClosestCapableNode {
  closest?: (selector: string) => unknown;
  parentElement?: ClosestCapableNode | null;
}

/**
 * Returns `true` when `target` is inside an opt-in zoomable viewer container
 * marked with `data-allow-pinch-zoom="true"` (e.g. image Lightbox).
 */
export function isTargetInsidePinchZoomAllowed(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  let node: ClosestCapableNode | null = target as ClosestCapableNode;
  if (typeof node.closest === "function") {
    return Boolean(node.closest(ALLOW_PINCH_ZOOM_SELECTOR));
  }
  while (node) {
    if (typeof node.closest === "function") {
      return Boolean(node.closest(ALLOW_PINCH_ZOOM_SELECTOR));
    }
    node = node.parentElement ?? null;
  }
  return false;
}

export function shouldPreventPinchZoomWheelEvent(event: {
  ctrlKey: boolean;
  target: EventTarget | null;
}): boolean {
  return Boolean(event.ctrlKey) && !isTargetInsidePinchZoomAllowed(event.target);
}

export function shouldPreventPinchGestureEvent(event: {
  target: EventTarget | null;
}): boolean {
  return !isTargetInsidePinchZoomAllowed(event.target);
}

/**
 * Installs non-passive global listeners blocking accidental two-finger trackpad pinch-to-zoom
 * (`wheel` with `ctrlKey: true` and WebKit `gesturestart`/`gesturechange`/`gestureend`)
 * everywhere in the cockpit UI except inside `[data-allow-pinch-zoom="true"]` containers.
 */
export function installGlobalPinchZoomGuard(
  targetWindow?: Pick<Window, "addEventListener" | "removeEventListener"> | null,
): () => void {
  const win = targetWindow ?? (typeof window !== "undefined" ? window : null);
  if (!win) return () => undefined;

  // Preserve native pinch-to-zoom accessibility on touch mobile browsers (non-Tauri coarse pointer)
  if (shouldAllowNativeTouchPinchZoom(win as TouchPinchCapableWindow)) {
    return () => undefined;
  }

  const onWheel = (event: Event) => {
    if (shouldAllowNativeTouchPinchZoom(win as TouchPinchCapableWindow)) return;
    const wheelEvt = event as WheelEvent;
    if (shouldPreventPinchZoomWheelEvent({ ctrlKey: Boolean(wheelEvt.ctrlKey), target: wheelEvt.target })) {
      wheelEvt.preventDefault();
    }
  };

  const onGesture = (event: Event) => {
    if (shouldAllowNativeTouchPinchZoom(win as TouchPinchCapableWindow)) return;
    if (shouldPreventPinchGestureEvent({ target: event.target })) {
      event.preventDefault();
    }
  };

  win.addEventListener("wheel", onWheel, { passive: false });
  win.addEventListener("gesturestart", onGesture, { passive: false });
  win.addEventListener("gesturechange", onGesture, { passive: false });
  win.addEventListener("gestureend", onGesture, { passive: false });

  return () => {
    win.removeEventListener("wheel", onWheel);
    win.removeEventListener("gesturestart", onGesture);
    win.removeEventListener("gesturechange", onGesture);
    win.removeEventListener("gestureend", onGesture);
  };
}

export function loadUiDensity(
  storage?: Pick<Storage, "getItem"> | null,
): UiDensityPreference {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!store) return "comfortable";
    return store.getItem(UI_DENSITY_STORAGE_KEY) === "compact" ? "compact" : "comfortable";
  } catch {
    return "comfortable";
  }
}

export function applyUiDensityToDocument(
  density: UiDensityPreference,
  root?: HTMLElement | null,
): UiDensityPreference {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (target) {
    target.dataset.density = density;
  }
  return density;
}

export function hydrateUiDensityPreference(opts?: {
  storage?: Pick<Storage, "getItem"> | null;
  root?: HTMLElement | null;
}): UiDensityPreference {
  const density = loadUiDensity(opts?.storage);
  return applyUiDensityToDocument(density, opts?.root);
}

export function saveUiDensity(
  density: UiDensityPreference,
  opts?: {
    storage?: Pick<Storage, "setItem"> | null;
    root?: HTMLElement | null;
    dispatch?: boolean;
  },
): void {
  try {
    const store = opts?.storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (store) {
      store.setItem(UI_DENSITY_STORAGE_KEY, density);
    }
    applyUiDensityToDocument(density, opts?.root);
    if (opts?.dispatch !== false && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(UI_DENSITY_CHANGED_EVENT, { detail: density }));
    }
  } catch {
    // Ignore restricted storage errors
  }
}

export function useThemeAndViewport() {
  const [themePref, setThemePref] = useState<ThemePreference>(loadPersistedThemePreference);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveEffectiveTheme(loadPersistedThemePreference()),
  );
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );

  // Hydrate persisted UI density & UI zoom preference immediately on app boot & keep synced across tabs
  useEffect(() => {
    hydrateUiDensityPreference();
    const savedZoom = loadUiZoomFactor();
    if (Math.abs(savedZoom - UI_ZOOM_DEFAULT) > 0.001) {
      void setDesktopWebviewZoom(savedZoom, { dispatch: false });
    }
    if (typeof window === "undefined") return undefined;
    const unsubZoom = subscribeDesktopZoomChanged(() => undefined);
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === UI_DENSITY_STORAGE_KEY) {
        hydrateUiDensityPreference();
      }
    };
    const onDensityChanged = (evt: Event) => {
      const detail = (evt as CustomEvent<unknown>).detail;
      const next: UiDensityPreference =
        detail === "compact" || detail === "comfortable" ? detail : loadUiDensity();
      applyUiDensityToDocument(next);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(UI_DENSITY_CHANGED_EVENT, onDensityChanged);
    return () => {
      unsubZoom();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(UI_DENSITY_CHANGED_EVENT, onDensityChanged);
    };
  }, []);

  // Resolve & apply light/dark/system theme + sync OS window titlebar theme (P1-01, P1-05)
  useEffect(() => {
    if (typeof document !== "undefined" && isTauriDesktop()) {
      document.documentElement.dataset.desktopTauri = "true";
    }
    const sync = () => {
      const next = resolveEffectiveTheme(themePref);
      setResolvedTheme(next);
      document.documentElement.setAttribute("data-theme", next);
      const metas = document.querySelectorAll('meta[name="theme-color"]');
      if (metas.length > 0) {
        const activeColor = resolveThemeMetaColor(next);
        metas.forEach((meta) => {
          const media = meta.getAttribute("media") ?? "";
          if (themePref === "system" && media.includes("prefers-color-scheme: light")) {
            meta.setAttribute("content", resolveThemeMetaColor("light"));
          } else if (themePref === "system" && media.includes("prefers-color-scheme: dark")) {
            meta.setAttribute("content", resolveThemeMetaColor("dark"));
          } else {
            meta.setAttribute("content", activeColor);
          }
        });
      }
    };
    sync();
    savePersistedThemePreference(themePref);
    void setWindowTheme(themePref);

    if (themePref !== "system" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => sync();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [themePref]);

  // Sync Windows 11 DWM caption chrome whenever resolved theme changes (PR-C-7)
  useEffect(() => {
    void setWindowThemeChrome(resolvedTheme === "dark");
  }, [resolvedTheme]);

  const toggleLightDarkTheme = useCallback(() => {
    setThemePref((prev) => {
      const effective = resolveEffectiveTheme(prev);
      return effective === "light" ? "dark" : "light";
    });
  }, []);

  // Responsive viewport listener
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Block accidental two-finger trackpad pinch-to-zoom across the cockpit shell
  useEffect(() => installGlobalPinchZoomGuard(), []);

  const isMobileViewport = viewportWidth < 900;
  const isPhoneViewport = viewportWidth <= PHONE_VIEWPORT_MAX_WIDTH_PX;
  const isNarrowDesktop = !isMobileViewport && viewportWidth < 1160;

  return {
    themePref,
    setThemePref,
    resolvedTheme,
    toggleLightDarkTheme,
    viewportWidth,
    isMobileViewport,
    isPhoneViewport,
    isNarrowDesktop,
  };
}

/**
 * Root-level macOS Overlay fullscreen hydration hook.
 * Keeps `html[data-mac-fullscreen="true"]` and reactive `isMacFullscreen` synchronized across
 * ALL views (expanded sidebar, collapsed rail, maximized Inspector, mobile viewport, and ConnectHubScreen).
 */
export function useMacFullscreen(
  isMacOverlay: boolean,
  initialIsFullscreen?: boolean,
): boolean {
  const [isMacFullscreen, setIsMacFullscreen] = useState<boolean>(() =>
    Boolean(isMacOverlay && initialIsFullscreen),
  );

  useEffect(() => {
    if (!isMacOverlay) {
      setIsMacFullscreen(false);
      syncMacFullscreenAttribute(false);
      return;
    }

    let cancelled = false;
    if (typeof initialIsFullscreen === "boolean") {
      setIsMacFullscreen(initialIsFullscreen);
      syncMacFullscreenAttribute(initialIsFullscreen);
    } else {
      void getWindowFullscreenState()
        .then((fs) => {
          if (cancelled) return;
          setIsMacFullscreen(fs);
          syncMacFullscreenAttribute(fs);
        })
        .catch(() => undefined);
    }

    const unsub = subscribeWindowFullscreenChanged((fs) => {
      if (cancelled) return;
      setIsMacFullscreen(fs);
      syncMacFullscreenAttribute(fs);
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [isMacOverlay, initialIsFullscreen]);

  return isMacFullscreen;
}
