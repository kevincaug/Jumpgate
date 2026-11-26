import { useEffect, useMemo, useRef, useState } from "react";
import { describeTarget, parseQuickConnect, type QuickTarget } from "../lib/quickConnect";
import { connectionMatches, effectiveColor, folderPath } from "../lib/tree";
import type { Connection, Document, Snippet } from "../lib/types";

export interface PaletteCommand {
  label: string;
  hint?: string;
  run: () => void;
}

type Item =
  | { kind: "quick"; target: QuickTarget }
  | { kind: "connection"; connection: Connection }
  | { kind: "snippet"; snippet: Snippet }
  | { kind: "command"; command: PaletteCommand };

interface Props {
  doc: Document;
  recent: string[];
  /** "split": choose a connection to open next to the current one. */
  mode: "open" | "split";
  /** Offer snippets (a terminal is active). */
  canRunSnippets: boolean;
  commands: PaletteCommand[];
  onConnection: (c: Connection) => void;
  onQuickConnect: (t: QuickTarget) => void;
  onSnippet: (s: Snippet) => void;
  onClose: () => void;
}

const MAX_ITEMS = 40;

/** Search everything: connections, quick connect, snippets and commands. */
export function CommandPalette(props: Props) {
  const { doc, recent, mode, canRunSnippets, commands, onClose } = props;
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo<Item[]>(() => {
    const q = query.trim();
    const out: Item[] = [];
    const target = parseQuickConnect(q);
    if (target) out.push({ kind: "quick", target });
    const rank = (c: Connection) => {
      const r = recent.indexOf(c.id);
      return (c.favorite ? 0 : 100) + (r >= 0 ? r : 50);
    };
    const name = (c: Connection) => (c.name || c.host).toLowerCase();
    const conns = doc.connections
      .filter((c) => !q || connectionMatches(c, q) || folderPath(doc, c.parentId).toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => {
        // Names starting with the query first, then favourites and recent ones.
        const ql = q.toLowerCase();
        const pa = ql && name(a).startsWith(ql) ? 0 : 1;
        const pb = ql && name(b).startsWith(ql) ? 0 : 1;
        return pa - pb || rank(a) - rank(b) || name(a).localeCompare(name(b));
      });
    out.push(...conns.map((connection) => ({ kind: "connection" as const, connection })));
    if (mode === "open") {
      if (canRunSnippets) {
        const snippets = (doc.snippets ?? []).filter(
          (s) => !q || s.name.toLowerCase().includes(q.toLowerCase()) || s.text.toLowerCase().includes(q.toLowerCase()),
        );
        out.push(...snippets.map((snippet) => ({ kind: "snippet" as const, snippet })));
      }
      out.push(
        ...commands
          .filter((c) => !q || c.label.toLowerCase().includes(q.toLowerCase()))
          .map((command) => ({ kind: "command" as const, command })),
      );
    }
    return out.slice(0, MAX_ITEMS);
  }, [query, doc, recent, mode, canRunSnippets, commands]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(".palette-item.selected")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    if (item.kind === "quick") props.onQuickConnect(item.target);
    else if (item.kind === "connection") props.onConnection(item.connection);
    else if (item.kind === "snippet") props.onSnippet(item.snippet);
    else item.command.run();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(items[index]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="modal-backdrop palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Search">
        <input
          type="text"
          autoFocus
          spellCheck={false}
          autoCapitalize="off"
          placeholder={
            mode === "split" ? "Open next to this one: search connections or type user@host" : "Search connections, snippets and commands, or type user@host to connect"
          }
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKey}
        />
        <div className="palette-list" ref={listRef}>
          {items.length === 0 && <div className="hint" style={{ padding: 12 }}>Nothing found.</div>}
          {items.map((item, i) => (
            <div
              key={i}
              className={"palette-item" + (i === index ? " selected" : "")}
              onMouseEnter={() => setIndex(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(item);
              }}
            >
              {item.kind === "quick" && (
                <>
                  <span className={"badge " + item.target.protocol}>{item.target.protocol.toUpperCase()}</span>
                  <span className="label">
                    Quick connect to <b>{describeTarget(item.target)}</b>
                  </span>
                  <span className="sub">not saved</span>
                </>
              )}
              {item.kind === "connection" && (
                <>
                  <span className={"badge " + item.connection.protocol}>{item.connection.protocol.toUpperCase()}</span>
                  {effectiveColor(doc, item.connection) && (
                    <span className="tag-dot" style={{ background: effectiveColor(doc, item.connection)! }} />
                  )}
                  <span className="label">
                    {item.connection.favorite ? "★ " : ""}
                    {item.connection.name || item.connection.host}
                  </span>
                  <span className="sub">{[folderPath(doc, item.connection.parentId), item.connection.host].filter(Boolean).join(" · ")}</span>
                </>
              )}
              {item.kind === "snippet" && (
                <>
                  <span className="palette-kind">Snippet</span>
                  <span className="label">{item.snippet.name}</span>
                  <span className="sub mono">{item.snippet.text.split("\n")[0]}</span>
                </>
              )}
              {item.kind === "command" && (
                <>
                  <span className="palette-kind">Command</span>
                  <span className="label">{item.command.label}</span>
                  {item.command.hint && <span className="sub">{item.command.hint}</span>}
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
