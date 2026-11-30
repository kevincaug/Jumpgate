import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { errorText } from "../lib/api";
import { pickSave } from "../lib/dialogs";
import { exportCounts, exportFileName, type ExportSummary } from "../lib/exportFile";
import type { Folder, VaultStatus } from "../lib/types";
import { Modal } from "./Modal";

interface Props {
  /** The folder to export; everything when null. */
  folder: Folder | null;
  vault: VaultStatus;
  onOpenVault: () => void;
  onExported: (summary: ExportSummary, path: string) => void;
  onClose: () => void;
}

export function ExportDialog({ folder, vault, onOpenVault, onExported, onClose }: Props) {
  const [summary, setSummary] = useState<ExportSummary | null>(null);
  const [includePasswords, setIncludePasswords] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const folderId = folder?.id ?? null;

  useEffect(() => {
    invoke<ExportSummary>("export_summary", { folderId })
      .then(setSummary)
      .catch((e) => setError(errorText(e)));
    // The vault being unlocked changes how many passwords can be included.
  }, [folderId, vault.unlocked]);

  const save = async () => {
    if (!summary) return;
    setError(null);
    const path = await pickSave({
      title: "Export connections",
      defaultPath: exportFileName(summary.name),
      filters: [{ name: "Jumpgate export", extensions: ["jumpgate"] }],
    });
    if (!path) return;
    setBusy(true);
    try {
      const done = await invoke<ExportSummary>("export_write", { folderId, path, includePasswords: includePasswords && summary.passwords > 0 });
      onExported(done, path);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={folder ? `Export “${folder.name}”` : "Export all connections"}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!summary || summary.connections === 0 || busy} onClick={save}>
            Export…
          </button>
        </>
      }
    >
      {summary && (
        <>
          <p style={{ marginTop: 0 }}>{exportCounts(summary)}.</p>
          {summary.jumpHostsFromElsewhere.length > 0 && (
            <p className="hint">
              Also includes the jump host{summary.jumpHostsFromElsewhere.length > 1 ? "s" : ""}{" "}
              {summary.jumpHostsFromElsewhere.join(", ")} from other folders, so the connections that go through them keep working.
            </p>
          )}
          {summary.passwords > 0 ? (
            <>
              <label className="check">
                <input type="checkbox" checked={includePasswords} onChange={(e) => setIncludePasswords(e.target.checked)} />
                Include saved passwords and keys ({summary.passwords})
              </label>
              <p className="hint" style={{ marginBottom: 0 }}>
                They stay encrypted. Importing them needs your master password, the one you have now, even if you change it
                later. Without them, the file holds no secrets.
              </p>
            </>
          ) : vault.exists && !vault.unlocked ? (
            <span className="warn-box">
              Unlock the vault to include saved passwords and keys.{" "}
              <button className="small" onClick={onOpenVault}>
                Unlock…
              </button>
            </span>
          ) : (
            <p className="hint" style={{ marginBottom: 0 }}>
              No saved passwords or keys to include; the file holds no secrets.
            </p>
          )}
        </>
      )}
      {error && (
        <div className="error-text" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}
