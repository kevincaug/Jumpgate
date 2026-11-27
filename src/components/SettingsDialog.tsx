import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useState, type ReactNode } from "react";
import { api, errorText, type AgentKey } from "../lib/api";
import { allSchemes, schemeById, type AppSettings, type CursorStyle, type TerminalSettings } from "../lib/settings";
import type { UpdateStatus } from "../lib/updates";
import type { Theme, ThemeMode } from "../lib/theme";
import { importSchemes } from "../lib/schemeImport";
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
  notify: (text: string, error?: boolean) => void;
  /** The running app's version. */
  version: string;
  update: UpdateStatus;
  onCheckUpdates: () => void;
}

type Section = "appearance" | "terminal" | "ssh" | "updates";

function updateText(u: UpdateStatus): string {
  switch (u.state) {
    case "checking":
      return "Checking…";
    case "current":
      return "You have the latest version.";
    case "available":
      return `Version ${u.info?.version} is available.`;
    case "error":
      return u.error ?? "The check failed.";
    default:
      return "";
  }
}

const isWindows = navigator.userAgent.includes("Windows");

/** Where the agent is looked for when the path is empty, for the hint. */
const SYSTEM_AGENT = isWindows
  ? "Pageant and the Windows OpenSSH agent (both are asked)"
  : "the agent in SSH_AUTH_SOCK (ssh-agent, or the macOS keychain agent)";

const AGENT_PLACEHOLDER = isWindows
  ? String.raw`Automatic, or pageant, or \\.\pipe\…`
  : "Automatic, or a socket such as ~/.1password/agent.sock";

/** Checks the agent setting by listing the agent's keys. */
function AgentCheck({ path }: { path: string }) {
  const [state, setState] = useState<{ busy: boolean; keys?: AgentKey[]; error?: string }>({ busy: false });
  // A different path makes the last result stale.
  useEffect(() => setState({ busy: false }), [path]);
  const check = async () => {
    setState({ busy: true });
    try {
      setState({ busy: false, keys: await api.sshAgentKeys(path) });
    } catch (e) {
      setState({ busy: false, error: errorText(e) });
    }
  };
  return (
    <div className="agent-check">
      <button onClick={check} disabled={state.busy}>
        {state.busy ? "Checking…" : "Check agent"}
      </button>
      {state.error && <p className="error-text" role="alert">{state.error}</p>}
      {state.keys && state.keys.length === 0 && (
        <p className="hint">The agent is running but holds no keys. Add one with ssh-add (or in Pageant).</p>
      )}
      {state.keys && state.keys.length > 0 && (
        <ul className="agent-keys" aria-label="Agent keys">
          {state.keys.map((k) => (
            <li key={`${k.agent}-${k.fingerprint}`}>
              <span className="mono">{k.fingerprint}</span>
              <span>
                {k.comment || "(no comment)"} · {k.algorithm}
                {k.certificate ? " certificate" : ""} · {k.agent}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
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
export function SettingsDialog({ settings, theme, onChange, onClose, notify, version, update, onCheckUpdates }: Props) {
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

  const importFiles = async () => {
    const picked = await open({
      title: "Import colour schemes",
      multiple: true,
      filters: [{ name: "iTerm2 or Windows Terminal schemes", extensions: ["itermcolors", "json"] }],
    });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (!paths.length) return;
    const taken = new Set(allSchemes(t).map((s) => s.name.toLowerCase()));
    const added: TermScheme[] = [];
    for (const path of paths) {
      try {
        const text = await invoke<string>("read_text_file", { path });
        for (const s of importSchemes(path, text)) {
          let name = s.name;
          for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${s.name} (${n})`;
          taken.add(name.toLowerCase());
          added.push({ ...s, name });
        }
      } catch (e) {
        notify(`${path.split(/[\\/]/).pop()}: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
    if (added.length) {
      setTerminal({ customSchemes: [...t.customSchemes, ...added] });
      notify(`Imported ${added.map((s) => `“${s.name}”`).join(", ")}. Pick them under light or dark mode colours.`);
    }
  };

  const chooseLogDir = async () => {
    const dir = await open({ title: "Folder for session logs", directory: true, multiple: false });
    if (typeof dir === "string") setTerminal({ logDir: dir });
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
            ["ssh", "SSH"],
            ["updates", "Updates"],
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
            <div className="row" style={{ alignItems: "flex-start" }}>
              <span className="hint" style={{ flex: 1 }}>
                Terminals switch scheme with the app theme. Pick the same scheme twice to always use it.
                {allSchemes(t).length > BUILTIN_SCHEMES.length ? "" : " Use Customize… to make your own."}
              </span>
              <button onClick={importFiles} title="iTerm2 .itermcolors files or Windows Terminal schemes / settings.json">
                Import schemes…
              </button>
            </div>
            <label>Session logs</label>
            <div className="row">
              <input
                type="text"
                aria-label="Session log folder"
                placeholder="Off: record sessions one by one from the terminal toolbar"
                value={t.logDir ?? ""}
                onChange={(e) => setTerminal({ logDir: e.target.value.trim() ? e.target.value : null })}
              />
              <button onClick={chooseLogDir}>Choose…</button>
            </div>
            <span />
            <span className="hint">
              With a folder set, every SSH session you open from now on is recorded there as a text file. Use Record in a
              terminal's toolbar for a single session.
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

      {section === "ssh" && (
        <div className="form">
          <label>SSH agent</label>
          <input
            type="text"
            aria-label="SSH agent"
            placeholder={AGENT_PLACEHOLDER}
            value={settings.ssh.agentPath}
            onChange={(e) => onChange({ ...settings, ssh: { ...settings.ssh, agentPath: e.target.value } })}
          />
          <span />
          <span className="hint">
            Connections try the agent's keys after their own key or password (Edit → Terminal → SSH agent). Left empty,
            that is {SYSTEM_AGENT}. Set a path for agents such as 1Password, Secretive or Bitwarden.
          </span>
          <span />
          <AgentCheck path={settings.ssh.agentPath} />
        </div>
      )}

      {section === "updates" && (
        <div className="form">
          <label>Version</label>
          <span className="update-version">{version}</span>
          <span />
          <label className="check">
            <input
              type="checkbox"
              checked={settings.updates.autoCheck}
              onChange={(e) => onChange({ ...settings, updates: { ...settings.updates, autoCheck: e.target.checked } })}
            />
            Check for updates automatically
          </label>
          <span />
          <span className="hint">
            When the app starts and once a day. A new version shows at the bottom of the sidebar; nothing is installed
            until you choose Install.
          </span>
          <span />
          <div className="row">
            <button onClick={onCheckUpdates} disabled={update.state === "checking"} style={{ flex: "none" }}>
              Check now
            </button>
            <span className={"update-status" + (update.state === "error" ? " error-text" : " hint")} role="status">
              {updateText(update)}
            </span>
          </div>
        </div>
      )}
    </Modal>
  );
}
