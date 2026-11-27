import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText, type Progress, type TransferReport } from "../lib/api";
import { ask, pick, pickSave } from "../lib/dialogs";
import {
  baseName,
  clickSelection,
  formatSize,
  localJoin,
  progressText,
  remoteJoin as join,
  remoteParent as parent,
  replaceQuestion,
  reportText,
  safeLocalName,
  suggestedFileName,
} from "../lib/files";
import { newId, type DirEntry } from "../lib/types";
import { ContextMenu, type MenuItem, type MenuState } from "./ContextMenu";
import { TextPrompt } from "./TextPrompt";

interface Transfer {
  id: string;
  name: string;
  direction: "up" | "down";
  /** A folder (known up front for downloads, from the first progress for uploads). */
  folder: boolean;
  /** Where the copy goes. */
  target: string;
  progress: Progress | null;
  state: "running" | "done" | "error" | "cancelled";
  error?: string;
  report?: TransferReport;
}

const MAX_FINISHED = 20;
const isWindows = navigator.userAgent.includes("Windows");

const askReplace = (names: string[], where: string) =>
  ask(replaceQuestion(names, where), { title: "Replace?", kind: "warning", okLabel: "Replace", cancelLabel: "Cancel" });

export function SftpPanel({ sessionId, notify }: { sessionId: string; notify: (m: string, err?: boolean) => void }) {
  const [path, setPath] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const anchor = useRef<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [details, setDetails] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<{ kind: "mkdir" } | { kind: "rename"; entry: DirEntry } | null>(null);
  /** While dragging files from the desktop: the folder they would land in. */
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pathRef = useRef(path);
  pathRef.current = path;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      setError(null);
      try {
        const list = await api.sftpList(sessionId, p);
        setEntries(list);
        setPath(p);
        setPathInput(p);
        setSelected([]);
        anchor.current = null;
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

  const patch = (id: string, p: Partial<Transfer>) => setTransfers((all) => all.map((t) => (t.id === id ? { ...t, ...p } : t)));

  /** Runs one transfer, shown in the list until cleared. */
  const run = async (t: Omit<Transfer, "id" | "progress" | "state">, start: (id: string, onProgress: (p: Progress) => void) => Promise<TransferReport>) => {
    const id = newId();
    setTransfers((all) => {
      const finished = all.filter((x) => x.state !== "running");
      const keep = new Set(finished.slice(0, MAX_FINISHED - 1).map((x) => x.id));
      return [{ ...t, id, progress: null, state: "running" }, ...all.filter((x) => x.state === "running" || keep.has(x.id))];
    });
    try {
      const report = await start(id, (p) =>
        setTransfers((all) => all.map((x) => (x.id === id ? { ...x, progress: p, folder: x.folder || p.scanning } : x))),
      );
      patch(id, { state: "done", report });
    } catch (e) {
      const text = errorText(e);
      patch(id, text === "cancelled" ? { state: "cancelled" } : { state: "error", error: text });
    }
  };

  /** Uploads files and folders into `dir` (the folder shown, unless dropped on another). */
  const upload = useCallback(
    async (localPaths: string[], dir: string = pathRef.current) => {
      if (localPaths.length === 0) return;
      try {
        const there = dir === pathRef.current ? entriesRef.current : await api.sftpList(sessionId, dir);
        const clashes = localPaths.map(baseName).filter((n) => there.some((e) => e.name === n));
        if (clashes.length && !(await askReplace(clashes, dir))) return;
      } catch (e) {
        notify(errorText(e), true);
        return;
      }
      for (const local of localPaths) {
        const name = baseName(local);
        const remote = join(dir, name);
        await run({ name, direction: "up", folder: false, target: remote }, (id, onProgress) =>
          api.sftpUpload(sessionId, id, local, remote, onProgress),
        );
      }
      if (pathRef.current === dir || parent(dir) === pathRef.current) void load(pathRef.current);
    },
    [sessionId, load, notify],
  );

  /** Downloads one file to a place picked in a save dialog. */
  const downloadFile = async (entry: DirEntry) => {
    // The name comes from the server: suggest one that is a plain file name here.
    const local = await pickSave({ defaultPath: suggestedFileName(entry.name, isWindows), title: "Save file as" });
    if (!local) return;
    await run({ name: entry.name, direction: "down", folder: false, target: local }, (id, onProgress) =>
      api.sftpDownload(sessionId, id, entry.path, local, onProgress),
    );
  };

  /** Downloads folders and/or several items into a folder picked in a dialog. */
  const downloadTo = async (all: DirEntry[]) => {
    // Names come from the server; one like "..\\x" on Windows would land elsewhere.
    const refused = all.filter((e) => !safeLocalName(e.name, isWindows));
    if (refused.length) {
      notify(`Not downloaded: ${refused.map((e) => `“${e.name}”`).join(", ")}. That name can't be used for a file on this computer.`, true);
    }
    const items = all.filter((e) => safeLocalName(e.name, isWindows));
    if (items.length === 0) return;
    const dest = await pick({
      directory: true,
      multiple: false,
      title: items.length === 1 ? `Download “${items[0].name}” to` : `Download ${items.length} items to`,
    });
    if (typeof dest !== "string") return;
    const targets = items.map((e) => ({ e, local: localJoin(dest, e.name) }));
    const exists = await Promise.all(targets.map((t) => api.localPathExists(t.local).catch(() => false)));
    const clashes = targets.filter((_, i) => exists[i]).map((t) => t.e.name);
    if (clashes.length && !(await askReplace(clashes, dest))) return;
    for (const { e, local } of targets) {
      await run({ name: e.name, direction: "down", folder: e.kind === "dir", target: local }, (id, onProgress) =>
        api.sftpDownload(sessionId, id, e.path, local, onProgress),
      );
    }
  };

  const download = (items: DirEntry[]) =>
    items.length === 1 && items[0].kind !== "dir" ? downloadFile(items[0]) : downloadTo(items);

  const remove = async (items: DirEntry[]) => {
    const what =
      items.length > 1
        ? `${items.length} items (folders with everything in them)`
        : items[0].kind === "dir"
          ? `the folder “${items[0].name}” and everything in it`
          : `“${items[0].name}”`;
    if (!(await ask(`Delete ${what}?`, { title: "Delete", kind: "warning", okLabel: "Delete", cancelLabel: "Cancel" }))) return;
    for (const e of items) {
      try {
        await api.sftpRemove(sessionId, e.path);
      } catch (err) {
        notify(errorText(err), true);
      }
    }
    void load(path);
  };

  // Files and folders dropped from the desktop are uploaded: onto a folder
  // row into that folder, anywhere else into the folder shown.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const targetAt = (pos: { x: number; y: number }): string | null => {
      const r = panelRef.current?.getBoundingClientRect();
      if (!r) return null;
      const x = pos.x / window.devicePixelRatio;
      const y = pos.y / window.devicePixelRatio;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
      const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("tr.entry[data-dir]");
      return row && panelRef.current?.contains(row) ? row.dataset.path! : pathRef.current;
    };
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        const p = ev.payload;
        if (p.type === "over") setDropTarget(targetAt(p.position));
        else if (p.type === "drop") {
          setDropTarget(null);
          const dir = targetAt(p.position);
          if (dir && p.paths.length) void upload(p.paths, dir);
        } else setDropTarget(null);
      })
      .then((fn) => (unlisten = fn))
      .catch(() => {});
    return () => unlisten?.();
  }, [upload]);

  const order = entries.map((e) => e.path);
  const onRowClick = (ev: React.MouseEvent, entry: DirEntry) => {
    const toggle = ev.metaKey || ev.ctrlKey;
    setSelected((sel) => clickSelection(order, sel, anchor.current, entry.path, { toggle, range: ev.shiftKey }));
    if (!ev.shiftKey) anchor.current = entry.path;
  };

  const entryMenu = (ev: React.MouseEvent, entry: DirEntry) => {
    ev.preventDefault();
    ev.stopPropagation();
    // Right-clicking outside the selection acts on that item alone.
    const items = selected.includes(entry.path) ? entries.filter((e) => selected.includes(e.path)) : [entry];
    if (!selected.includes(entry.path)) {
      setSelected([entry.path]);
      anchor.current = entry.path;
    }
    const many = items.length > 1;
    const menuItems: MenuItem[] = [
      ...(!many && entry.kind === "dir" ? [{ label: "Open", onClick: () => void load(entry.path) }] : []),
      { label: many ? `Download ${items.length} items…` : "Download…", onClick: () => void download(items) },
      ...(!many ? [{ label: "Rename…", onClick: () => setDialog({ kind: "rename", entry }) }] : []),
      "separator",
      { label: many ? `Delete ${items.length} items…` : "Delete…", danger: true, onClick: () => void remove(items) },
    ];
    setMenu({ x: ev.clientX, y: ev.clientY, items: menuItems });
  };

  const finished = transfers.some((t) => t.state !== "running");
  const selectedEntries = entries.filter((e) => selected.includes(e.path));

  return (
    <div className={"sftp" + (dropTarget === path && dropTarget !== null ? " sftp-drop" : "")} ref={panelRef}>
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
            const picked = await pick({ multiple: true, title: "Upload files" });
            if (picked) void upload(Array.isArray(picked) ? picked : [picked]);
          }}
        >
          Upload files…
        </button>
        <button
          className="small"
          onClick={async () => {
            const picked = await pick({ directory: true, multiple: true, title: "Upload folders" });
            if (picked) void upload(Array.isArray(picked) ? picked : [picked]);
          }}
        >
          Upload folder…
        </button>
        <button
          className="small"
          disabled={selectedEntries.length === 0}
          onClick={() => void download(selectedEntries)}
          title="Download the selected files and folders"
        >
          Download{selectedEntries.length > 1 ? ` (${selectedEntries.length})` : ""}…
        </button>
        <button className="small" onClick={() => setDialog({ kind: "mkdir" })}>
          New folder
        </button>
        <span className="hint" style={{ marginLeft: "auto", alignSelf: "center" }}>
          {loading ? "Loading…" : selected.length > 1 ? `${selected.length} selected` : `${entries.length} items`}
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
                  className={"entry" + (selected.includes(e.path) ? " selected" : "") + (dropTarget === e.path ? " drop-target" : "")}
                  data-path={e.path}
                  data-dir={e.kind === "dir" ? "" : undefined}
                  onClick={(ev) => onRowClick(ev, e)}
                  onDoubleClick={() => (e.kind === "dir" ? void load(e.path) : void downloadFile(e))}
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
        <div className="transfers" aria-label="Transfers">
          {finished && (
            <div className="transfers-head">
              <button className="small ghost" onClick={() => setTransfers((all) => all.filter((t) => t.state === "running"))}>
                Clear finished
              </button>
            </div>
          )}
          {transfers.map((t) => {
            const r = t.report;
            const problems = r ? r.failedCount + r.skipped.length : 0;
            return (
              <div className={"transfer " + t.state} key={t.id} data-transfer={t.name} title={t.target}>
                <span className="name">
                  {t.direction === "up" ? "↑" : "↓"} {t.folder ? "📁 " : ""}
                  {t.name}
                </span>
                <span className={t.state === "error" || (r && r.failedCount) ? "status error-text" : "status hint"}>
                  {t.state === "running"
                    ? progressText(t.progress, t.folder)
                    : t.state === "cancelled"
                      ? "cancelled"
                      : t.state === "error"
                        ? "failed"
                        : reportText(r!, t.folder)}
                </span>
                {t.state === "running" ? (
                  <button className="small ghost icon" aria-label={`Cancel ${t.name}`} title="Cancel" onClick={() => void api.sftpCancel(t.id)}>
                    ×
                  </button>
                ) : problems > 0 ? (
                  <button className="small ghost" onClick={() => setDetails((d) => (d === t.id ? null : t.id))}>
                    {details === t.id ? "Hide" : "Details"}
                  </button>
                ) : (
                  <span />
                )}
                {t.state === "running" && (
                  <>
                    <div className="progress">
                      <div style={{ width: `${t.progress?.total ? (t.progress.done / t.progress.total) * 100 : 0}%` }} />
                    </div>
                    {t.folder && t.progress?.current && <span className="current">{t.progress.current}</span>}
                  </>
                )}
                {t.error && <span className="error-text full">{t.error}</span>}
                {details === t.id && r && (
                  <ul className="transfer-details full">
                    {r.failed.map((f) => (
                      <li key={f.path}>
                        <span className="mono">{f.path}</span>: {f.error}
                      </li>
                    ))}
                    {r.failedCount > r.failed.length && <li>…and {r.failedCount - r.failed.length} more</li>}
                    {r.skipped.map((s) => (
                      <li key={s} className="hint">
                        skipped {s}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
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
