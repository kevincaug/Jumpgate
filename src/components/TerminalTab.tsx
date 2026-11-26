import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, errorText } from "../lib/api";
import { AppearanceContext } from "../lib/appearance";
import { activeScheme, fontStack } from "../lib/settings";
import { xtermTheme } from "../lib/terminalSchemes";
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
  const { theme, terminal: look } = useContext(AppearanceContext);
  const scheme = activeScheme(look, theme);
  const fontSize = connection.ssh.fontSize ?? look.fontSize;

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
      fontFamily: fontStack(look),
      fontSize,
      lineHeight: look.lineHeight,
      cursorStyle: look.cursorStyle,
      cursorBlink: look.cursorBlink,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: xtermTheme(scheme),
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

  // Follow the app theme and the terminal settings, live.
  const fonts = fontStack(look);
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = xtermTheme(scheme);
    term.options.cursorStyle = look.cursorStyle;
    term.options.cursorBlink = look.cursorBlink;
    if (term.options.fontFamily !== fonts || term.options.fontSize !== fontSize || term.options.lineHeight !== look.lineHeight) {
      term.options.fontFamily = fonts;
      term.options.fontSize = fontSize;
      term.options.lineHeight = look.lineHeight;
      // Cell size changed: refit (sends the new size to the server).
      requestAnimationFrame(() => {
        try {
          fitRef.current?.fit();
        } catch {
          /* hidden */
        }
      });
    }
  }, [scheme, fonts, fontSize, look.lineHeight, look.cursorStyle, look.cursorBlink]);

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
        <div
          className="terminal-host"
          ref={hostRef}
          style={{ background: scheme.colors.background }}
          onMouseDown={() => setTunnelsOpen(false)}
        />
        {showFiles && status === "connected" && <SftpPanel sessionId={sessionId} notify={notify} />}
      </div>
    </>
  );
}
