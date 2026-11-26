import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionEditor } from "./components/ConnectionEditor";
import { ContextMenu, type MenuState } from "./components/ContextMenu";
import { CredentialsDialog } from "./components/CredentialsDialog";
import { ImportDialog } from "./components/ImportDialog";
import { PromptDialog } from "./components/PromptDialog";
import { RdpTab } from "./components/RdpTab";
import { SettingsDialog } from "./components/SettingsDialog";
import { AppearanceContext } from "./lib/appearance";
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from "./lib/settings";
import { Sidebar, type TreeActions } from "./components/Sidebar";
import { TerminalTab, type SessionStatus } from "./components/TerminalTab";
import { TextPrompt } from "./components/TextPrompt";
import { VaultDialog } from "./components/VaultDialog";
import { api, errorText, type AppInfo } from "./lib/api";
import { applyThemeMode, cachedThemeMode, useEffectiveTheme } from "./lib/theme";
import { credentialsUsedBy, deleteConnection, deleteFolder, moveItem, upsert } from "./lib/tree";
import {
  newConnection,
  newId,
  type Connection,
  type Credential,
  type Document,
  type Folder,
  type PromptRequest,
  type VaultStatus,
} from "./lib/types";

interface Tab {
  sessionId: string;
  connectionId: string;
  title: string;
  status: SessionStatus;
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
  | { kind: "settings" }
  | { kind: "vault"; reason?: string; then?: () => void }
  | { kind: "folder"; folder: Folder; isNew: boolean };

const EMPTY_DOC: Document = { version: 1, folders: [], connections: [], credentials: [] };
const isMac = navigator.platform.toUpperCase().includes("MAC");
let toastSeq = 0;

export default function App() {
  const [doc, setDoc] = useState<Document>(EMPTY_DOC);
  const docRef = useRef(doc);
  const [vault, setVault] = useState<VaultStatus>({ exists: false, unlocked: false, remembered: false });
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [dialogs, setDialogs] = useState<Dialog[]>([]);
  const [prompts, setPrompts] = useState<PromptRequest[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [sidebarWidth, setSidebarWidth] = useState(() => Number(localStorage.getItem("ca.sidebarWidth")) || 280);
  const [settings, setSettings] = useState<AppSettings>(() => ({ ...DEFAULT_SETTINGS, theme: cachedThemeMode() }));
  const theme = useEffectiveTheme(settings.theme);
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
        const [d, v, i, st] = await Promise.all([
          api.docLoad(),
          api.vaultStatus(),
          api.appInfo(),
          invoke<unknown>("settings_get"),
        ]);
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

  // ------------------------------------------------------------ tabs
  const openTab = useCallback((c: Connection) => {
    const tab: Tab = { sessionId: newId(), connectionId: c.id, title: c.name || c.host, status: "connecting" };
    setTabs((t) => [...t, tab]);
    setActiveTab(tab.sessionId);
  }, []);

  const connect = useCallback(
    (c: Connection) => {
      const needsVault = credentialsUsedBy(docRef.current, c.id).length > 0;
      if (needsVault && vault.exists && !vault.unlocked) {
        pushDialog({ kind: "vault", reason: "Unlock the vault to use the saved credentials for this connection.", then: () => openTab(c) });
      } else {
        openTab(c);
      }
    },
    [vault, openTab],
  );

  const closeTab = useCallback((sessionId: string) => {
    setTabs((all) => {
      const i = all.findIndex((t) => t.sessionId === sessionId);
      const next = all.filter((t) => t.sessionId !== sessionId);
      setActiveTab((cur) => (cur === sessionId ? (next[Math.min(i, next.length - 1)]?.sessionId ?? null) : cur));
      return next;
    });
    setPrompts((p) => p.filter((x) => x.sessionId !== sessionId));
  }, []);

  const reconnectTab = (sessionId: string) => {
    const fresh = newId();
    setTabs((all) => all.map((t) => (t.sessionId === sessionId ? { ...t, sessionId: fresh, status: "connecting" } : t)));
    setActiveTab((cur) => (cur === sessionId ? fresh : cur));
  };

  const setTabStatus = useCallback((sessionId: string, status: SessionStatus) => {
    setTabs((all) => all.map((t) => (t.sessionId === sessionId ? { ...t, status } : t)));
  }, []);

  // Tab keyboard shortcuts (kept off plain Ctrl+W etc. so terminals get them).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey && e.shiftKey;
      if (mod && e.key.toLowerCase() === "w" && activeTab) {
        e.preventDefault();
        closeTab(activeTab);
      } else if (e.ctrlKey && e.key === "Tab" && tabs.length > 1) {
        e.preventDefault();
        const i = tabs.findIndex((t) => t.sessionId === activeTab);
        const n = (i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
        setActiveTab(tabs[n].sessionId);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeTab, tabs, closeTab]);

  // ------------------------------------------------------------ tree actions
  const actions: TreeActions = {
    connect,
    edit: (c) => pushDialog({ kind: "connection", connection: structuredClone(c), isNew: false }),
    duplicate: (c) =>
      void updateDoc((d) => ({
        ...d,
        connections: [...d.connections, { ...structuredClone(c), id: newId(), name: `${c.name} (copy)` }],
      })),
    deleteConnection: async (c) => {
      if (await confirm(`Delete the connection "${c.name}"?`, { title: "Delete", kind: "warning" })) {
        void updateDoc((d) => deleteConnection(d, c.id));
      }
    },
    newConnection: (protocol, parentId) =>
      pushDialog({ kind: "connection", connection: newConnection(protocol, parentId), isNew: true }),
    newFolder: (parentId) => pushDialog({ kind: "folder", folder: { id: newId(), name: "", parentId, sort: 0 }, isNew: true }),
    renameFolder: (f) => pushDialog({ kind: "folder", folder: f, isNew: false }),
    deleteFolder: async (f) => {
      if (await confirm(`Delete the folder "${f.name}" and everything in it?`, { title: "Delete folder", kind: "warning" })) {
        void updateDoc((d) => deleteFolder(d, f.id));
      }
    },
    move: (id, parentId) => void updateDoc((d) => moveItem(d, id, parentId)),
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

  const changeSettings = (next: AppSettings) => {
    setSettings(next);
    applyThemeMode(next.theme);
    invoke("settings_set", { settings: next }).catch((e) => notify(`Could not save settings: ${errorText(e)}`, true));
  };

  const vaultMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({
      x: r.left,
      y: r.top - 8 - (vault.unlocked ? 64 : 32),
      items: vault.unlocked
        ? [
            { label: "Lock vault", onClick: () => void api.vaultLock(false).then(setVault) },
            {
              label: "Lock and forget on this computer",
              onClick: () => void api.vaultLock(true).then(setVault),
            },
          ]
        : [{ label: vault.exists ? "Unlock vault…" : "Create vault…", onClick: () => pushDialog({ kind: "vault" }) }],
    });
  };

  // ------------------------------------------------------------ render
  const dialog = dialogs[dialogs.length - 1];
  const prompt = prompts[0];
  const connectionFor = (id: string) => doc.connections.find((c) => c.id === id);

  return (
    <AppearanceContext.Provider value={appearance}>
      <div className="app">
        <Sidebar
          doc={doc}
          actions={actions}
          openMenu={setMenu}
          width={sidebarWidth}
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
              <span className="spacer" />
              <button
                className="small ghost icon"
                title="Settings"
                aria-label="Settings"
                onClick={() => pushDialog({ kind: "settings" })}
              >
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
              setSidebarWidth((w) => (localStorage.setItem("ca.sidebarWidth", String(w)), w));
            };
            window.addEventListener("mousemove", move);
            window.addEventListener("mouseup", up);
          }}
        />
        <main className="main">
          {tabs.length > 0 && (
            <div className="tabbar">
              {tabs.map((t) => {
                const c = connectionFor(t.connectionId);
                return (
                  <div
                    key={t.sessionId}
                    className={"tab" + (t.sessionId === activeTab ? " active" : "")}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeTab(t.sessionId);
                      } else if (e.button === 0) setActiveTab(t.sessionId);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({
                        x: e.clientX,
                        y: e.clientY,
                        items: [
                          { label: "Reconnect", onClick: () => reconnectTab(t.sessionId) },
                          { label: "Duplicate", onClick: () => c && openTab(c), disabled: !c },
                          { label: "Edit connection…", onClick: () => c && actions.edit(c), disabled: !c },
                          "separator",
                          { label: "Close", onClick: () => closeTab(t.sessionId) },
                          {
                            label: "Close others",
                            onClick: () => tabs.filter((x) => x.sessionId !== t.sessionId).forEach((x) => closeTab(x.sessionId)),
                          },
                        ],
                      });
                    }}
                    title={c ? `${c.protocol.toUpperCase()} ${c.host}` : t.title}
                  >
                    <span className={"status-dot " + t.status} />
                    {c && <span className={"badge " + c.protocol}>{c.protocol.toUpperCase()}</span>}
                    <span className="title">{c?.name || t.title}</span>
                    <button className="close" onMouseDown={(e) => e.stopPropagation()} onClick={() => closeTab(t.sessionId)}>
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
                  <h1>ConnectAggregator</h1>
                  <div className="hint" title={info?.dataDir}>
                    Version {info?.version}
                  </div>
                  <p>Double-click a connection in the sidebar to open it in a tab.</p>
                  <div className="actions">
                    <button className="primary" onClick={() => actions.newConnection("ssh", null)}>
                      New SSH connection
                    </button>
                    <button onClick={() => actions.newConnection("rdp", null)}>New RDP connection</button>
                    <button onClick={() => actions.newFolder(null)}>New folder</button>
                    <button onClick={() => pushDialog({ kind: "import" })}>Import…</button>
                  </div>
                </div>
              </div>
            )}
            {tabs.map((t) => {
              const c = connectionFor(t.connectionId);
              if (!c) return null;
              const props = {
                sessionId: t.sessionId,
                connection: c,
                active: t.sessionId === activeTab,
                onStatus: (s: SessionStatus) => setTabStatus(t.sessionId, s),
                onReconnect: () => reconnectTab(t.sessionId),
                notify,
              };
              return (
                <div key={t.sessionId} className={"tab-pane" + (t.sessionId === activeTab ? "" : " hidden")}>
                  {c.protocol === "ssh" ? <TerminalTab {...props} /> : <RdpTab {...props} />}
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
            onCancel={popDialog}
            onManageCredentials={() => pushDialog({ kind: "credentials" })}
            onSave={(c) => {
              popDialog();
              void updateDoc((d) => ({ ...d, connections: upsert(d.connections, c) }));
            }}
          />
        )}
        {dialog?.kind === "folder" && (
          <TextPrompt
            title={dialog.isNew ? "New folder" : "Rename folder"}
            label="Name"
            initial={dialog.folder.name}
            confirmLabel={dialog.isNew ? "Create" : "Rename"}
            onCancel={popDialog}
            onSubmit={(name) => {
              const f = { ...dialog.folder, name };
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
        {dialog?.kind === "settings" && (
          <SettingsDialog settings={settings} theme={theme} onChange={changeSettings} onClose={popDialog} />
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
        {prompt && (
          <PromptDialog
            key={prompt.id}
            prompt={prompt}
            tabTitle={tabs.find((t) => t.sessionId === prompt.sessionId)?.title}
            onAnswer={(value) => {
              setPrompts((p) => p.filter((x) => x.id !== prompt.id));
              void api.promptRespond(prompt.id, value);
            }}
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
