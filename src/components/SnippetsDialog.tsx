import { useState } from "react";
import { newId, type Snippet } from "../lib/types";
import { Modal } from "./Modal";

interface Props {
  snippets: Snippet[];
  onSave: (snippets: Snippet[]) => void;
  onClose: () => void;
}

/** Create, edit and delete saved commands. */
export function SnippetsDialog({ snippets, onSave, onClose }: Props) {
  const [list, setList] = useState<Snippet[]>(snippets);
  const [selected, setSelected] = useState<string | null>(snippets[0]?.id ?? null);
  const current = list.find((s) => s.id === selected) ?? null;
  const update = (patch: Partial<Snippet>) =>
    setList((l) => l.map((s) => (s.id === selected ? { ...s, ...patch } : s)));
  const add = () => {
    const s: Snippet = { id: newId(), name: "New snippet", text: "", run: true };
    setList((l) => [...l, s]);
    setSelected(s.id);
  };
  const remove = () => {
    const i = list.findIndex((s) => s.id === selected);
    const next = list.filter((s) => s.id !== selected);
    setList(next);
    setSelected(next[Math.min(i, next.length - 1)]?.id ?? null);
  };
  const save = () => {
    onSave(list.map((s) => ({ ...s, name: s.name.trim() || s.text.split("\n")[0].slice(0, 40) || "Snippet" })));
    onClose();
  };
  return (
    <Modal
      wide
      title="Snippets"
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div style={{ display: "grid", gridTemplateColumns: "200px 1fr", gap: 16, minHeight: 280 }}>
        <div style={{ borderRight: "1px solid var(--border)", paddingRight: 12, display: "flex", flexDirection: "column", gap: 4 }}>
          <button onClick={add}>+ New snippet</button>
          <div style={{ overflow: "auto", marginTop: 6 }}>
            {list.map((s) => (
              <div
                key={s.id}
                className={"tree-row" + (s.id === selected ? " selected" : "")}
                style={{ paddingLeft: 8 }}
                onClick={() => setSelected(s.id)}
              >
                <span className="label">{s.name || "Untitled"}</span>
              </div>
            ))}
            {list.length === 0 && <div className="hint">No snippets yet.</div>}
          </div>
        </div>
        {current ? (
          <div className="form" style={{ alignContent: "start" }}>
            <label>Name</label>
            <input type="text" aria-label="Snippet name" value={current.name} onChange={(e) => update({ name: e.target.value })} />
            <label style={{ alignSelf: "start", marginTop: 6 }}>Command</label>
            <textarea
              aria-label="Snippet text"
              rows={7}
              spellCheck={false}
              value={current.text}
              placeholder="e.g. sudo systemctl status nginx"
              onChange={(e) => update({ text: e.target.value })}
            />
            <span />
            <label className="check">
              <input type="checkbox" checked={current.run} onChange={(e) => update({ run: e.target.checked })} />
              Press Enter after sending
            </label>
            <span />
            <div>
              <button className="danger" onClick={remove}>
                Delete snippet
              </button>
            </div>
          </div>
        ) : (
          <div className="hint">Snippets are commands you can send to a terminal from its toolbar or with the search (Ctrl/⌘ K).</div>
        )}
      </div>
    </Modal>
  );
}
