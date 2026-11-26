import { useState } from "react";
import type { Folder } from "../lib/types";
import { ColorPicker } from "./ColorPicker";
import { Modal } from "./Modal";

interface Props {
  folder: Folder;
  isNew: boolean;
  onSave: (f: Folder) => void;
  onCancel: () => void;
}

export function FolderDialog({ folder, isNew, onSave, onCancel }: Props) {
  const [f, setF] = useState<Folder>(folder);
  const submit = () => f.name.trim() && onSave({ ...f, name: f.name.trim() });
  return (
    <Modal
      title={isNew ? "New folder" : "Edit folder"}
      onClose={onCancel}
      footer={
        <>
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" disabled={!f.name.trim()} onClick={submit}>
            {isNew ? "Create" : "Save"}
          </button>
        </>
      }
    >
      <form className="form" onSubmit={(e) => (e.preventDefault(), submit())}>
        <label>Name</label>
        <input type="text" autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} onFocus={(e) => e.target.select()} />
        <label>Colour</label>
        <ColorPicker value={f.color} onChange={(color) => setF({ ...f, color })} noneLabel="No colour" />
        <span />
        <span className="hint">Connections and folders inside use this colour unless they have their own.</span>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
