import { useEffect, useMemo, useState, type ReactNode } from "react";
import { buildTree, effectiveColor, folderColor, type TreeNode } from "../lib/tree";
import type { Connection, Document, Folder, Protocol } from "../lib/types";
import type { MenuItem, MenuState } from "./ContextMenu";

export interface TreeActions {
  connect: (c: Connection) => void;
  edit: (c: Connection) => void;
  duplicate: (c: Connection) => void;
  deleteConnection: (c: Connection) => void;
  newConnection: (protocol: Protocol, parentId: string | null) => void;
  newFolder: (parentId: string | null) => void;
  renameFolder: (f: Folder) => void;
  deleteFolder: (f: Folder) => void;
  exportFolder: (f: Folder) => void;
  exportAll: () => void;
  move: (itemId: string, parentId: string | null) => void;
  toggleFavorite: (c: Connection) => void;
  /** Open the search / quick connect palette. */
  search: () => void;
}

interface Props {
  doc: Document;
  actions: TreeActions;
  openMenu: (m: MenuState) => void;
  footer: ReactNode;
  width: number;
  /** Recently opened connection ids, newest first. */
  recent: string[];
}

const EXPANDED_KEY = "jumpgate.expandedFolders";

function loadExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

const SECTIONS_KEY = "jumpgate.collapsedSections";

