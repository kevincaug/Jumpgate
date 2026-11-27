import { useState } from "react";
import type { TerminalSettings } from "../lib/settings";
import { ANSI_KEYS, BASE_KEYS, COLOR_LABELS, HEX_COLOR, type ColorKey, type TermScheme } from "../lib/terminalSchemes";
import { TerminalPreview } from "./TerminalPreview";

interface Props {
  scheme: TermScheme;
  terminal: TerminalSettings;
  onChange: (s: TermScheme) => void;
}

/** Colour pickers for each of a scheme's 20 colours, with a live preview. */
export function SchemeEditor({ scheme, terminal, onChange }: Props) {
  const [hexDraft, setHexDraft] = useState<Partial<Record<ColorKey, string>>>({});
  const setColor = (k: ColorKey, v: string) => onChange({ ...scheme, colors: { ...scheme.colors, [k]: v.toLowerCase() } });

  const row = (k: ColorKey) => (
    <div className="color-row" key={k}>
      <input
        type="color"
        aria-label={COLOR_LABELS[k]}
        data-color={k}
        value={scheme.colors[k]}
        onChange={(e) => {
          setHexDraft((d) => ({ ...d, [k]: undefined }));
          setColor(k, e.target.value);
        }}
      />
      <span className="color-name">{COLOR_LABELS[k]}</span>
      <input
        type="text"
        className="mono"
        spellCheck={false}
        value={hexDraft[k] ?? scheme.colors[k]}
        onChange={(e) => {
          const v = e.target.value.trim();
          setHexDraft((d) => ({ ...d, [k]: v }));
          const hex = v.startsWith("#") ? v : `#${v}`;
          if (HEX_COLOR.test(hex)) setColor(k, hex);
        }}
        onBlur={() => setHexDraft((d) => ({ ...d, [k]: undefined }))}
      />
    </div>
  );

  return (
    <div className="scheme-editor">
      <div className="form" style={{ marginBottom: 12 }}>
        <label>Name</label>
        <input type="text" value={scheme.name} onChange={(e) => onChange({ ...scheme, name: e.target.value })} />
      </div>
      <div className="scheme-editor-body">
        <div className="color-grid">
          <div className="color-col">
            <div className="hint">Basics</div>
            {BASE_KEYS.map(row)}
          </div>
          <div className="color-col">
            <div className="hint">Normal</div>
            {ANSI_KEYS.slice(0, 8).map(row)}
          </div>
          <div className="color-col">
            <div className="hint">Bright</div>
            {ANSI_KEYS.slice(8).map(row)}
          </div>
        </div>
        <TerminalPreview scheme={scheme} terminal={terminal} label="Preview" />
      </div>
    </div>
  );
}
