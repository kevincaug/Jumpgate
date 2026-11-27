// Importing terminal colour schemes from other apps.
import { ANSI_KEYS, type SchemeColors, type TermScheme } from "./terminalSchemes";

const hex2 = (n: number) => Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, "0");

/**
 * iTerm2 `.itermcolors`: an XML property list mapping "Ansi 0 Color" …
 * "Ansi 15 Color", "Background Color", etc. to dicts of RGB components (0–1).
 */
export function parseItermColors(xml: string, name: string): TermScheme {
  const colors: Partial<SchemeColors> = {};
  const entry = /<key>\s*([^<]+?)\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/g;
  const component = (body: string, c: string) => {
    const m = new RegExp(`<key>\\s*${c} Component\\s*</key>\\s*<(?:real|integer)>\\s*([-0-9.eE+]+)\\s*</`).exec(body);
    return m ? Number(m[1]) : null;
  };
  const keyFor: Record<string, keyof SchemeColors> = {
    "Background Color": "background",
    "Foreground Color": "foreground",
    "Cursor Color": "cursor",
    "Selection Color": "selection",
  };
  ANSI_KEYS.forEach((k, i) => (keyFor[`Ansi ${i} Color`] = k));
  for (const m of xml.matchAll(entry)) {
    const key = keyFor[m[1]];
    if (!key) continue;
    const [r, g, b] = ["Red", "Green", "Blue"].map((c) => component(m[2], c));
    if (r === null || g === null || b === null) continue;
    colors[key] = `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  }
  return finish(name, colors, "an iTerm2 colour file");
}

/** Removes // and /* *\/ comments and trailing commas (Windows Terminal settings are JSONC). */
function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * Windows Terminal: a single scheme object, an array of them, or a whole
 * settings.json with a "schemes" list. WT names magenta "purple".
 */
export function parseWindowsTerminal(text: string): TermScheme[] {
  const data = JSON.parse(stripJsonc(text)) as unknown;
  const list: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { schemes?: unknown[] }).schemes)
      ? (data as { schemes: unknown[] }).schemes
      : [data];
  const out: TermScheme[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as Record<string, string>;
    const pick = (...keys: string[]) => keys.map((k) => s[k]).find((v) => typeof v === "string");
    const colors: Partial<SchemeColors> = {
      background: pick("background"),
      foreground: pick("foreground"),
      cursor: pick("cursorColor", "foreground"),
      selection: pick("selectionBackground"),
    };
    // Windows Terminal calls magenta "purple".
    const wtName = (k: string) => k.replace("magenta", "purple").replace("Magenta", "Purple");
    for (const k of ANSI_KEYS) colors[k] = pick(k, wtName(k));
    if (!colors.background || !colors.foreground) continue;
    out.push(finish(typeof s.name === "string" && s.name ? s.name : "Imported scheme", colors, "a Windows Terminal scheme"));
  }
  if (!out.length) throw new Error("no colour schemes found in this file");
  return out;
}

const HEX = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/;

function finish(name: string, colors: Partial<SchemeColors>, what: string): TermScheme {
  const norm = (v: string | undefined) => {
    const m = v ? HEX.exec(v.trim()) : null;
    return m ? `#${m[1].toLowerCase()}` : undefined;
  };
  const bg = norm(colors.background);
  const fg = norm(colors.foreground);
  if (!bg || !fg) throw new Error(`this does not look like ${what} (no background/foreground colour)`);
  const out = { background: bg, foreground: fg } as SchemeColors;
  out.cursor = norm(colors.cursor) ?? fg;
  out.selection = norm(colors.selection) ?? (bg === "#000000" ? "#444444" : "#3b4b63");
  const fallback = ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
    "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"];
  ANSI_KEYS.forEach((k, i) => (out[k] = norm(colors[k]) ?? fallback[i]));
  return { id: crypto.randomUUID(), name: name.trim() || "Imported scheme", colors: out };
}

/** Picks the parser from the file name / content. */
export function importSchemes(fileName: string, text: string): TermScheme[] {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  if (/\.itermcolors$/i.test(base) || text.includes("<plist")) {
    return [parseItermColors(text, base.replace(/\.itermcolors$/i, ""))];
  }
  return parseWindowsTerminal(text);
}
