import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm } from "@tauri-apps/plugin-dialog";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CommandPalette, type PaletteCommand } from "./components/CommandPalette";
import { ConnectionEditor } from "./components/ConnectionEditor";
import { ContextMenu, type MenuItem, type MenuState } from "./components/ContextMenu";
import { CredentialsDialog } from "./components/CredentialsDialog";
import { FolderDialog } from "./components/FolderDialog";
import { ExportDialog } from "./components/ExportDialog";
import { ImportDialog } from "./components/ImportDialog";
import { PromptDialog } from "./components/PromptDialog";
import { RdpTab } from "./components/RdpTab";
import { SettingsDialog } from "./components/SettingsDialog";
import { Sidebar, type TreeActions } from "./components/Sidebar";
import { SnippetsDialog } from "./components/SnippetsDialog";
import { TerminalTab, type SessionStatus } from "./components/TerminalTab";
import { UpdateDialog } from "./components/UpdateDialog";
import { VaultDialog } from "./components/VaultDialog";
import { api, errorText, type AppInfo } from "./lib/api";
import { AppearanceContext } from "./lib/appearance";
import { exportCounts } from "./lib/exportFile";
import {
  computeLayout,
  equalize,
  equalizeAll,
  moveDivider,
  neighbour,
  pane as leaf,
  removePane,
  renamePane,
  splitPane,
  type Direction,
  type Divider,
  type Layout,
  type Side,
} from "./lib/layout";
import { adhocConnection, isAdhoc, type QuickTarget } from "./lib/quickConnect";
import { allSchemes, DEFAULT_SETTINGS, normalizeSettings, pushRecent, type AppSettings } from "./lib/settings";
import { applyThemeMode, cachedThemeMode, useEffectiveTheme } from "./lib/theme";
import { CHECK_INTERVAL_MS, checkFailed, checkFinished, checkStarted, FIRST_CHECK_DELAY_MS, type UpdateStatus } from "./lib/updates";
import { credentialsUsedBy, deleteConnection, deleteFolder, effectiveColor, moveItem, upsert } from "./lib/tree";
import {
  newConnection,
  newId,
  type Connection,
  type Credential,
  type Document,
  type Folder,
  type PromptRequest,
  type Snippet,
  type VaultStatus,
} from "./lib/types";

/** One session shown in a tab. */
interface Pane {
  sessionId: string;
  connectionId: string;
  /** Quick-connect connection (not in the document). */
  adhoc?: Connection;
  status: SessionStatus;
}

/** A tab holds one or more panes, arranged by `layout` (split tree of session ids). */
interface Tab {
  id: string;
  panes: Pane[];
  layout: Layout;
  activePane: string;
  /** Keystrokes typed in one terminal pane go to all of them. */
  broadcast: boolean;
}

interface Toast {
  id: number;
  text: string;
  error: boolean;
}

type Dialog =
  | { kind: "connection"; connection: Connection; isNew: boolean }
  | { kind: "credentials" }
  | { kind: "import" }
  | { kind: "export"; folder: Folder | null }
  | { kind: "settings" }
  | { kind: "snippets" }
  | { kind: "vault"; reason?: string; then?: () => void }
  | { kind: "folder"; folder: Folder; isNew: boolean };

type Palette = { mode: "open" } | { mode: "split"; tabId: string; direction: Direction };

const EMPTY_DOC: Document = { version: 1, folders: [], connections: [], credentials: [], snippets: [] };
const isMac = navigator.platform.toUpperCase().includes("MAC");
const MOD = isMac ? "⌘" : "Ctrl+Shift+";
const MAX_PANES = 6;
/** Panes can't be dragged smaller than this. */
const MIN_PANE_PX = 80;

/** Split and pane-focus shortcuts: iTerm2's on macOS, Windows Terminal's elsewhere. */
const SHORTCUTS = isMac
  ? { splitRight: "⌘D", splitDown: "⇧⌘D", focus: "⌥⌘ + arrow keys", closePane: "⌘W" }
  : { splitRight: "Alt+Shift+=", splitDown: "Alt+Shift+-", focus: "Alt + arrow keys", closePane: "Ctrl+Shift+W" };

const ARROWS: Record<string, Side> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

/** Which pane shortcut a key press is, if any. */
function paneShortcut(e: KeyboardEvent): { split: Direction } | { focus: Side } | null {
  if (isMac) {
    if (!e.metaKey || e.ctrlKey) return null;
    if (e.code === "KeyD" && !e.altKey) return { split: e.shiftKey ? "column" : "row" };
    if (e.altKey && !e.shiftKey && ARROWS[e.key]) return { focus: ARROWS[e.key] };
    return null;
  }
  if (!e.altKey || e.ctrlKey || e.metaKey) return null;
  if (e.shiftKey && e.code === "Equal") return { split: "row" };
  if (e.shiftKey && e.code === "Minus") return { split: "column" };
  if (!e.shiftKey && ARROWS[e.key]) return { focus: ARROWS[e.key] };
  return null;
}
let toastSeq = 0;

