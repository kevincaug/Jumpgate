import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { errorText } from "../lib/api";
import { pick } from "../lib/dialogs";
import type { Document, Protocol, VaultStatus } from "../lib/types";
import { Modal } from "./Modal";

type Kind = "jumpgate" | "royalTs" | "mRemoteNg" | "rdpFiles" | "sshConfig" | "csv";

const SOURCES: { kind: Kind; label: string; hint: string; extensions: string[]; multiple?: boolean }[] = [
  { kind: "jumpgate", label: "Jumpgate export", hint: "A .jumpgate file exported from Jumpgate: folders, connections, credentials and, if they were included, saved passwords (unlocked with the master password used for the export).", extensions: ["jumpgate"] },
  { kind: "royalTs", label: "Royal TS / Royal TSX", hint: "A Royal TS document (.rtsz): folders, connections and credentials with their user names. Royal keeps passwords encrypted, so you enter them once when connecting.", extensions: ["rtsz", "rtsx", "xml"] },
  { kind: "mRemoteNg", label: "mRemoteNG", hint: "confCons.xml, including saved passwords.", extensions: ["xml"] },
  { kind: "rdpFiles", label: "Remote Desktop files", hint: "One or more .rdp files saved by mstsc or the Windows App.", extensions: ["rdp"], multiple: true },
  { kind: "sshConfig", label: "OpenSSH config", hint: "~/.ssh/config: hosts, users, keys, ProxyJump and port forwards.", extensions: [] },
  { kind: "csv", label: "CSV spreadsheet", hint: "Columns such as Name, Host, Port, Protocol, Username, Password, Folder.", extensions: ["csv", "txt"] },
];

interface PreviewRow {
  name: string;
  host: string;
  protocol: Protocol;
  folder: string;
  hasPassword: boolean;
}

type Preview =
  | { status: "needsPassword" }
  | {
      status: "ok";
      ssh: number;
      rdp: number;
      folders: number;
      credentials: number;
      passwords: number;
      /** Passwords that need the master password used for the export. */
      lockedPasswords: number;
      warnings: string[];
      rows: PreviewRow[];
      suggestedName: string | null;
    };

interface Props {
  vault: VaultStatus;
  onOpenVault: () => void;
  onImported: (doc: Document, count: number) => void;
  onClose: () => void;
}

