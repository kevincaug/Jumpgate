import type { CSSProperties, ReactNode } from "react";
import { fontStack, type TerminalSettings } from "../lib/settings";
import { ANSI_KEYS, type TermScheme } from "../lib/terminalSchemes";

interface Props {
  scheme: TermScheme;
  terminal: TerminalSettings;
  label?: string;
}

/** A static sample of terminal output drawn with a scheme and font settings. */
export function TerminalPreview({ scheme, terminal, label }: Props) {
  const c = scheme.colors;
  const fg = (color: string, text: ReactNode, bold = false) => (
    <span style={{ color, fontWeight: bold ? 700 : undefined }}>{text}</span>
  );
  const prompt = (
    <>
      {fg(c.green, "admin@web01", true)}:{fg(c.blue, "~", true)}${" "}
    </>
  );
  const cursor: CSSProperties =
    terminal.cursorStyle === "block"
      ? { background: c.cursor, color: c.background }
      : terminal.cursorStyle === "bar"
        ? { boxShadow: `inset 2px 0 0 ${c.cursor}` }
        : { boxShadow: `inset 0 -2px 0 ${c.cursor}` };
  return (
    <div className="term-preview-wrap">
      {label && <div className="hint">{label}</div>}
      <div
        className="term-preview"
        data-scheme={scheme.id}
        style={{
          background: c.background,
          color: c.foreground,
          fontFamily: fontStack(terminal),
          // Large sizes are shown smaller so the sample still fits.
          fontSize: Math.min(terminal.fontSize, 15),
          lineHeight: terminal.lineHeight,
        }}
      >
        <div>{prompt}ls</div>
        <div>
          {fg(c.blue, "projects", true)} {fg(c.green, "deploy.sh", true)} {fg(c.cyan, "logs")} notes.txt
        </div>
        <div>{prompt}git status</div>
        <div>
          {"  "}
          {fg(c.red, "modified:   app.conf")}
        </div>
        <div>
          {"  "}
          {fg(c.green, "new file:   README")}
        </div>
        <div>
          {fg(c.yellow, "warning:", true)} disk {fg(c.magenta, "91%")} full
        </div>
        <div>
          {prompt}
          <span style={{ background: c.selection }}>selected</span> <span style={cursor}>&nbsp;</span>
        </div>
        <div className="term-swatches">
          {ANSI_KEYS.map((k) => (
            <span key={k} title={k} style={{ background: c[k] }} />
          ))}
        </div>
      </div>
    </div>
  );
}