export default function App() {
  const [doc, setDoc] = useState<Document>(EMPTY_DOC);
  const docRef = useRef(doc);
  const [vault, setVault] = useState<VaultStatus>({ exists: false, unlocked: false, remembered: false });
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [dialogs, setDialogs] = useState<Dialog[]>([]);
  const [palette, setPalette] = useState<Palette | null>(null);
  const [prompts, setPrompts] = useState<PromptRequest[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [sidebarWidth, setSidebarWidth] = useState(() => Number(localStorage.getItem("jumpgate.sidebarWidth")) || 280);
  const [settings, setSettings] = useState<AppSettings>(() => ({ ...DEFAULT_SETTINGS, theme: cachedThemeMode() }));
  const theme = useEffectiveTheme(settings.theme);
  const [update, setUpdate] = useState<UpdateStatus>({ state: "idle" });
  const [showUpdate, setShowUpdate] = useState(false);
  const appearance = useMemo(() => ({ theme, terminal: settings.terminal }), [theme, settings.terminal]);

  const notify = useCallback((text: string, error = false) => {
    const id = ++toastSeq;
    setToasts((t) => [...t, { id, text, error }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), error ? 8000 : 4000);
  }, []);

  const pushDialog = (d: Dialog) => setDialogs((all) => [...all, d]);
  const popDialog = () => setDialogs((all) => all.slice(0, -1));

  // ------------------------------------------------------------ startup
  useEffect(() => {
    (async () => {
      try {
        const [d, v, i, st] = await Promise.all([api.docLoad(), api.vaultStatus(), api.appInfo(), invoke<unknown>("settings_get")]);
        const loaded = normalizeSettings(st);
        setSettings(loaded);
        applyThemeMode(loaded.theme);
        docRef.current = d;
        setDoc(d);
        setVault(v);
        setInfo(i);
        if (v.exists && !v.unlocked) pushDialog({ kind: "vault" });
      } catch (e) {
        notify(`Could not load your connections: ${errorText(e)}`, true);
      }
    })();
    const unPrompt = listen<PromptRequest>("prompt", (e) => setPrompts((p) => [...p, e.payload]));
    const unCancel = listen<string>("prompt-cancelled", (e) => setPrompts((p) => p.filter((x) => x.id !== e.payload)));
    const unNotify = listen<{ text: string; error?: boolean }>("notify", (e) => notify(e.payload.text, !!e.payload.error));
    // The backend changed the document (e.g. saved a login): show it.
    const unDoc = listen<Document>("doc-changed", (e) => {
      docRef.current = e.payload;
      setDoc(e.payload);
    });
    return () => {
      void unDoc.then((f) => f());
      void unPrompt.then((f) => f());
      void unCancel.then((f) => f());
      void unNotify.then((f) => f());
    };
  }, [notify]);

  const updateDoc = useCallback(
    async (fn: (d: Document) => Document) => {
      const next = fn(docRef.current);
      docRef.current = next;
      setDoc(next);
      try {
        await api.docSave(next);
      } catch (e) {
        notify(`Saving failed: ${errorText(e)}`, true);
        throw e;
      }
    },
    [notify],
  );

  /** Changes settings, applies the theme and saves. */
  const updateSettings = useCallback(
    (fn: (s: AppSettings) => AppSettings) => {
      setSettings((prev) => {
        const next = fn(prev);
        if (next.theme !== prev.theme) applyThemeMode(next.theme);
        invoke("settings_set", { settings: next }).catch((e) => notify(`Could not save settings: ${errorText(e)}`, true));
        return next;
      });
    },
    [notify],
  );

  // ------------------------------------------------------------ updates
  /** Asks the update server for a newer version. Failures only show in Settings › Updates. */
  const checkForUpdates = useCallback(async () => {
    setUpdate(checkStarted);
    try {
      const info = await api.updateCheck();
      setUpdate((u) => checkFinished(u, info, Date.now()));
    } catch (e) {
      setUpdate((u) => checkFailed(u, errorText(e), Date.now()));
    }
  }, []);

  // The offer went away (the server has nothing newer any more): close the dialog.
  useEffect(() => {
    if (!update.info) setShowUpdate(false);
  }, [update.info]);

  useEffect(() => {
    if (!settings.updates.autoCheck) return;
    const first = setTimeout(() => void checkForUpdates(), FIRST_CHECK_DELAY_MS);
    const daily = setInterval(() => void checkForUpdates(), CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(daily);
    };
  }, [settings.updates.autoCheck, checkForUpdates]);

  // ------------------------------------------------------------ tabs and panes
  const connOf = useCallback((p: Pane) => p.adhoc ?? doc.connections.find((c) => c.id === p.connectionId), [doc]);

  const newPane = (c: Connection): Pane => ({
    sessionId: newId(),
    connectionId: c.id,
    adhoc: isAdhoc(c) ? c : undefined,
    status: "connecting",
  });

  const remember = useCallback(
    (c: Connection) => {
      if (!isAdhoc(c)) updateSettings((s) => ({ ...s, recent: pushRecent(s.recent, c.id) }));
    },
    [updateSettings],
  );

  const openTab = useCallback(
    (c: Connection) => {
      const pane = newPane(c);
      const tab: Tab = { id: newId(), panes: [pane], layout: leaf(pane.sessionId), activePane: pane.sessionId, broadcast: false };
      setTabs((t) => [...t, tab]);
      setActiveTab(tab.id);
      remember(c);
    },
    [remember],
  );

  const splitTab = useCallback(
    (tabId: string, c: Connection, direction: Direction) => {
      const pane = newPane(c);
      setTabs((all) =>
        all.map((t) => {
          if (t.id !== tabId) return t;
          if (t.panes.length >= MAX_PANES) {
            notify(`A tab can hold up to ${MAX_PANES} panes.`, true);
            return t;
          }
          // The new pane goes right of / below the active one.
          return {
            ...t,
            panes: [...t.panes, pane],
            layout: splitPane(t.layout, t.activePane, pane.sessionId, direction),
            activePane: pane.sessionId,
          };
        }),
      );
      setActiveTab(tabId);
      remember(c);
    },
    [notify, remember],
  );

  /** Asks to unlock the vault first when the connection (or its gateways) uses saved credentials. */
  const withVault = useCallback(
    (c: Connection, go: () => void) => {
      const needsVault = !isAdhoc(c) && credentialsUsedBy(docRef.current, c.id).length > 0;
      if (needsVault && vault.exists && !vault.unlocked) {
        pushDialog({ kind: "vault", reason: "Unlock the vault to use the saved credentials for this connection.", then: go });
      } else {
        go();
      }
    },
    [vault],
  );

  const connect = useCallback((c: Connection) => withVault(c, () => openTab(c)), [withVault, openTab]);

  const closeTab = useCallback((tabId: string) => {
    setTabs((all) => {
      const i = all.findIndex((t) => t.id === tabId);
      const closing = all[i];
      const next = all.filter((t) => t.id !== tabId);
      setActiveTab((cur) => (cur === tabId ? (next[Math.min(i, next.length - 1)]?.id ?? null) : cur));
      if (closing) {
        const ids = new Set(closing.panes.map((p) => p.sessionId));
        setPrompts((p) => p.filter((x) => !ids.has(x.sessionId)));
      }
      return next;
    });
  }, []);

  const closePane = useCallback(
    (sessionId: string) => {
      const tab = tabs.find((t) => t.panes.some((p) => p.sessionId === sessionId));
      if (!tab) return;
      if (tab.panes.length === 1) return closeTab(tab.id);
      setTabs((all) =>
        all.map((t) => {
          if (t.id !== tab.id) return t;
          const i = t.panes.findIndex((p) => p.sessionId === sessionId);
          const panes = t.panes.filter((p) => p.sessionId !== sessionId);
          const layout = removePane(t.layout, sessionId) ?? leaf(panes[0].sessionId);
          const activePane = t.activePane === sessionId ? panes[Math.min(i, panes.length - 1)].sessionId : t.activePane;
          return { ...t, panes, layout, activePane, broadcast: panes.length > 1 && t.broadcast };
        }),
      );
      setPrompts((p) => p.filter((x) => x.sessionId !== sessionId));
    },
    [tabs, closeTab],
  );

  const reconnectPane = (sessionId: string) => {
    const fresh = newId();
    setTabs((all) =>
      all.map((t) => ({
        ...t,
        layout: renamePane(t.layout, sessionId, fresh),
        activePane: t.activePane === sessionId ? fresh : t.activePane,
        panes: t.panes.map((p) => (p.sessionId === sessionId ? { ...p, sessionId: fresh, status: "connecting" } : p)),
      })),
    );
  };

  const setPaneStatus = useCallback((sessionId: string, status: SessionStatus) => {
    setTabs((all) => all.map((t) => ({ ...t, panes: t.panes.map((p) => (p.sessionId === sessionId ? { ...p, status } : p)) })));
  }, []);

  const focusPane = (tabId: string, sessionId: string) =>
    setTabs((all) => all.map((t) => (t.id === tabId && t.activePane !== sessionId ? { ...t, activePane: sessionId } : t)));

  const toggleBroadcast = (tabId: string) =>
    setTabs((all) => all.map((t) => (t.id === tabId ? { ...t, broadcast: !t.broadcast } : t)));

  const current = tabs.find((t) => t.id === activeTab) ?? null;
  const currentPane = current?.panes.find((p) => p.sessionId === current.activePane) ?? null;

  /** Sends text to the active pane, or to every terminal pane when typing into all. */
  const sendToTab = useCallback(
    (tab: Tab, text: string, from?: string) => {
      const targets = tab.broadcast ? tab.panes : tab.panes.filter((p) => p.sessionId === (from ?? tab.activePane));
      for (const p of targets) {
        if (p.status === "connected" && connOf(p)?.protocol === "ssh") api.sshInput(p.sessionId, text);
      }
    },
    [connOf],
  );

  const runSnippet = (s: Snippet) => {
    if (!current) return;
    sendToTab(current, s.text.replace(/\r?\n/g, "\r") + (s.run ? "\r" : ""));
  };

  const quickConnect = (t: QuickTarget, splitInto?: { tabId: string; direction: Direction }) => {
    const c = adhocConnection(t);
    if (splitInto) splitTab(splitInto.tabId, c, splitInto.direction);
    else openTab(c);
  };

  const splitWithPicker = (tabId: string, direction: Direction) => setPalette({ mode: "split", tabId, direction });

  /** Splits the active pane of `t` with the same connection. */
  const splitSame = useCallback(
    (t: Tab, direction: Direction) => {
      const p = t.panes.find((x) => x.sessionId === t.activePane) ?? t.panes[0];
      const c = connOf(p);
      if (c) withVault(c, () => splitTab(t.id, c, direction));
    },
    [connOf, withVault, splitTab],
  );

  /** Dragging a divider resizes the panes on both sides; double-click evens them out. */
  const startDividerDrag = (e: React.PointerEvent<HTMLDivElement>, tabId: string, d: Divider) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const box = handle.parentElement!.getBoundingClientRect();
    const splitPx = d.dir === "row" ? d.split.w * box.width : d.split.h * box.height;
    const min = MIN_PANE_PX / Math.max(1, splitPx);
    // Capture keeps the terminal or remote desktop underneath from seeing
    // the drag; the listeners are on the window either way.
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      /* not a real pointer (tests) */
    }
    handle.classList.add("dragging");
    document.body.classList.add(d.dir === "row" ? "resizing-col" : "resizing-row");
    const move = (ev: PointerEvent) => {
      const pos =
        d.dir === "row"
          ? ((ev.clientX - box.left) / box.width - d.split.x) / d.split.w
          : ((ev.clientY - box.top) / box.height - d.split.y) / d.split.h;
      setTabs((all) => all.map((t) => (t.id === tabId ? { ...t, layout: moveDivider(t.layout, d.path, d.index, pos, min) } : t)));
    };
    const up = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("resizing-col", "resizing-row");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // Keyboard shortcuts (kept off plain Ctrl+letter so terminals get those).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey;
      const key = e.key.toLowerCase();
      if (mod && key === "k") {
        e.preventDefault();
        e.stopPropagation();
        setPalette((p) => (p ? null : { mode: "open" }));
        return;
      }
      if (mod && key === "w" && currentPane) {
        e.preventDefault();
        closePane(currentPane.sessionId);
        return;
      }
      if (e.ctrlKey && e.key === "Tab" && tabs.length > 1) {
        e.preventDefault();
        const i = tabs.findIndex((t) => t.id === activeTab);
        const n = (i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
        setActiveTab(tabs[n].id);
        return;
      }
      // Split / move between panes, unless a dialog is open. In a Remote
      // Desktop pane these keys belong to the remote computer.
      const shortcut = paneShortcut(e);
      if (!shortcut || !current || !currentPane || palette || dialogs.length > 0) return;
      if (connOf(currentPane)?.protocol === "rdp") return;
      // With no pane that way the keys go to the terminal as usual (Alt+arrows
      // move by word in some shells).
      const next = "focus" in shortcut ? neighbour(current.layout, current.activePane, shortcut.focus) : null;
      if ("focus" in shortcut && !next) return;
      e.preventDefault();
      e.stopPropagation();
      if ("split" in shortcut) splitSame(current, shortcut.split);
      else if (next) focusPane(current.id, next);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeTab, tabs, current, currentPane, closePane, connOf, splitSame, palette, dialogs.length]);

  // ------------------------------------------------------------ tree actions
  const actions: TreeActions = {
    connect,
    edit: (c) => pushDialog({ kind: "connection", connection: structuredClone(c), isNew: false }),
    duplicate: (c) =>
      void updateDoc((d) => ({
        ...d,
        connections: [...d.connections, { ...structuredClone(c), id: newId(), name: `${c.name} (copy)`, favorite: false }],
      })),
    deleteConnection: async (c) => {
      if (await confirm(`Delete the connection "${c.name}"?`, { title: "Delete", kind: "warning" })) {
        void updateDoc((d) => deleteConnection(d, c.id));
      }
    },
    newConnection: (protocol, parentId) => pushDialog({ kind: "connection", connection: newConnection(protocol, parentId), isNew: true }),
    newFolder: (parentId) => pushDialog({ kind: "folder", folder: { id: newId(), name: "", parentId, sort: 0, color: null }, isNew: true }),
    renameFolder: (f) => pushDialog({ kind: "folder", folder: f, isNew: false }),
    exportFolder: (f) => pushDialog({ kind: "export", folder: f }),
    exportAll: () => pushDialog({ kind: "export", folder: null }),
    deleteFolder: async (f) => {
      if (await confirm(`Delete the folder "${f.name}" and everything in it?`, { title: "Delete folder", kind: "warning" })) {
        void updateDoc((d) => deleteFolder(d, f.id));
      }
    },
    move: (id, parentId) => void updateDoc((d) => moveItem(d, id, parentId)),
    toggleFavorite: (c) =>
      void updateDoc((d) => ({ ...d, connections: d.connections.map((x) => (x.id === c.id ? { ...x, favorite: !x.favorite } : x)) })),
    search: () => setPalette({ mode: "open" }),
  };

  const saveCredential = async (c: Credential) => {
    await updateDoc((d) => ({ ...d, credentials: upsert(d.credentials, c) }));
  };
  const deleteCredential = (c: Credential) =>
    void updateDoc((d) => ({
      ...d,
      credentials: d.credentials.filter((x) => x.id !== c.id),
      connections: d.connections.map((x) => (x.credentialId === c.id ? { ...x, credentialId: null } : x)),
    }));

  const vaultMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({
      x: r.left,
      y: r.top - 8 - (vault.unlocked ? 64 : 32),
      items: vault.unlocked
        ? [
            { label: "Lock vault", onClick: () => void api.vaultLock(false).then(setVault) },
            { label: "Lock and forget on this computer", onClick: () => void api.vaultLock(true).then(setVault) },
          ]
        : [{ label: vault.exists ? "Unlock vault…" : "Create vault…", onClick: () => pushDialog({ kind: "vault" }) }],
    });
  };

  const tabMenu = (e: React.MouseEvent, t: Tab) => {
    e.preventDefault();
    const pane = t.panes.find((p) => p.sessionId === t.activePane) ?? t.panes[0];
    const c = connOf(pane);
    const items: MenuItem[] = [
      { label: "Reconnect", onClick: () => reconnectPane(pane.sessionId) },
      { label: "Duplicate in a new tab", onClick: () => c && withVault(c, () => openTab(c)), disabled: !c },
      "separator",
      { label: "Split right", onClick: () => splitSame(t, "row"), disabled: !c, shortcut: SHORTCUTS.splitRight },
      { label: "Split down", onClick: () => splitSame(t, "column"), disabled: !c, shortcut: SHORTCUTS.splitDown },
      { label: "Split right with another connection…", onClick: () => splitWithPicker(t.id, "row") },
      { label: "Split down with another connection…", onClick: () => splitWithPicker(t.id, "column") },
    ];
    if (t.panes.length > 1) {
      items.push(
        { label: "Even out pane sizes", onClick: () => setTabs((all) => all.map((x) => (x.id === t.id ? { ...x, layout: equalizeAll(x.layout) } : x))) },
        { label: t.broadcast ? "Stop typing into all panes" : "Type into all panes", onClick: () => toggleBroadcast(t.id) },
      );
    }
    items.push("separator");
    if (c && isAdhoc(c)) {
      items.push({
        label: "Save as connection…",
        onClick: () => pushDialog({ kind: "connection", connection: { ...structuredClone(c), id: newId(), adhoc: false }, isNew: true }),
      });
    } else {
      items.push({ label: "Edit connection…", onClick: () => c && actions.edit(c), disabled: !c });
    }
    items.push(
      "separator",
      ...(t.panes.length > 1
        ? [{ label: "Close pane", onClick: () => closePane(pane.sessionId), shortcut: SHORTCUTS.closePane } as MenuItem]
        : []),
      { label: "Close tab", onClick: () => closeTab(t.id) },
      { label: "Close other tabs", onClick: () => tabs.filter((x) => x.id !== t.id).forEach((x) => closeTab(x.id)) },
    );
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const paletteCommands: PaletteCommand[] = [
    { label: "New SSH connection", run: () => actions.newConnection("ssh", null) },
    { label: "New RDP connection", run: () => actions.newConnection("rdp", null) },
    { label: "New folder", run: () => actions.newFolder(null) },
    { label: "Snippets…", run: () => pushDialog({ kind: "snippets" }) },
    { label: "Credentials…", run: () => pushDialog({ kind: "credentials" }) },
    { label: "Import connections…", run: () => pushDialog({ kind: "import" }) },
    { label: "Export all connections…", run: () => pushDialog({ kind: "export", folder: null }) },
    { label: "Settings…", run: () => pushDialog({ kind: "settings" }) },
    { label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme", run: () => updateSettings((s) => ({ ...s, theme: theme === "dark" ? "light" : "dark" })) },
    ...(current
      ? [
          { label: "Split right", hint: `same connection · ${SHORTCUTS.splitRight}`, run: () => splitSame(current, "row") },
          { label: "Split down", hint: `same connection · ${SHORTCUTS.splitDown}`, run: () => splitSame(current, "column") },
          { label: "Split right with another connection…", run: () => splitWithPicker(current.id, "row") },
          { label: "Split down with another connection…", run: () => splitWithPicker(current.id, "column") },
          ...(current.panes.length > 1
            ? [{ label: current.broadcast ? "Stop typing into all panes" : "Type into all panes", run: () => toggleBroadcast(current.id) }]
            : []),
        ]
      : []),
  ];

  // ------------------------------------------------------------ render
  const dialog = dialogs[dialogs.length - 1];
  const prompt = prompts[0];
  const snippets = doc.snippets ?? [];
  const paneTitle = (sessionId: string) => {
    for (const t of tabs) {
      const p = t.panes.find((x) => x.sessionId === sessionId);
      if (p) return connOf(p)?.name;
    }
    return undefined;
  };

  return (
    <AppearanceContext.Provider value={appearance}>
      <div className="app">
        <Sidebar
          doc={doc}
          actions={actions}
          openMenu={setMenu}
          width={sidebarWidth}
          recent={settings.recent}
          footer={
            <>
              <button className="small ghost" onClick={vaultMenu} title="Credential vault">
                {vault.unlocked ? "🔓 Vault" : vault.exists ? "🔒 Locked" : "🔒 No vault"}
              </button>
              <button className="small ghost" onClick={() => pushDialog({ kind: "credentials" })}>
                Credentials
              </button>
              <button className="small ghost" onClick={() => pushDialog({ kind: "import" })}>
                Import
              </button>
              {update.info && (
                <button
                  className="small update-notice"
                  aria-label={`Update to version ${update.info.version}`}
                  title="A new version is available"
                  onClick={() => setShowUpdate(true)}
                >
                  Update {update.info.version}
                </button>
              )}
              <span className="spacer" />
              <button className="small ghost icon" title="Settings" aria-label="Settings" onClick={() => pushDialog({ kind: "settings" })}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
                </svg>
              </button>
            </>
          }
        />
        <div
          className="resizer"
          onMouseDown={(e) => {
            const startX = e.clientX;
            const startW = sidebarWidth;
            const move = (ev: MouseEvent) => setSidebarWidth(Math.max(200, Math.min(520, startW + ev.clientX - startX)));
            const up = () => {
              window.removeEventListener("mousemove", move);
              window.removeEventListener("mouseup", up);
              setSidebarWidth((w) => (localStorage.setItem("jumpgate.sidebarWidth", String(w)), w));
            };
            window.addEventListener("mousemove", move);
            window.addEventListener("mouseup", up);
          }}
        />
        <main className="main">
          {tabs.length > 0 && (
            <div className="tabbar">
              {tabs.map((t) => {
                const pane = t.panes.find((p) => p.sessionId === t.activePane) ?? t.panes[0];
                const c = connOf(pane);
                const first = connOf(t.panes[0]);
                const tag = c && !isAdhoc(c) ? effectiveColor(doc, c) : null;
                const isActive = t.id === activeTab;
                return (
                  <div
                    key={t.id}
                    className={"tab" + (isActive ? " active" : "")}
                    style={tag ? { boxShadow: `${isActive ? "inset 0 2px 0 var(--accent), " : ""}inset 0 -3px 0 ${tag}` } : undefined}
                    data-tag={tag ?? undefined}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeTab(t.id);
                      } else if (e.button === 0) setActiveTab(t.id);
                    }}
                    onContextMenu={(e) => tabMenu(e, t)}
                    title={c ? `${c.protocol.toUpperCase()} ${c.host}` : undefined}
                  >
                    <span className={"status-dot " + pane.status} />
                    {c && <span className={"badge " + c.protocol}>{c.protocol.toUpperCase()}</span>}
                    <span className="title">
                      {first?.name || first?.host || "Session"}
                      {t.panes.length > 1 ? ` +${t.panes.length - 1}` : ""}
                    </span>
                    {t.broadcast && <span className="broadcast-dot" title="Typing into all panes" />}
                    <button className="close" onMouseDown={(e) => e.stopPropagation()} onClick={() => closeTab(t.id)} aria-label="Close tab">
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="tab-content">
            {tabs.length === 0 && (
              <div className="welcome">
                <div className="card">
                  <h1>Jumpgate</h1>
                  <div className="hint" title={info?.dataDir}>
                    Version {info?.version}
                  </div>
                  <p>
                    Double-click a connection in the sidebar, or press <kbd>{MOD}K</kbd> to search and to connect to any{" "}
                    <code>user@host</code>.
                  </p>
                  <div className="actions">
                    <button className="primary" onClick={() => setPalette({ mode: "open" })}>
                      Search or quick connect…
                    </button>
                    <button onClick={() => actions.newConnection("ssh", null)}>New SSH connection</button>
                    <button onClick={() => actions.newConnection("rdp", null)}>New RDP connection</button>
                    <button onClick={() => pushDialog({ kind: "import" })}>Import…</button>
                  </div>
                </div>
              </div>
            )}
            {tabs.map((t) => {
              // Panes stay children of the tab in a fixed order and are only
              // positioned from the layout, so splitting never remounts (and
              // reconnects) a session.
              const { panes: boxes, dividers } = computeLayout(t.layout);
              return (
              <div key={t.id} className={"tab-pane split" + (t.id === activeTab ? "" : " hidden")}>
                {t.panes.map((p) => {
                  const c = connOf(p);
                  if (!c) return <Fragment key={p.sessionId} />;
                  const box = boxes.find((b) => b.id === p.sessionId) ?? { x: 0, y: 0, w: 1, h: 1 };
                  const many = t.panes.length > 1;
                  const props = {
                    sessionId: p.sessionId,
                    connection: c,
                    active: t.id === activeTab && (!many || t.activePane === p.sessionId),
                    onStatus: (s: SessionStatus) => setPaneStatus(p.sessionId, s),
                    onReconnect: () => reconnectPane(p.sessionId),
                    onClosePane: many ? () => closePane(p.sessionId) : undefined,
                    notify,
                    tagColor: isAdhoc(c) ? null : effectiveColor(doc, c),
                  };
                  return (
                    <div
                      key={p.sessionId}
                      className={"pane" + (many && t.activePane === p.sessionId ? " active" : "") + (t.broadcast && c.protocol === "ssh" ? " broadcasting" : "")}
                      style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
                      data-session={p.sessionId}
                      onMouseDownCapture={() => focusPane(t.id, p.sessionId)}
                      onFocusCapture={() => focusPane(t.id, p.sessionId)}
                    >
                      {c.protocol === "ssh" ? (
                        <TerminalTab
                          {...props}
                          snippets={snippets}
                          onManageSnippets={() => pushDialog({ kind: "snippets" })}
                          broadcasting={t.broadcast}
                          onInput={t.broadcast ? (data) => sendToTab(t, data, p.sessionId) : undefined}
                        />
                      ) : (
                        <RdpTab {...props} />
                      )}
                    </div>
                  );
                })}
                {dividers.map((d) => (
                  <div
                    key={`${d.path.join(".")}:${d.index}`}
                    className={`divider ${d.dir}`}
                    role="separator"
                    aria-orientation={d.dir === "row" ? "vertical" : "horizontal"}
                    title="Drag to resize; double-click to even out"
                    style={{
                      ...(d.dir === "row"
                        ? { left: `${d.at * 100}%`, top: `${d.from * 100}%`, height: `${d.length * 100}%` }
                        : { top: `${d.at * 100}%`, left: `${d.from * 100}%`, width: `${d.length * 100}%` }),
                      // Where dividers meet, the outer (longer) one is on top.
                      zIndex: 20 - d.path.length,
                    }}
                    onPointerDown={(e) => startDividerDrag(e, t.id, d)}
                    onDoubleClick={() =>
                      setTabs((all) => all.map((x) => (x.id === t.id ? { ...x, layout: equalize(x.layout, d.path) } : x)))
                    }
                  />
                ))}
              </div>
              );
            })}
          </div>
        </main>

        {dialog?.kind === "connection" && (
          <ConnectionEditor
            doc={doc}
            initial={dialog.connection}
            isNew={dialog.isNew}
            schemes={allSchemes(settings.terminal)}
            onCancel={popDialog}
            onManageCredentials={() => pushDialog({ kind: "credentials" })}
            onSave={(c) => {
              popDialog();
              void updateDoc((d) => ({ ...d, connections: upsert(d.connections, c) }));
            }}
          />
        )}
        {dialog?.kind === "folder" && (
          <FolderDialog
            folder={dialog.folder}
            isNew={dialog.isNew}
            onCancel={popDialog}
            onSave={(f) => {
              popDialog();
              void updateDoc((d) => ({ ...d, folders: upsert(d.folders, f) }));
            }}
          />
        )}
        {dialog?.kind === "credentials" && (
          <CredentialsDialog
            doc={doc}
            vault={vault}
            onSaveCredential={saveCredential}
            onDeleteCredential={deleteCredential}
            onOpenVault={() => pushDialog({ kind: "vault" })}
            onClose={popDialog}
          />
        )}
        {dialog?.kind === "snippets" && (
          <SnippetsDialog snippets={snippets} onClose={popDialog} onSave={(list) => void updateDoc((d) => ({ ...d, snippets: list }))} />
        )}
        {dialog?.kind === "settings" && (
          <SettingsDialog
            settings={settings}
            theme={theme}
            notify={notify}
            version={info?.version ?? ""}
            update={update}
            onCheckUpdates={() => void checkForUpdates()}
            onChange={(next) => updateSettings(() => next)}
            onClose={popDialog}
          />
        )}
        {dialog?.kind === "import" && (
          <ImportDialog
            vault={vault}
            onOpenVault={() => pushDialog({ kind: "vault" })}
            onClose={popDialog}
            onImported={(d, count) => {
              docRef.current = d;
              setDoc(d);
              popDialog();
              notify(`Imported ${count} connections.`);
            }}
          />
        )}
        {dialog?.kind === "export" && (
          <ExportDialog
            folder={dialog.folder}
            vault={vault}
            onOpenVault={() => pushDialog({ kind: "vault" })}
            onClose={popDialog}
            onExported={(s, path) => {
              popDialog();
              notify(`Exported ${exportCounts(s)}. Saved to ${path}.`);
            }}
          />
        )}
        {dialog?.kind === "vault" && (
          <VaultDialog
            status={vault}
            reason={dialog.reason}
            onCancel={() => {
              popDialog();
              dialog.then?.();
            }}
            onDone={(s) => {
              setVault(s);
              if (s.warning) notify(`Vault opened, but it could not be saved to the system keychain: ${s.warning}`, true);
              popDialog();
              dialog.then?.();
            }}
          />
        )}
        {palette && (
          <CommandPalette
            doc={doc}
            recent={settings.recent}
            mode={palette.mode}
            canRunSnippets={!!currentPane && currentPane.status === "connected" && connOf(currentPane)?.protocol === "ssh"}
            commands={paletteCommands}
            onClose={() => setPalette(null)}
            onConnection={(c) =>
              palette.mode === "split" ? withVault(c, () => splitTab(palette.tabId, c, palette.direction)) : connect(c)
            }
            onQuickConnect={(t) => quickConnect(t, palette.mode === "split" ? palette : undefined)}
            onSnippet={runSnippet}
          />
        )}
        {prompt && (
          <PromptDialog
            key={prompt.id}
            prompt={prompt}
            tabTitle={paneTitle(prompt.sessionId)}
            onAnswer={(value) => {
              setPrompts((p) => p.filter((x) => x.id !== prompt.id));
              void api.promptRespond(prompt.id, value);
            }}
          />
        )}
        {showUpdate && update.info && (
          <UpdateDialog
            info={update.info}
            openSessions={tabs.reduce((n, t) => n + t.panes.filter((p) => p.status === "connected" || p.status === "connecting").length, 0)}
            onClose={() => setShowUpdate(false)}
          />
        )}
        {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
        <div className="toast-stack">
          {toasts.map((t) => (
            <div key={t.id} className={"toast" + (t.error ? " error" : "")}>
              {t.text}
            </div>
          ))}
        </div>
      </div>
    </AppearanceContext.Provider>
  );
}
