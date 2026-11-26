import { save } from "@tauri-apps/plugin-dialog";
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
import { activeScheme, fontStack, schemeById } from "../lib/settings";
import { isAdhoc } from "../lib/quickConnect";
import { xtermTheme } from "../lib/terminalSchemes";
import type { Snippet } from "../lib/types";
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
  /** Colour tag of the connection, shown on the toolbar. */
  tagColor?: string | null;
  /** Shown when the tab has several panes. */
  onClosePane?: () => void;
  /** Typed input goes here instead of only this session (typing into all panes). */
  onInput?: (data: string) => void;
  broadcasting?: boolean;
  snippets?: Snippet[];
  onManageSnippets?: () => void;
}

/** Local time as 2026-11-26_14-05-09, for file names. */
function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._@-]+/g, "_").replace(/^_+|_+$/g, "") || "session";



const isMac = navigator.platform.toUpperCase().includes("MAC");

export function TerminalTab(props: Props) {
  const { sessionId, connection, active, onStatus, onReconnect, notify, tagColor, broadcasting, snippets = [], onManageSnippets, onClosePane } = props;
  const onInputRef = useRef(props.onInput);
  onInputRef.current = props.onInput;
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [status, setStatus] = useState<SessionStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [tunnelsOpen, setTunnelsOpen] = useState(false);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [recording, setRecording] = useState<string | null>(null);
  const [tunnels, setTunnels] = useState<TunnelStatus[]>([]);
  const statusRef = useRef(status);
  const { theme, terminal: look } = useContext(AppearanceContext);
  const scheme = connection.ssh.scheme ? schemeById(look, connection.ssh.scheme) : activeScheme(look, theme);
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
      if (onInputRef.current) onInputRef.current(data);
      else if (statusRef.current === "connected") void api.sshInput(sessionId, data).catch(() => {});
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
        isAdhoc(connection) ? connection : undefined,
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
      void api.sessionLogStop(sessionId).catch(() => {});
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

  // With a log folder set, sessions record from the moment they connect.
  // (Sessions already open when the folder is set are left alone.)
  const logDirRef = useRef(look.logDir);
  logDirRef.current = look.logDir;
  useEffect(() => {
    const logDir = logDirRef.current;
    if (status !== "connected" || !logDir || recording) return;
    const sep = logDir.includes("\\") && !logDir.includes("/") ? "\\" : "/";
    const path = `${logDir.replace(/[\\/]+$/, "")}${sep}${safeName(connection.name || connection.host)}-${stamp()}.log`;
    void startRecording(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  async function startRecording(path: string) {
    const header = `# ${connection.name || connection.host} (${connection.username ? connection.username + "@" : ""}${connection.host}) — recorded ${new Date().toLocaleString()}`;
    try {
      await api.sessionLogStart(sessionId, path, header);
      setRecording(path);
    } catch (e) {
      notify(`Could not record the session: ${errorText(e)}`, true);
    }
  }

  const toggleRecording = async () => {
    if (recording) {
      await api.sessionLogStop(sessionId).catch(() => {});
      notify(`Session saved to ${recording}`);
      setRecording(null);
      return;
    }
    const path = await save({
      title: "Record this session to",
      defaultPath: `${safeName(connection.name || connection.host)}-${stamp()}.log`,
      filters: [{ name: "Log", extensions: ["log", "txt"] }],
    });
    if (path) await startRecording(path);
  };

  const sendSnippet = (s: Snippet) => {
    const text = s.text.replace(/\r?\n/g, "\r") + (s.run ? "\r" : "");
    if (onInputRef.current) onInputRef.current(text);
    else void api.sshInput(sessionId, text).catch(() => {});
    setSnippetsOpen(false);
    termRef.current?.focus();
  };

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
      <div className="session-toolbar" style={tagColor ? { boxShadow: `inset 4px 0 0 ${tagColor}` } : undefined}>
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
        {broadcasting && <span className="broadcast-badge">Typing into all panes</span>}
        <button
          className={"small" + (recording ? " recording" : "")}
          disabled={status !== "connected" && !recording}
          title={recording ? `Recording to ${recording}. Click to stop.` : "Record the output of this session to a file"}
          onClick={toggleRecording}
        >
          {recording ? "■ Stop recording" : "● Record"}
        </button>
        <button
          className={"small" + (snippetsOpen ? " toggled" : "")}
          disabled={status !== "connected"}
          onClick={() => {
            setSnippetsOpen((o) => !o);
            setTunnelsOpen(false);
          }}
        >
          Snippets
        </button>
        {hasTunnels && (
          <button
            className={"small" + (tunnelsOpen ? " toggled" : "")}
            disabled={status !== "connected"}
            onClick={() => {
              setTunnelsOpen((o) => !o);
              setSnippetsOpen(false);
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
        {onClosePane && (
          <button className="small ghost" title="Close this pane" aria-label="Close pane" onClick={onClosePane}>
            ×
          </button>
        )}
      </div>
      {snippetsOpen && status === "connected" && (
        <div className="popover snippets-popover">
          {snippets.length === 0 && <div className="hint" style={{ padding: 4 }}>No snippets yet.</div>}
          {snippets.map((s) => (
            <button key={s.id} className="snippet-item" title={s.text} onClick={() => sendSnippet(s)}>
              <span className="label">{s.name}</span>
              <span className="sub mono">{s.text.split("\n")[0]}</span>
            </button>
          ))}
          {onManageSnippets && (
            <button
              className="small ghost"
              style={{ marginTop: 4 }}
              onClick={() => {
                setSnippetsOpen(false);
                onManageSnippets();
              }}
            >
              Manage snippets…
            </button>
          )}
        </div>
      )}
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
          onMouseDown={() => {
            setTunnelsOpen(false);
            setSnippetsOpen(false);
          }}
        />
        {showFiles && status === "connected" && <SftpPanel sessionId={sessionId} notify={notify} />}
      </div>
    </>
  );
}
