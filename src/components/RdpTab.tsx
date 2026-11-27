import { Channel, invoke } from "@tauri-apps/api/core";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../lib/api";
import { orderedSender } from "../lib/orderedSend";
import { isAdhoc } from "../lib/quickConnect";
import { scancodeFor } from "../lib/scancodes";
import type { Connection } from "../lib/types";
import type { SessionStatus } from "./TerminalTab";

interface Props {
  sessionId: string;
  connection: Connection;
  active: boolean;
  onStatus: (s: SessionStatus) => void;
  onReconnect: () => void;
  notify: (msg: string, error?: boolean) => void;
  tagColor?: string | null;
  /** Shown when the tab has several panes. */
  onClosePane?: () => void;
}

type RdpEvent =
  | { type: "connected" }
  | { type: "desktopSize"; width: number; height: number }
  | { type: "pointer"; mode: "default" | "hidden" }
  | { type: "resizeUnsupported" }
  | { type: "clipboard"; text: string }
  | { type: "closed"; reason: string };

type InputEvent =
  | { t: "move"; x: number; y: number }
  | { t: "button"; button: number; down: boolean }
  | { t: "wheel"; vertical: boolean; units: number }
  | { t: "key"; code: number; down: boolean }
  | { t: "char"; ch: string; down: boolean }
  | { t: "releaseAll" }
  | { t: "resize"; width: number; height: number }
  | { t: "clipboard"; text: string };

/** Each frame's inputs, sent so that they arrive in order (key downs before their ups). */
const rdpInput = orderedSender<InputEvent[]>((sessionId, batches) =>
  invoke("rdp_input", { sessionId, events: batches.flat() }),
);

const MSG_FRAME = 1;
const MSG_POINTER = 2;
/** Windows accepts these desktop scale factors. */
const SCALES = [100, 125, 150, 175, 200, 250, 300];

function scaleFor(dpr: number): number {
  const want = dpr * 100;
  return SCALES.reduce((best, s) => (Math.abs(s - want) < Math.abs(best - want) ? s : best), 100);
}

