import { getCurrentWindow } from "@tauri-apps/api/window";
import { createContext, useEffect, useState } from "react";

export type ThemeMode = "system" | "light" | "dark";
export type Theme = "light" | "dark";

const CACHE_KEY = "ca.theme";

export function isThemeMode(v: unknown): v is ThemeMode {
  return v === "system" || v === "light" || v === "dark";
}

export function resolveTheme(mode: ThemeMode, system: Theme): Theme {
  return mode === "system" ? system : mode;
}

function darkQuery(): MediaQueryList | undefined {
  return typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : undefined;
}

/** The operating system's current preference (dark when unknown). */
export function systemTheme(): Theme {
  return darkQuery()?.matches === false ? "light" : "dark";
}

/** The mode used last time, so the first paint already has the right colours. */
export function cachedThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(CACHE_KEY);
    if (isThemeMode(v)) return v;
  } catch {
    /* storage unavailable */
  }
  return "system";
}

/** Applies a mode to the page (CSS variables) and to the window's title bar. */
export function applyThemeMode(mode: ThemeMode): void {
  const root = document.documentElement;
  if (mode === "system") delete root.dataset.theme;
  else root.dataset.theme = mode;
  try {
    localStorage.setItem(CACHE_KEY, mode);
  } catch {
    /* storage unavailable: the backend still remembers the setting */
  }
  try {
    void getCurrentWindow()
      .setTheme(mode === "system" ? null : mode)
      .catch(() => {});
  } catch {
    /* not running inside Tauri (tests) */
  }
}

/** The theme actually shown for `mode`, following system changes live. */
export function useEffectiveTheme(mode: ThemeMode): Theme {
  const [system, setSystem] = useState<Theme>(systemTheme);
  useEffect(() => {
    const q = darkQuery();
    if (!q) return;
    const onChange = () => setSystem(q.matches ? "dark" : "light");
    onChange();
    q.addEventListener("change", onChange);
    return () => q.removeEventListener("change", onChange);
  }, [mode]);
  return resolveTheme(mode, system);
}

/** The effective theme, for components that draw their own colours (terminals). */
export const ThemeContext = createContext<Theme>("dark");
