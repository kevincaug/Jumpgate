// App settings as stored in settings.json (the backend keeps unknown fields
// as they are, so everything here is validated on load).
import { isThemeMode, type Theme, type ThemeMode } from "./theme";
import { BASE_KEYS, ANSI_KEYS, BUILTIN_SCHEMES, HEX_COLOR, type SchemeColors, type TermScheme } from "./terminalSchemes";

export type CursorStyle = "block" | "bar" | "underline";

export interface TerminalSettings {
  /** null = the default monospace stack. */
  fontFamily: string | null;
  fontSize: number;
  lineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** Scheme ids used while the app is light / dark. */
  lightScheme: string;
  darkScheme: string;
  customSchemes: TermScheme[];
  /** Record every terminal session to this folder (null = off). */
  logDir: string | null;
}

export interface SshPrefs {
  /** Agent socket / named pipe, or "pageant" (Windows). Empty: the system's agent. */
  agentPath: string;
}

export interface UpdatePrefs {
  /** Check for a newer version at start and daily. */
  autoCheck: boolean;
}

export interface AppSettings {
  theme: ThemeMode;
  terminal: TerminalSettings;
  ssh: SshPrefs;
  updates: UpdatePrefs;
  /** Recently opened connection ids, newest first. */
  recent: string[];
}

export const MAX_RECENT = 8;

export const DEFAULT_FONT_STACK = '"SF Mono", Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace';

export const DEFAULT_TERMINAL: TerminalSettings = {
  fontFamily: null,
  fontSize: 14,
  lineHeight: 1.0,
  cursorStyle: "block",
  cursorBlink: true,
  lightScheme: "default-light",
  darkScheme: "default-dark",
  customSchemes: [],
  logDir: null,
};

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "system",
  terminal: DEFAULT_TERMINAL,
  ssh: { agentPath: "" },
  updates: { autoCheck: true },
  recent: [],
};

const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;

function normalizeScheme(raw: unknown): TermScheme | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const colors = (r.colors ?? {}) as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  const fallback = BUILTIN_SCHEMES[0].colors;
  const out = {} as SchemeColors;
  for (const k of [...BASE_KEYS, ...ANSI_KEYS]) {
    const c = colors[k];
    out[k] = typeof c === "string" && HEX_COLOR.test(c) ? c.toLowerCase() : fallback[k];
  }
  return { id: r.id, name: typeof r.name === "string" && r.name.trim() ? r.name : "Custom", colors: out };
}

/** Fills in defaults and drops anything invalid. */
export function normalizeSettings(raw: unknown): AppSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const t = (r.terminal && typeof r.terminal === "object" ? r.terminal : {}) as Record<string, unknown>;
  const ssh = (r.ssh && typeof r.ssh === "object" ? r.ssh : {}) as Record<string, unknown>;
  const updates = (r.updates && typeof r.updates === "object" ? r.updates : {}) as Record<string, unknown>;
  const customSchemes = (Array.isArray(t.customSchemes) ? t.customSchemes : [])
    .map(normalizeScheme)
    .filter((s): s is TermScheme => s !== null && !BUILTIN_SCHEMES.some((b) => b.id === s.id));
  const known = (id: unknown, dflt: string) =>
    typeof id === "string" && [...BUILTIN_SCHEMES, ...customSchemes].some((s) => s.id === id) ? id : dflt;
  return {
    theme: isThemeMode(r.theme) ? r.theme : "system",
    terminal: {
      fontFamily: typeof t.fontFamily === "string" && t.fontFamily.trim() ? t.fontFamily.trim() : null,
      fontSize: Math.round(clamp(t.fontSize, 8, 36, DEFAULT_TERMINAL.fontSize)),
      lineHeight: Math.round(clamp(t.lineHeight, 1, 2, 1) * 10) / 10,
      cursorStyle: t.cursorStyle === "bar" || t.cursorStyle === "underline" ? t.cursorStyle : "block",
      cursorBlink: typeof t.cursorBlink === "boolean" ? t.cursorBlink : true,
      lightScheme: known(t.lightScheme, DEFAULT_TERMINAL.lightScheme),
      darkScheme: known(t.darkScheme, DEFAULT_TERMINAL.darkScheme),
      customSchemes,
      logDir: typeof t.logDir === "string" && t.logDir.trim() ? t.logDir.trim() : null,
    },
    ssh: { agentPath: typeof ssh.agentPath === "string" ? ssh.agentPath.trim() : "" },
    updates: { autoCheck: typeof updates.autoCheck === "boolean" ? updates.autoCheck : true },
    recent: (Array.isArray(r.recent) ? r.recent : [])
      .filter((x): x is string => typeof x === "string")
      .filter((x, i, a) => a.indexOf(x) === i)
      .slice(0, MAX_RECENT),
  };
}

/** Puts `id` first in the recent list. */
export function pushRecent(recent: string[], id: string): string[] {
  return [id, ...recent.filter((x) => x !== id)].slice(0, MAX_RECENT);
}

export function allSchemes(t: TerminalSettings): TermScheme[] {
  return [...BUILTIN_SCHEMES, ...t.customSchemes];
}

export function schemeById(t: TerminalSettings, id: string): TermScheme {
  return allSchemes(t).find((s) => s.id === id) ?? BUILTIN_SCHEMES[0];
}

/** The scheme for the theme the app is showing. */
export function activeScheme(t: TerminalSettings, theme: Theme): TermScheme {
  return schemeById(t, theme === "light" ? t.lightScheme : t.darkScheme);
}

export function fontStack(t: TerminalSettings): string {
  return t.fontFamily ? `"${t.fontFamily.replace(/"/g, "")}", ${DEFAULT_FONT_STACK}` : DEFAULT_FONT_STACK;
}
