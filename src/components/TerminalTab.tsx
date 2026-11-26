import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, errorText } from "../lib/api";
import { ThemeContext, type Theme } from "../lib/theme";
import type { Connection, TunnelStatus } from "../lib/types";
import { SftpPanel } from "./SftpPanel";

export type SessionStatus = "connecting" | "connected" | "closed" | "error";

interface Props {
  sessionId: string;
  connection: Connection;
  active: boolean;
  onStatus: (s: SessionStatus) => void;
  onReconnect: () => void;
  notify: (msg: string, error?: boolean) => void;
}

const DARK = {
  background: "#0b0e12",
  foreground: "#d8dee9",
  cursor: "#d8dee9",
  selectionBackground: "#3b4b63",
  black: "#1d2128",
  red: "#e06c75",
  green: "#98c379",
  yellow: "#e5c07b",
  blue: "#61afef",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#dcdfe4",
  brightBlack: "#5c6370",
  brightRed: "#f28b94",
  brightGreen: "#b5e08f",
  brightYellow: "#f0d197",
  brightBlue: "#8cc8ff",
  brightMagenta: "#dc9ef0",
  brightCyan: "#7fd3dd",
  brightWhite: "#ffffff",
};

/** One Light-style palette, readable on a light background. */
const LIGHT = {
  background: "#fafafa",
  foreground: "#383a42",
  cursor: "#526fff",
  cursorAccent: "#fafafa",
  selectionBackground: "#bfceff",
  black: "#383a42",
  red: "#e45649",
  green: "#50a14f",
  yellow: "#c18401",
  blue: "#4078f2",
  magenta: "#a626a4",
  cyan: "#0184bc",
  white: "#a0a1a7",
  brightBlack: "#4f525e",
  brightRed: "#e06c75",
  brightGreen: "#3e953a",
  brightYellow: "#d08a00",
  brightBlue: "#61afef",
  brightMagenta: "#c678dd",
  brightCyan: "#2a9fb5",
  brightWhite: "#ffffff",
};

const palette = (t: Theme) => (t === "light" ? LIGHT : DARK);

const isMac = navigator.platform.toUpperCase().includes("MAC");

