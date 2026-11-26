import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type ReactNode } from "react";
import { allSchemes, schemeById, type AppSettings, type CursorStyle, type TerminalSettings } from "../lib/settings";
import type { Theme, ThemeMode } from "../lib/theme";
import { BUILTIN_SCHEMES, type TermScheme } from "../lib/terminalSchemes";
import { Modal } from "./Modal";
import { SchemeEditor } from "./SchemeEditor";
import { TerminalPreview } from "./TerminalPreview";

interface Props {
  settings: AppSettings;
  /** The theme currently shown (System resolved). */
  theme: Theme;
  onChange: (s: AppSettings) => void;
  onClose: () => void;
}

type Section = "appearance" | "terminal";
type Mode = "light" | "dark";

const icon = (path: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {path}
  </svg>
);

const THEMES: { mode: ThemeMode; label: string; icon: ReactNode }[] = [
  {
    mode: "system",
    label: "System",
    icon: icon(
      <>
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </>,
    ),
  },
  {
    mode: "light",
    label: "Light",
    icon: icon(
      <>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </>,
    ),
  },
  { mode: "dark", label: "Dark", icon: icon(<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />) },
];

const CURSORS: { style: CursorStyle; label: string }[] = [
  { style: "block", label: "Block" },
  { style: "bar", label: "Bar" },
  { style: "underline", label: "Underline" },
];

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string; icon?: ReactNode }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          className={value === o.value ? "active" : ""}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** App preferences. Changes apply (and are saved) immediately. */
export function SettingsDialog({ settings, theme, onChange, onClose }: Props) {
  const [section, setSection] = useState<Section>("appearance");
  const [fonts, setFonts] = useState<string[] | null>(null);
  const [editing, setEditing] = useState<{ mode: Mode; scheme: TermScheme; isNew: boolean } | null>(null);
  const t = settings.terminal;
  const setTerminal = (patch: Partial<TerminalSettings>) => onChange({ ...settings, terminal: { ...t, ...patch } });

  useEffect(() => {
    if (section !== "terminal" || fonts) return;
    invoke<string[]>("system_monospace_fonts").then(setFonts, () => setFonts([]));
  }, [section, fonts]);

  // ------------------------------------------------------------ scheme editor view
  if (editing) {
    const { scheme, mode, isNew } = editing;
    const save = () => {
      const named = { ...scheme, name: scheme.name.trim() || "My scheme" };
      const customSchemes = isNew ? [...t.customSchemes, named] : t.customSchemes.map((s) => (s.id === named.id ? named : s));
      setTerminal({ customSchemes, [mode === "light" ? "lightScheme" : "darkScheme"]: named.id });
      setEditing(null);
    };
    const remove = () => {
      const customSchemes = t.customSchemes.filter((s) => s.id !== scheme.id);
      // Anything using the deleted scheme goes back to the defaults.
      setTerminal({
        customSchemes,
        lightScheme: t.lightScheme === scheme.id ? "default-light" : t.lightScheme,
        darkScheme: t.darkScheme === scheme.id ? "default-dark" : t.darkScheme,
      });
      setEditing(null);
    };
    return (
      <Modal
        wide
        title={isNew ? "New colour scheme" : `Edit “${scheme.name}”`}
        onClose={() => setEditing(null)}
        footer={
          <>
            {!isNew && (
              <button className="danger" onClick={remove} style={{ marginRight: "auto" }}>
                Delete scheme
              </button>
            )}
            <button onClick={() => setEditing(null)}>Cancel</button>
            <button className="primary" onClick={save}>
              Save and use in {mode} mode
            </button>
          </>
        }
      >
        <SchemeEditor scheme={scheme} terminal={t} onChange={(s) => setEditing({ ...editing, scheme: s })} />
      </Modal>
    );
  }

  const customize = (mode: Mode) => {
    const current = schemeById(t, mode === "light" ? t.lightScheme : t.darkScheme);
    if (current.builtin) {
      // Built-in schemes are copied, never changed.
      const copy: TermScheme = { id: crypto.randomUUID(), name: `${current.name} (custom)`, colors: { ...current.colors } };
      setEditing({ mode, scheme: copy, isNew: true });
    } else {
      setEditing({ mode, scheme: { ...current, colors: { ...current.colors } }, isNew: false });
    }
  };

  const schemeSelect = (mode: Mode) => {
    const key = mode === "light" ? "lightScheme" : "darkScheme";
    return (
      <div className="row">
        <select aria-label={`${mode} mode scheme`} value={t[key]} onChange={(e) => setTerminal({ [key]: e.target.value })}>
          <optgroup label="Built-in">
            {BUILTIN_SCHEMES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </optgroup>
          {t.customSchemes.length > 0 && (
            <optgroup label="Your schemes">
              {t.customSchemes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <button onClick={() => customize(mode)}>{schemeById(t, t[key]).builtin ? "Customize…" : "Edit…"}</button>
      </div>
    );
  };

  const fontOptions = fonts ?? [];
  const missingFont = t.fontFamily && fonts && !fonts.includes(t.fontFamily);

  return (
    <Modal wide title="Settings" onClose={onClose} footer={<button onClick={onClose}>Done</button>}>
      <div className="subtabs">
        {(
          [
            ["appearance", "Appearance"],
            ["terminal", "Terminal"],
          ] as [Section, string][]
        ).map(([id, label]) => (
          <button key={id} className={section === id ? "active" : ""} onClick={() => setSection(id)}>
            {label}
          </button>
        ))}
      </div>

      {section === "appearance" && (
        <div className="form">
          <label>Theme</label>
          <Segmented
            label="Theme"
            value={settings.theme}
            options={THEMES.map((x) => ({ value: x.mode, label: x.label, icon: x.icon }))}
            onChange={(theme) => onChange({ ...settings, theme })}
          />
          <span />
          <span className="hint">
            {settings.theme === "system"
              ? "Follows your computer's light or dark setting, and switches when it does."
              : `Always ${settings.theme}, whatever your computer is set to.`}
          </span>
        </div>
      )}

      {section === "terminal" && (
        <>
          <div className="form">
            <label>Font</label>
            <select
              aria-label="Font"
              value={t.fontFamily ?? ""}
              onChange={(e) => setTerminal({ fontFamily: e.target.value || null })}
            >
              <option value="">Default monospace font</option>
              {missingFont && <option value={t.fontFamily!}>{t.fontFamily} (not installed)</option>}
              {fonts === null && <option disabled>Looking for installed fonts…</option>}
              {fontOptions.map((f) => (
                <option key={f} value={f} style={{ fontFamily: `"${f}"` }}>
                  {f}
                </option>
              ))}
            </select>
            <label>Size</label>
            <div className="row">
              <input
                type="number"
                aria-label="Font size"
                min={8}
                max={36}
                value={t.fontSize}
                style={{ maxWidth: 80 }}
                onChange={(e) => {
                  const n = parseInt(e.target.value, 10);
                  if (n >= 8 && n <= 36) setTerminal({ fontSize: n });
                }}
              />
              <span className="hint" style={{ flex: "none" }}>
                Line spacing
              </span>
              <select
                aria-label="Line spacing"
                value={t.lineHeight}
                style={{ maxWidth: 100 }}
                onChange={(e) => setTerminal({ lineHeight: parseFloat(e.target.value) })}
              >
                {[1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.8, 2].map((v) => (
                  <option key={v} value={v}>
                    {v.toFixed(1)}
                  </option>
                ))}
              </select>
            </div>
            <label>Cursor</label>
            <div className="row">
              <Segmented
                label="Cursor"
                value={t.cursorStyle}
                options={CURSORS.map((c) => ({ value: c.style, label: c.label }))}
                onChange={(cursorStyle) => setTerminal({ cursorStyle })}
              />
              <label className="check" style={{ marginLeft: 8 }}>
                <input type="checkbox" checked={t.cursorBlink} onChange={(e) => setTerminal({ cursorBlink: e.target.checked })} />
                Blink
              </label>
            </div>
            <label>Light mode colours</label>
            {schemeSelect("light")}
            <label>Dark mode colours</label>
            {schemeSelect("dark")}
            <span />
            <span className="hint">
              Terminals switch scheme with the app theme. Pick the same scheme twice to always use it.
              {allSchemes(t).length > BUILTIN_SCHEMES.length ? "" : " Use Customize… to make your own."}
            </span>
          </div>
          <div className="preview-pair">
            <TerminalPreview
              scheme={schemeById(t, t.lightScheme)}
              terminal={t}
              label={`Light mode${theme === "light" ? " (now)" : ""}`}
            />
            <TerminalPreview
              scheme={schemeById(t, t.darkScheme)}
              terminal={t}
              label={`Dark mode${theme === "dark" ? " (now)" : ""}`}
            />
          </div>
          <p className="hint" style={{ marginBottom: 0 }}>
            A font size set on a connection (Edit → Terminal) still wins for that connection.
          </p>
        </>
      )}
    </Modal>
  );
}
