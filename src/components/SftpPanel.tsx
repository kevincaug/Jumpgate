import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm, open, save } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "../lib/api";
import type { DirEntry } from "../lib/types";
import { ContextMenu, type MenuState } from "./ContextMenu";
import { TextPrompt } from "./TextPrompt";

interface Transfer {
  id: number;
  name: string;
  direction: "up" | "down";
  done: number;
  total: number;
  state: "running" | "done" | "error";
  error?: string;
}

const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);
const parent = (p: string) => {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  return i <= 0 ? "/" : t.slice(0, i);
};
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

let transferSeq = 0;

export function SftpPanel({ sessionId, notify }: { sessionId: string; notify: (m: string, err?: boolean) => void }) {
  const [path, setPath] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<{ kind: "mkdir" } | { kind: "rename"; entry: DirEntry } | null>(null);
  const [dropping, setDropping] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const pathRef = useRef(path);
  pathRef.current = path;

  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      setError(null);
      try {
        const list = await api.sftpList(sessionId, p);
        setEntries(list);
        setPath(p);
        setPathInput(p);
        setSelected(null);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    api.sftpHome(sessionId).then(load, (e) => {
      setError(errorText(e));
      setLoading(false);
    });
  }, [sessionId, load]);

  const track = (t: Transfer) => setTransfers((all) => [t, ...all.filter((x) => x.state === "running" || x.id > t.id - 20)]);
  const patch = (id: number, p: Partial<Transfer>) => setTransfers((all) => all.map((t) => (t.id === id ? { ...t, ...p } : t)));

  const upload = useCallback(
    async (localPaths: string[]) => {
      const dir = pathRef.current;
      for (const local of localPaths) {
        const id = ++transferSeq;
        const name = baseName(local);
        track({ id, name, direction: "up", done: 0, total: 0, state: "running" });
        try {
          await api.sftpUpload(sessionId, local, join(dir, name), (p) => patch(id, p));
          patch(id, { state: "done" });
        } catch (e) {
          patch(id, { state: "error", error: errorText(e) });
        }
      }
      if (pathRef.current === dir) void load(dir);
    },
    [sessionId, load],
  );

  const download = async (entry: DirEntry) => {
    if (entry.kind === "dir") {
      notify("Downloading whole folders is not supported yet.", true);
      return;
    }
    const local = await save({ defaultPath: entry.name, title: "Save file as" });
    if (!local) return;
    const id = ++transferSeq;
    track({ id, name: entry.name, direction: "down", done: 0, total: entry.size, state: "running" });
    try {
      await api.sftpDownload(sessionId, entry.path, local, (p) => patch(id, p));
      patch(id, { state: "done" });
    } catch (e) {
      patch(id, { state: "error", error: errorText(e) });
    }
  };

  const remove = async (entry: DirEntry) => {
    const what = entry.kind === "dir" ? `the folder "${entry.name}" and everything in it` : `"${entry.name}"`;
    if (!(await confirm(`Delete ${what}?`, { title: "Delete", kind: "warning" }))) return;
    try {
      await api.sftpRemove(sessionId, entry.path);
    } catch (e) {
      notify(errorText(e), true);
    }
    void load(path);
  };

  // Files dropped from the desktop onto the panel are uploaded.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const inside = (pos: { x: number; y: number }) => {
      const r = panelRef.current?.getBoundingClientRect();
      if (!r) return false;
      const x = pos.x / window.devicePixelRatio;
      const y = pos.y / window.devicePixelRatio;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        const p = ev.payload;
        if (p.type === "over") setDropping(inside(p.position));
        else if (p.type === "drop") {
          setDropping(false);
          if (inside(p.position) && p.paths.length) void upload(p.paths);
        } else setDropping(false);
      })
      .then((fn) => (unlisten = fn))
      .catch(() => {});
    return () => unlisten?.();
  }, [upload]);

  const entryMenu = (e: React.MouseEvent, entry: DirEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(entry.path);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...(entry.kind === "dir" ? [{ label: "Open", onClick: () => void load(entry.path) }] : []),
        { label: "Download…", onClick: () => void download(entry), disabled: entry.kind === "dir" },
        { label: "Rename…", onClick: () => setDialog({ kind: "rename", entry }) },
        "separator",
        { label: "Delete…", danger: true, onClick: () => void remove(entry) },
      ],
    });
  };

  return (
    <div className={"sftp" + (dropping ? " sftp-drop" : "")} ref={panelRef}>
      <div className="sftp-bar">
        <button className="small" title="Up" onClick={() => load(parent(path))} disabled={path === "/"}>
          ↑
        </button>
        <form style={{ display: "contents" }} onSubmit={(e) => (e.preventDefault(), void load(pathInput))}>
          <input type="text" value={pathInput} onChange={(e) => setPathInput(e.target.value)} spellCheck={false} />
        </form>
        <button className="small" title="Refresh" onClick={() => load(path)}>
          ⟳
        </button>
      </div>
      <div className="sftp-bar">
        <button
          className="small"
          onClick={async () => {
            const picked = await open({ multiple: true, title: "Upload files" });
            if (picked) void upload(Array.isArray(picked) ? picked : [picked]);
          }}
        >
          Upload…
        </button>
        <button className="small" onClick={() => setDialog({ kind: "mkdir" })}>
          New folder
        </button>
        <span className="hint" style={{ marginLeft: "auto", alignSelf: "center" }}>
          {loading ? "Loading…" : `${entries.length} items`}
        </span>
      </div>
      <div className="sftp-list">
        {error ? (
          <div className="error-text" style={{ padding: 10 }}>
            {error}
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th style={{ textAlign: "right" }}>Size</th>
                <th>Modified</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr
                  key={e.path}
                  className={"entry" + (selected === e.path ? " selected" : "")}
                  onClick={() => setSelected(e.path)}
                  onDoubleClick={() => (e.kind === "dir" ? void load(e.path) : void download(e))}
                  onContextMenu={(ev) => entryMenu(ev, e)}
                  title={e.name}
                >
                  <td>
                    {e.kind === "dir" ? "📁 " : e.kind === "symlink" ? "↪ " : ""}
                    {e.name}
                  </td>
                  <td className="num">{e.kind === "dir" ? "" : formatSize(e.size)}</td>
                  <td className="num">{e.modified ? new Date(e.modified * 1000).toLocaleString() : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {transfers.length > 0 && (
        <div className="transfers">
          {transfers.map((t) => (
            <div className="transfer" key={t.id}>
              <span>
                {t.direction === "up" ? "↑" : "↓"} {t.name}
              </span>
              <span className={t.state === "error" ? "error-text" : "hint"}>
                {t.state === "error" ? "failed" : t.state === "done" ? "done" : t.total ? `${Math.floor((t.done / t.total) * 100)}%` : formatSize(t.done)}
              </span>
              {t.state === "running" && (
                <div className="progress">
                  <div style={{ width: `${t.total ? (t.done / t.total) * 100 : 0}%` }} />
                </div>
              )}
              {t.error && <span className="error-text" style={{ gridColumn: "1 / -1" }}>{t.error}</span>}
            </div>
          ))}
        </div>
      )}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      {dialog?.kind === "mkdir" && (
        <TextPrompt
          title="New folder"
          label="Name"
          confirmLabel="Create"
          onCancel={() => setDialog(null)}
          onSubmit={async (name) => {
            setDialog(null);
            try {
              await api.sftpMkdir(sessionId, join(path, name));
            } catch (e) {
              notify(errorText(e), true);
            }
            void load(path);
          }}
        />
      )}
      {dialog?.kind === "rename" && (
        <TextPrompt
          title="Rename"
          label="New name"
          initial={dialog.entry.name}
          confirmLabel="Rename"
          onCancel={() => setDialog(null)}
          onSubmit={async (name) => {
            const entry = dialog.entry;
            setDialog(null);
            try {
              await api.sftpRename(sessionId, entry.path, join(parent(entry.path), name));
            } catch (e) {
              notify(errorText(e), true);
            }
            void load(path);
          }}
        />
      )}
    </div>
  );
}
