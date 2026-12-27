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
  setWindowTheme,
  setWindowThemeChrome,
  subscribeWindowFullscreenChanged,
  syncMacFullscreenAttribute,
} from "../lib/tauri-bridge.js";

export type UiDensityPreference = "comfortable" | "compact";

export const UI_DENSITY_STORAGE_KEY = "nous.ui.density";
export const UI_DENSITY_CHANGED_EVENT = "nous:ui-density-changed";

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

  // Hydrate persisted UI density preference immediately on app boot & keep synced across tabs
  useEffect(() => {
    hydrateUiDensityPreference();
    if (typeof window === "undefined") return undefined;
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
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(UI_DENSITY_CHANGED_EVENT, onDensityChanged);
    };
  }, []);

  // Resolve & apply light/dark/system theme + sync OS window titlebar theme (P1-01, P1-05)
  useEffect(() => {
    const sync = () => {
      const next = resolveEffectiveTheme(themePref);
      setResolvedTheme(next);
      document.documentElement.setAttribute("data-theme", next);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", next === "dark" ? "#0B0D10" : "#F8FAFC");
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

  const isMobileViewport = viewportWidth < 900;
  const isNarrowDesktop = !isMobileViewport && viewportWidth < 1160;

  return {
    themePref,
    setThemePref,
    resolvedTheme,
    toggleLightDarkTheme,
    viewportWidth,
    isMobileViewport,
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