export function RdpTab({ sessionId, connection, active, onStatus, onReconnect, notify, tagColor, onClosePane }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<SessionStatus>("connecting");
  const [message, setMessage] = useState<string | null>(null);
  const [desktop, setDesktop] = useState<{ width: number; height: number } | null>(null);
  const [fit, setFit] = useState(connection.rdp.resizeMode === "fit");
  const statusRef = useRef(status);
  const queue = useRef<InputEvent[]>([]);
  const flushScheduled = useRef(false);
  const dpr = useRef(window.devicePixelRatio || 1);
  const lastSize = useRef<{ width: number; height: number } | null>(null);
  /** Clipboard text last exchanged with the server (either direction). */
  const lastClip = useRef<string | null>(null);
  const shareClipboard = connection.rdp.clipboard;

  const updateStatus = useCallback(
    (s: SessionStatus) => {
      statusRef.current = s;
      setStatus(s);
      onStatus(s);
    },
    [onStatus],
  );

  /** Inputs are batched and sent once per animation frame. */
  const send = useCallback(
    (ev: InputEvent) => {
      if (statusRef.current !== "connected") return;
      const q = queue.current;
      // Only the latest pointer position matters within a frame.
      if (ev.t === "move" && q.length && q[q.length - 1].t === "move") q[q.length - 1] = ev;
      else q.push(ev);
      if (!flushScheduled.current) {
        flushScheduled.current = true;
        requestAnimationFrame(() => {
          flushScheduled.current = false;
          const events = queue.current.splice(0);
          if (events.length) rdpInput(sessionId, events);
        });
      }
    },
    [sessionId],
  );

  /** Size to request from the server: the tab size in device pixels. */
  const wantedSize = () => {
    const el = containerRef.current!;
    const ratio = dpr.current;
    return {
      width: Math.max(200, Math.floor((el.clientWidth * ratio) / 2) * 2),
      height: Math.max(200, Math.floor(el.clientHeight * ratio)),
    };
  };

  /** Offers the local clipboard text to the server, if it changed. Called
   * when the session gets focus: that is when the user is about to paste. */
  const syncClipboard = useCallback(async () => {
    if (!shareClipboard || statusRef.current !== "connected") return;
    let text: string | null = null;
    try {
      text = await readText();
    } catch {
      return; // empty clipboard or not text (e.g. an image)
    }
    if (text && text !== lastClip.current) {
      lastClip.current = text;
      send({ t: "clipboard", text });
    }
  }, [shareClipboard, send]);

  // Connect once per session id.
  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d", { alpha: false })!;
    const channel = new Channel<ArrayBuffer | RdpEvent>();
    let disposed = false;

    channel.onmessage = (msg) => {
      if (msg instanceof ArrayBuffer) {
        const view = new DataView(msg);
        const kind = view.getUint8(0);
        const a = view.getUint16(1, true);
        const b = view.getUint16(3, true);
        const c = view.getUint16(5, true);
        const d = view.getUint16(7, true);
        if (kind === MSG_FRAME && c > 0 && d > 0) {
          ctx.putImageData(new ImageData(new Uint8ClampedArray(msg, 9, c * d * 4), c, d), a, b);
        } else if (kind === MSG_POINTER) {
          setPointer(canvas, msg, a, b, c, d);
        }
        return;
      }
      switch (msg.type) {
        case "desktopSize":
          canvas.width = msg.width;
          canvas.height = msg.height;
          ctx.fillStyle = "#000";
          ctx.fillRect(0, 0, msg.width, msg.height);
          setDesktop({ width: msg.width, height: msg.height });
          lastSize.current = { width: msg.width, height: msg.height };
          break;
        case "pointer":
          canvas.style.cursor = msg.mode === "hidden" ? "none" : "default";
          break;
        case "resizeUnsupported":
          setFit(true);
          break;
        case "clipboard":
          // Copied on the server: put it on this computer's clipboard.
          lastClip.current = msg.text;
          void writeText(msg.text).catch(() => {});
          break;
        case "closed":
          setMessage(msg.reason);
          updateStatus("closed");
          break;
        case "connected":
          break;
      }
    };

    const size = wantedSize();
    invoke("rdp_open", {
      sessionId,
      connectionId: connection.id,
      width: size.width,
      height: size.height,
      scaleFactor: scaleFor(dpr.current),
      onEvent: channel,
      adhoc: isAdhoc(connection) ? connection : null,
    })
      .then(() => {
        if (disposed) return;
        updateStatus("connected");
        canvas.focus();
        void syncClipboard();
      })
      .catch((e) => {
        if (disposed) return;
        setMessage(errorText(e));
        updateStatus("error");
      });

    return () => {
      disposed = true;
      void invoke("session_close", { sessionId });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Follow the tab size: ask the server to change resolution (debounced).
  useEffect(() => {
    if (connection.rdp.resizeMode !== "resize" || connection.rdp.width) return;
    const el = containerRef.current!;
    let timer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (statusRef.current !== "connected" || el.clientWidth === 0) return;
        const size = wantedSize();
        const last = lastSize.current;
        if (last && Math.abs(last.width - size.width) < 8 && Math.abs(last.height - size.height) < 8) return;
        send({ t: "resize", ...size });
      }, 400);
    });
    ro.observe(el);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [connection.rdp.resizeMode, connection.rdp.width, send]);

  useEffect(() => {
    if (active && status === "connected") canvasRef.current?.focus();
  }, [active, status]);

  // Coming back to the app from another one is the usual "copy there, paste
  // here" moment.
  useEffect(() => {
    if (!active) return;
    const onFocus = () => void syncClipboard();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, syncClipboard]);

  // ------------------------------------------------------------ input
  const toRemote = (e: React.MouseEvent | React.WheelEvent) => {
    const canvas = canvasRef.current!;
    const r = canvas.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * canvas.width);
    const y = Math.round(((e.clientY - r.top) / r.height) * canvas.height);
    return { x: Math.max(0, Math.min(canvas.width - 1, x)), y: Math.max(0, Math.min(canvas.height - 1, y)) };
  };

  const wheelAcc = useRef(0);
  const onWheel = (e: React.WheelEvent) => {
    send({ t: "move", ...toRemote(e) });
    const vertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
    const delta = vertical ? e.deltaY : e.deltaX;
    // One notch is 120 units; pixel deltas are ~100 px per notch.
    const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1.2;
    wheelAcc.current += -delta * scale;
    const units = Math.trunc(wheelAcc.current);
    if (units !== 0) {
      wheelAcc.current -= units;
      const clamped = Math.max(-255, Math.min(255, units));
      send({ t: "wheel", vertical, units: vertical ? clamped : -clamped });
    }
  };

  const onKey = (e: React.KeyboardEvent, down: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    const code = scancodeFor(e.code);
    if (code !== undefined) send({ t: "key", code, down });
    else if (e.key.length === 1) send({ t: "char", ch: e.key, down });
  };

  const fixed = connection.rdp.resizeMode === "fixed" && !fit;
  const ratio = dpr.current;
  const canvasStyle: React.CSSProperties = fit
    ? { width: "100%", height: "100%", objectFit: "contain" }
    : desktop
      ? { width: desktop.width / ratio, height: desktop.height / ratio }
      : { width: "100%", height: "100%" };

  return (
    <>
      <div className="session-toolbar" style={tagColor ? { boxShadow: `inset 4px 0 0 ${tagColor}` } : undefined}>
        <span className={"status-dot " + status} />
        <span className="info">
          {status === "connecting" ? "Connecting to " : ""}
          {connection.host}
          {desktop ? ` — ${desktop.width}×${desktop.height}` : ""}
          {status === "closed" ? " — disconnected" : ""}
          {(status === "error" || status === "closed") && message ? ` (${message})` : ""}
        </span>
        <span className="spacer" />
        {(status === "closed" || status === "error") && (
          <button className="small primary" onClick={onReconnect}>
            Reconnect
          </button>
        )}
        <button
          className={"small" + (fit ? " toggled" : "")}
          title="Scale the remote screen to fit the tab"
          onClick={() => setFit((f) => !f)}
        >
          Fit
        </button>
        <button
          className="small"
          title="Send Ctrl+Alt+Del"
          disabled={status !== "connected"}
          onClick={() => {
            for (const code of [0x1d, 0x38, 0xe053]) send({ t: "key", code, down: true });
            for (const code of [0xe053, 0x38, 0x1d]) send({ t: "key", code, down: false });
            canvasRef.current?.focus();
          }}
        >
          Ctrl+Alt+Del
        </button>
        {onClosePane && (
          <button className="small ghost" title="Close this pane" aria-label="Close pane" onClick={onClosePane}>
            ×
          </button>
        )}
      </div>
      <div
        ref={containerRef}
        className="rdp-host"
        style={{ overflow: fixed ? "auto" : "hidden" }}
      >
        <canvas
          ref={canvasRef}
          className="rdp-canvas"
          tabIndex={0}
          style={canvasStyle}
          onContextMenu={(e) => e.preventDefault()}
          onMouseMove={(e) => send({ t: "move", ...toRemote(e) })}
          onMouseDown={(e) => {
            canvasRef.current?.focus();
            send({ t: "move", ...toRemote(e) });
            send({ t: "button", button: e.button, down: true });
          }}
          onMouseUp={(e) => {
            send({ t: "move", ...toRemote(e) });
            send({ t: "button", button: e.button, down: false });
          }}
          onWheel={onWheel}
          onKeyDown={(e) => onKey(e, true)}
          onKeyUp={(e) => onKey(e, false)}
          onFocus={() => void syncClipboard()}
          onBlur={() => send({ t: "releaseAll" })}
        />
        {status !== "connected" && (
          <div className="rdp-overlay">
            <div className="card">
              {status === "connecting" ? (
                <>Connecting to {connection.name || connection.host}…</>
              ) : (
                <>
                  <div style={{ marginBottom: 10 }}>{status === "error" ? "Could not connect" : "Disconnected"}</div>
                  {message && <div className="error-text" style={{ marginBottom: 12 }}>{message}</div>}
                  <button className="primary" onClick={onReconnect}>
                    Reconnect
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );

  function setPointer(canvas: HTMLCanvasElement, msg: ArrayBuffer, w: number, h: number, hx: number, hy: number) {
    if (w === 0 || h === 0) {
      canvas.style.cursor = "none";
      return;
    }
    try {
      // Pointer images arrive in device pixels; draw them at CSS size.
      const r = dpr.current;
      const src = document.createElement("canvas");
      src.width = w;
      src.height = h;
      src.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(msg.slice(9, 9 + w * h * 4)), w, h), 0, 0);
      let url = src.toDataURL();
      let [ox, oy] = [hx, hy];
      if (r > 1) {
        const dst = document.createElement("canvas");
        dst.width = Math.max(1, Math.round(w / r));
        dst.height = Math.max(1, Math.round(h / r));
        dst.getContext("2d")!.drawImage(src, 0, 0, dst.width, dst.height);
        url = dst.toDataURL();
        ox = Math.round(hx / r);
        oy = Math.round(hy / r);
      }
      canvas.style.cursor = `url(${url}) ${ox} ${oy}, default`;
    } catch (e) {
      notify(`Pointer image: ${errorText(e)}`, true);
    }
  }
}
