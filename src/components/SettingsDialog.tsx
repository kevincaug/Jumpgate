import type { ReactNode } from "react";
import type { ThemeMode } from "../lib/theme";
import { Modal } from "./Modal";

export interface Settings {
  theme: ThemeMode;
}

interface Props {
  settings: Settings;
  onChange: (s: Settings) => void;
  onClose: () => void;
}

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

/** App preferences. Changes apply (and are saved) immediately. */
export function SettingsDialog({ settings, onChange, onClose }: Props) {
  return (
    <Modal title="Settings" onClose={onClose} footer={<button onClick={onClose}>Done</button>}>
      <div className="form">
        <label>Theme</label>
        <div className="segmented" role="radiogroup" aria-label="Theme">
          {THEMES.map((t) => (
            <button
              key={t.mode}
              role="radio"
              aria-checked={settings.theme === t.mode}
              className={settings.theme === t.mode ? "active" : ""}
              onClick={() => onChange({ ...settings, theme: t.mode })}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
        <span />
        <span className="hint">
          {settings.theme === "system"
            ? "Follows your computer's light or dark setting, and switches when it does."
            : `Always ${settings.theme}, whatever your computer is set to.`}
        </span>
      </div>
    </Modal>
  );
}