export function TerminalTab({ sessionId, connection, active, onStatus, onReconnect, notify }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [status, setStatus] = useState<SessionStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [tunnelsOpen, setTunnelsOpen] = useState(false);
  const [tunnels, setTunnels] = useState<TunnelStatus[]>([]);
  const statusRef = useRef(status);
  const theme = useContext(ThemeContext);

  const updateStatus = useCallback(
    (s: SessionStatus) => {
      statusRef.current = s;
      setStatus(s);
      onStatus(s);
    },
    [onStatus],
  );

  const refreshTunnels = useCallback(async () => {
    try {
      setTunnels(await api.tunnelList(sessionId));
    } catch {
      setTunnels([]);
    }
  }, [sessionId]);

  // Create the terminal and connect once per session id.
  useEffect(() => {
    const term = new Terminal({
      fontFamily: '"SF Mono", Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace',
      fontSize: connection.ssh.fontSize ?? 14,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: palette(theme),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new SearchAddon());
    term.loadAddon(new WebLinksAddon((_e, uri) => void openUrl(uri)));
    term.open(hostRef.current!);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      /* not visible yet */
    }

    // Copy / paste: Cmd+C/V on macOS, Ctrl+Shift+C/V elsewhere.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const mod = isMac ? e.metaKey : e.ctrlKey && e.shiftKey;
      const key = e.key.toLowerCase();
      if (mod && key === "c" && term.hasSelection()) {
        void writeText(term.getSelection());
        return false;
      }
      if (mod && key === "v") {
        void readText().then((t) => t && term.paste(t));
        return false;
      }
      return true;
    });
    // Copy on select, like many terminal apps.
    term.onSelectionChange(() => {
      if (term.hasSelection()) void writeText(term.getSelection());
    });

    const input = term.onData((data) => {
      if (statusRef.current === "connected") void api.sshInput(sessionId, data).catch(() => {});
    });
    const resize = term.onResize(({ cols, rows }) => {
      if (statusRef.current === "connected") void api.sshResize(sessionId, cols, rows).catch(() => {});
    });

    let disposed = false;
    term.write(`\x1b[90mConnecting to ${connection.host}…\x1b[0m\r\n`);
    api
      .sshOpen(
        sessionId,
        connection.id,
        term.cols,
        term.rows,
        (bytes) => term.write(bytes),
        (ev) => {
          if (ev.type === "banner") term.write(ev.text.replace(/\r?\n/g, "\r\n"));
          if (ev.type === "closed") {
            term.write(`\r\n\x1b[90m[session closed${ev.exitCode != null ? ` with exit code ${ev.exitCode}` : ""}]\x1b[0m\r\n`);
            updateStatus("closed");
          }
          if (ev.type === "connected") void refreshTunnels();
        },
      )
      .then(() => {
        if (disposed) return;
        if (statusRef.current === "connecting") updateStatus("connected");
        // The tab may have been resized while connecting.
        void api.sshResize(sessionId, term.cols, term.rows).catch(() => {});
      })
      .catch((e) => {
        if (disposed) return;
        const msg = errorText(e);
        setError(msg);
        term.write(`\r\n\x1b[31m${msg}\x1b[0m\r\n`);
        updateStatus("error");
      });

    return () => {
      disposed = true;
      input.dispose();
      resize.dispose();
      void api.sessionClose(sessionId);
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Follow the app theme.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = palette(theme);
  }, [theme]);

  // Keep the terminal sized to its container.
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (el.offsetWidth > 0 && el.offsetHeight > 0) {
          try {
            fitRef.current?.fit();
          } catch {
            /* ignore */
          }
        }
      });
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    if (active) {
      requestAnimationFrame(() => {
        try {
          fitRef.current?.fit();
        } catch {
          /* ignore */
        }
        termRef.current?.focus();
      });
    }
  }, [active]);

  const toggleTunnel = async (t: TunnelStatus) => {
    try {
      await api.tunnelSet(sessionId, t.id, !t.active);
    } catch (e) {
      notify(`Tunnel ${t.label}: ${errorText(e)}`, true);
    }
    void refreshTunnels();
  };

  const target = `${connection.username ? connection.username + "@" : ""}${connection.host}${connection.port ? ":" + connection.port : ""}`;
  const hasTunnels = connection.ssh.tunnels.length > 0;

  return (
    <>
      <div className="session-toolbar">
        <span className={"status-dot " + status} />
        <span className="info">
          {status === "connecting" ? "Connecting to " : ""}
          {target}
          {status === "closed" ? " — disconnected" : ""}
          {status === "error" && error ? ` — ${error}` : ""}
        </span>
        <span className="spacer" />
        {(status === "closed" || status === "error") && (
          <button className="small primary" onClick={onReconnect}>
            Reconnect
          </button>
        )}
        {hasTunnels && (
          <button
            className={"small" + (tunnelsOpen ? " toggled" : "")}
            disabled={status !== "connected"}
            onClick={() => {
              setTunnelsOpen((o) => !o);
              void refreshTunnels();
            }}
          >
            Tunnels {tunnels.filter((t) => t.active).length}/{connection.ssh.tunnels.length}
          </button>
        )}
        <button
          className={"small" + (showFiles ? " toggled" : "")}
          disabled={status !== "connected"}
          onClick={() => setShowFiles((s) => !s)}
        >
          Files
        </button>
      </div>
      {tunnelsOpen && status === "connected" && (
        <div className="popover">
          {tunnels.map((t) => (
            <div className="item" key={t.id}>
              <input type="checkbox" checked={t.active} onChange={() => toggleTunnel(t)} />
              <div className="grow">
                <div className="mono">{t.description ?? t.label}</div>
                {t.error && <div className="error-text">{t.error}</div>}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="session-body">
        <div className="terminal-host" ref={hostRef} onMouseDown={() => setTunnelsOpen(false)} />
        {showFiles && status === "connected" && <SftpPanel sessionId={sessionId} notify={notify} />}
      </div>
    </>
  );
}