export function ImportDialog({ vault, onOpenVault, onImported, onClose }: Props) {
  const [kind, setKind] = useState<Kind>("jumpgate");
  const [paths, setPaths] = useState<string[]>([]);
  const [masterPassword, setMasterPassword] = useState("");
  /** The master password the current preview was read with. */
  const [openedWith, setOpenedWith] = useState("");
  const [needsPassword, setNeedsPassword] = useState(false);
  const [preview, setPreview] = useState<Extract<Preview, { status: "ok" }> | null>(null);
  const [folderName, setFolderName] = useState("");
  const [importPasswords, setImportPasswords] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const source = SOURCES.find((s) => s.kind === kind)!;

  const load = async (files: string[], password?: string) => {
    setBusy(true);
    setError(null);
    try {
      const p = await invoke<Preview>("import_preview", { kind, paths: files, password: password || null });
      if (p.status === "needsPassword") {
        // With a preview showing (a Jumpgate export), only its passwords are locked.
        if (!preview) setNeedsPassword(true);
        if (password) setError("That master password did not work.");
      } else {
        setNeedsPassword(false);
        setOpenedWith(password ?? "");
        if (!preview) setFolderName(p.suggestedName?.trim() || `Imported from ${source.label}`);
        setPreview(p);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const choose = async () => {
    let files: string[] = [];
    if (kind === "sshConfig") {
      const def = await invoke<string | null>("default_ssh_config");
      const picked = def
        ? [def]
        : ((await pick({ title: "Choose an SSH config file", multiple: false })) as string | null);
      files = Array.isArray(picked) ? picked : picked ? [picked] : [];
    } else {
      const picked = await pick({
        title: `Choose ${source.label} file${source.multiple ? "s" : ""}`,
        multiple: !!source.multiple,
        filters: source.extensions.length ? [{ name: source.label, extensions: source.extensions }] : undefined,
      });
      files = Array.isArray(picked) ? picked : picked ? [picked] : [];
    }
    if (!files.length) return;
    setPaths(files);
    setPreview(null);
    setMasterPassword("");
    setOpenedWith("");
    void load(files);
  };

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const doc = await invoke<Document>("import_apply", {
        kind,
        paths,
        password: openedWith || null,
        folderName,
        importPasswords: importPasswords && preview.passwords > 0,
      });
      onImported(doc, preview.ssh + preview.rdp);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const passwordsBlocked = preview && preview.passwords > 0 && importPasswords && !vault.unlocked;

  return (
    <Modal
      wide
      title="Import connections"
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!preview || busy || !!passwordsBlocked} onClick={apply}>
            {preview ? `Import ${preview.ssh + preview.rdp} connections` : "Import"}
          </button>
        </>
      }
    >
      {!preview && (
        <>
          <div style={{ display: "grid", gap: 6 }}>
            {SOURCES.map((s) => (
              <label key={s.kind} className="check" style={{ alignItems: "flex-start" }}>
                <input
                  type="radio"
                  name="source"
                  checked={kind === s.kind}
                  onChange={() => {
                    setKind(s.kind);
                    setPaths([]);
                    setNeedsPassword(false);
                    setError(null);
                  }}
                />
                <span>
                  <b>{s.label}</b>
                  <br />
                  <span className="hint">{s.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <div style={{ marginTop: 14, display: "flex", gap: 8, alignItems: "center" }}>
            <button className="primary" onClick={choose} disabled={busy}>
              {kind === "sshConfig" ? "Read SSH config" : "Choose file…"}
            </button>
            {busy && <span className="hint">Reading…</span>}
            {paths.length > 0 && !busy && <span className="hint mono">{paths.join(", ")}</span>}
          </div>
          {needsPassword && (
            <form className="form" style={{ marginTop: 14 }} onSubmit={(e) => (e.preventDefault(), void load(paths, masterPassword))}>
              <div className="full hint">This {source.label} file is protected with a master password.</div>
              <label>Master password</label>
              <div className="row">
                <input type="password" autoFocus value={masterPassword} onChange={(e) => setMasterPassword(e.target.value)} />
                <button type="submit" disabled={!masterPassword || busy}>
                  Open
                </button>
              </div>
            </form>
          )}
        </>
      )}

      {preview && (
        <>
          <p style={{ marginTop: 0 }}>
            Found <b>{preview.ssh}</b> SSH and <b>{preview.rdp}</b> Remote Desktop connections
            {preview.folders > 0 && <> in {preview.folders} folder{preview.folders > 1 ? "s" : ""}</>}
            {preview.credentials > 0 && <>, with {preview.credentials} credential{preview.credentials > 1 ? "s" : ""}</>}.
          </p>
          <div className="form">
            <label>Put them in</label>
            <input type="text" value={folderName} onChange={(e) => setFolderName(e.target.value)} />
            {preview.lockedPasswords > 0 && (
              <>
                <span />
                <span className="hint">
                  This export includes {preview.lockedPasswords} saved password{preview.lockedPasswords > 1 ? "s" : ""}, encrypted
                  with the master password used when it was made. Without it, the connections come without their passwords.
                </span>
                <label>Master password</label>
                <form className="row" onSubmit={(e) => (e.preventDefault(), void load(paths, masterPassword))}>
                  <input type="password" value={masterPassword} onChange={(e) => setMasterPassword(e.target.value)} />
                  <button type="submit" disabled={!masterPassword || busy}>
                    Unlock
                  </button>
                </form>
              </>
            )}
            {preview.passwords > 0 && (
              <>
                <span />
                <label className="check">
                  <input type="checkbox" checked={importPasswords} onChange={(e) => setImportPasswords(e.target.checked)} />
                  Save {preview.passwords} password{preview.passwords > 1 ? "s" : ""} in the encrypted vault
                </label>
                {passwordsBlocked && (
                  <>
                    <span />
                    <span className="warn-box">
                      The vault is {vault.exists ? "locked" : "not set up yet"}.{" "}
                      <button className="small" onClick={onOpenVault}>
                        {vault.exists ? "Unlock…" : "Create vault…"}
                      </button>
                    </span>
                  </>
                )}
              </>
            )}
          </div>
          {preview.warnings.length > 0 && (
            <div className="warn-box" style={{ marginTop: 12 }}>
              {preview.warnings.map((w, i) => (
                <div key={i}>{w}</div>
              ))}
            </div>
          )}
          <div style={{ maxHeight: 260, overflow: "auto", marginTop: 12, border: "1px solid var(--border)", borderRadius: 6 }}>
            <table className="grid">
              <thead>
                <tr>
                  <th />
                  <th>Name</th>
                  <th>Host</th>
                  <th>Folder</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r, i) => (
                  <tr key={i}>
                    <td>
                      <span className={"badge " + r.protocol}>{r.protocol.toUpperCase()}</span>
                    </td>
                    <td>
                      {r.name} {r.hasPassword && <span className="hint" title="Password included">🔑</span>}
                    </td>
                    <td className="mono">{r.host}</td>
                    <td className="hint">{r.folder}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button className="small ghost" style={{ marginTop: 8 }} onClick={() => setPreview(null)}>
            ← Choose another file
          </button>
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
