import { useCallback, useEffect, useState } from "react";
import {
  loadPersistedThemePreference,
  resolveEffectiveTheme,
  savePersistedThemePreference,
  type ResolvedTheme,
  type ThemePreference,
} from "../lib/api.js";
import { setWindowTheme, setWindowThemeChrome } from "../lib/tauri-bridge.js";

export function useThemeAndViewport() {
  const [themePref, setThemePref] = useState<ThemePreference>(loadPersistedThemePreference);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveEffectiveTheme(loadPersistedThemePreference()),
  );
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );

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
