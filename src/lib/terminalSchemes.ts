// Terminal colour schemes. Built-in ones use the published palettes of
// well-known schemes; users can copy and edit them.

export const ANSI_KEYS = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;
export const BASE_KEYS = ["background", "foreground", "cursor", "selection"] as const;
export type ColorKey = (typeof BASE_KEYS)[number] | (typeof ANSI_KEYS)[number];
export type SchemeColors = Record<ColorKey, string>;

export interface TermScheme {
  id: string;
  name: string;
  colors: SchemeColors;
  builtin?: boolean;
}

const ansi = (list: string[]) =>
  Object.fromEntries(ANSI_KEYS.map((k, i) => [k, list[i]])) as Record<(typeof ANSI_KEYS)[number], string>;

const scheme = (id: string, name: string, base: [string, string, string, string], palette: string[]): TermScheme => ({
  id,
  name,
  builtin: true,
  colors: { background: base[0], foreground: base[1], cursor: base[2], selection: base[3], ...ansi(palette) },
});

export const BUILTIN_SCHEMES: TermScheme[] = [
  scheme("default-dark", "Default Dark", ["#0b0e12", "#d8dee9", "#d8dee9", "#3b4b63"], [
    "#1d2128", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#dcdfe4",
    "#5c6370", "#f28b94", "#b5e08f", "#f0d197", "#8cc8ff", "#dc9ef0", "#7fd3dd", "#ffffff",
  ]),
  scheme("default-light", "Default Light", ["#fafafa", "#383a42", "#526fff", "#bfceff"], [
    "#383a42", "#e45649", "#50a14f", "#c18401", "#4078f2", "#a626a4", "#0184bc", "#a0a1a7",
    "#4f525e", "#e06c75", "#3e953a", "#d08a00", "#61afef", "#c678dd", "#2a9fb5", "#ffffff",
  ]),
  scheme("solarized-dark", "Solarized Dark", ["#002b36", "#839496", "#93a1a1", "#073642"], [
    "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
    "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
  ]),
  scheme("solarized-light", "Solarized Light", ["#fdf6e3", "#657b83", "#586e75", "#eee8d5"], [
    "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
    "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
  ]),
  scheme("dracula", "Dracula", ["#282a36", "#f8f8f2", "#f8f8f2", "#44475a"], [
    "#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
    "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff",
  ]),
  scheme("nord", "Nord", ["#2e3440", "#d8dee9", "#d8dee9", "#434c5e"], [
    "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
    "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4",
  ]),
  scheme("gruvbox-dark", "Gruvbox Dark", ["#282828", "#ebdbb2", "#ebdbb2", "#504945"], [
    "#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
    "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2",
  ]),
  scheme("gruvbox-light", "Gruvbox Light", ["#fbf1c7", "#3c3836", "#3c3836", "#d5c4a1"], [
    "#fbf1c7", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#7c6f64",
    "#928374", "#9d0006", "#79740e", "#b57614", "#076678", "#8f3f71", "#427b58", "#3c3836",
  ]),
  scheme("tango-dark", "Tango Dark", ["#2e3436", "#d3d7cf", "#d3d7cf", "#555753"], [
    "#000000", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
    "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec",
  ]),
  scheme("tango-light", "Tango Light", ["#ffffff", "#2e3436", "#2e3436", "#c6dbf3"], [
    "#000000", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
    "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec",
  ]),
  scheme("campbell", "Campbell (Windows Terminal)", ["#0c0c0c", "#cccccc", "#ffffff", "#264f78"], [
    "#0c0c0c", "#c50f1f", "#13a10e", "#c19c00", "#0037da", "#881798", "#3a96dd", "#cccccc",
    "#767676", "#e74856", "#16c60c", "#f9f1a5", "#3b78ff", "#b4009e", "#61d6d6", "#f2f2f2",
  ]),
  scheme("classic", "Classic (white on black)", ["#000000", "#ffffff", "#ffffff", "#4d4d4d"], [
    "#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
    "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff",
  ]),
];

export const COLOR_LABELS: Record<ColorKey, string> = {
  background: "Background", foreground: "Text", cursor: "Cursor", selection: "Selection",
  black: "Black", red: "Red", green: "Green", yellow: "Yellow", blue: "Blue", magenta: "Magenta", cyan: "Cyan", white: "White",
  brightBlack: "Bright black", brightRed: "Bright red", brightGreen: "Bright green", brightYellow: "Bright yellow",
  brightBlue: "Bright blue", brightMagenta: "Bright magenta", brightCyan: "Bright cyan", brightWhite: "Bright white",
};

/** xterm.js theme object for a scheme. */
export function xtermTheme(s: TermScheme) {
  const { selection, ...rest } = s.colors;
  return { ...rest, cursorAccent: s.colors.background, selectionBackground: selection };
}

/** Relative luminance check, to group schemes and pick readable text. */
export function isDark(hex: string): boolean {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  if (Number.isNaN(n)) return true;
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

export const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