export function Sidebar({ doc, actions, openMenu, footer, width, recent }: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(SECTIONS_KEY) ?? "[]"));
    } catch {
      return new Set();
    }
  });
  const toggleSection = (name: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      try {
        localStorage.setItem(SECTIONS_KEY, JSON.stringify([...next]));
      } catch {
        /* not remembered */
      }
      return next;
    });
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(loadExpanded);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const tree = useMemo(() => buildTree(doc, query), [doc, query]);

  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]));
    } catch {
      /* storage unavailable: expansion just isn't remembered */
    }
  }, [expanded]);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const newItems = (parentId: string | null): MenuItem[] => [
    { label: "New SSH connection", onClick: () => actions.newConnection("ssh", parentId) },
    { label: "New RDP connection", onClick: () => actions.newConnection("rdp", parentId) },
    { label: "New folder", onClick: () => actions.newFolder(parentId) },
  ];

  const folderMenu = (e: React.MouseEvent, f: Folder) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(f.id);
    openMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...newItems(f.id),
        "separator",
        { label: "Edit folder…", onClick: () => actions.renameFolder(f) },
        { label: "Export folder…", onClick: () => actions.exportFolder(f) },
        { label: "Delete folder…", danger: true, onClick: () => actions.deleteFolder(f) },
      ],
    });
  };

  const connMenu = (e: React.MouseEvent, c: Connection) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(c.id);
    openMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Connect", onClick: () => actions.connect(c) },
        { label: c.favorite ? "Remove from favourites" : "Add to favourites", onClick: () => actions.toggleFavorite(c) },
        "separator",
        { label: "Edit…", onClick: () => actions.edit(c) },
        { label: "Duplicate", onClick: () => actions.duplicate(c) },
        { label: "Delete", danger: true, onClick: () => actions.deleteConnection(c) },
      ],
    });
  };

  const dragProps = (id: string) => ({
    draggable: !query,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData("application/x-ca-item", id);
      e.dataTransfer.effectAllowed = "move";
    },
  });

  const dropProps = (folderId: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes("application/x-ca-item")) return;
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(folderId ?? "root");
    },
    onDragLeave: () => setDropTarget(null),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(null);
      const id = e.dataTransfer.getData("application/x-ca-item");
      if (id && id !== folderId) {
        actions.move(id, folderId);
        if (folderId) setExpanded((p) => new Set(p).add(folderId));
      }
    },
  });

  const render = (nodes: TreeNode[], depth: number): ReactNode =>
    nodes.map((n) => {
      const pad = { paddingLeft: 8 + depth * 16 };
      if (n.type === "folder") {
        const f = n.folder;
        const open = query !== "" || expanded.has(f.id);
        return (
          <div key={f.id}>
            <div
              className={
                "tree-row" + (selected === f.id ? " selected" : "") + (dropTarget === f.id ? " drop-target" : "")
              }
              data-id={f.id}
              style={pad}
              onClick={() => {
                setSelected(f.id);
                toggle(f.id);
              }}
              onContextMenu={(e) => folderMenu(e, f)}
              {...dragProps(f.id)}
              {...dropProps(f.id)}
            >
              <span className="twisty">{open ? "▾" : "▸"}</span>
              <span className="icon-folder" style={folderColor(doc, f.id) ? { color: folderColor(doc, f.id)! } : undefined}>
                ■
              </span>
              <span className="label">{f.name}</span>
            </div>
            {open && render(n.children, depth + 1)}
          </div>
        );
      }
      return connectionRow(n.connection, depth, "");
    });

  const connectionRow = (c: Connection, depth: number, keyPrefix: string) => {
    const pad = { paddingLeft: 8 + depth * 16 };
    const tag = effectiveColor(doc, c);
    const rowId = keyPrefix + c.id;
    return (
        <div
          key={rowId}
          className={"tree-row" + (selected === rowId ? " selected" : "")}
          data-id={c.id}
          style={pad}
          title={`${c.host}${c.port ? ":" + c.port : ""}`}
          onClick={() => setSelected(rowId)}
          onDoubleClick={() => actions.connect(c)}
          onKeyDown={(e) => e.key === "Enter" && actions.connect(c)}
          onContextMenu={(e) => connMenu(e, c)}
          tabIndex={0}
          {...dragProps(c.id)}
        >
          <span className="twisty">{tag && <span className="tag-dot" style={{ background: tag, display: "inline-block" }} />}</span>
          <span className={"badge " + c.protocol}>{c.protocol.toUpperCase()}</span>
          <span className="label">{c.name || c.host}</span>
          {c.name && c.host && <span className="sub">{c.host}</span>}
        </div>
    );
  };

  const favourites = doc.connections
    .filter((c) => c.favorite)
    .sort((a, b) => (a.name || a.host).localeCompare(b.name || b.host, undefined, { sensitivity: "base" }));
  const recents = recent.map((id) => doc.connections.find((c) => c.id === id)).filter((c): c is Connection => !!c);
  const section = (name: string, list: Connection[]) =>
    list.length > 0 &&
    !query && (
      <div className="side-section" key={name} data-section={name}>
        <div className="side-section-title" onClick={() => toggleSection(name)}>
          <span className="twisty">{collapsed.has(name) ? "▸" : "▾"}</span>
          {name}
        </div>
        {!collapsed.has(name) && list.map((c) => connectionRow(c, 0, name + ":"))}
      </div>
    );

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-header">
        <input type="search" placeholder="Search connections" value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="icon" title="Search and quick connect (Ctrl/⌘ K)" aria-label="Search and quick connect" onClick={actions.search}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
          </svg>
        </button>
        <button
          className="icon"
          title="New…"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            openMenu({ x: r.left, y: r.bottom + 2, items: newItems(null) });
          }}
        >
          +
        </button>
      </div>
      {section("Favourites", favourites)}
      {section("Recent", recents)}
      <div
        className={"sidebar-tree" + (dropTarget === "root" ? " drop-target" : "")}
        {...dropProps(null)}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu({
            x: e.clientX,
            y: e.clientY,
            items: [...newItems(null), "separator", { label: "Export all connections…", onClick: actions.exportAll }],
          });
        }}
      >
        {tree.length === 0 ? (
          <div className="tree-empty">
            {query ? "No matches." : "No connections yet. Use + or right-click to add one, or import existing ones."}
          </div>
        ) : (
          render(tree, 0)
        )}
        <div className="tree-root-drop" />
      </div>
      <div className="sidebar-footer">{footer}</div>
    </aside>
  );
}
