import { confirm, open } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { api, errorText } from "../lib/api";
import { newCredential, type Credential, type Document, type FieldUpdate, type SecretStatus, type VaultStatus } from "../lib/types";
import { Modal } from "./Modal";

interface Props {
  doc: Document;
  vault: VaultStatus;
  onSaveCredential: (c: Credential) => Promise<void>;
  onDeleteCredential: (c: Credential) => void;
  onOpenVault: () => void;
  onClose: () => void;
}

/** One secret input: empty keeps what is stored; "Clear" removes it. */
interface SecretField {
  value: string;
  clear: boolean;
}
const emptyField = (): SecretField => ({ value: "", clear: false });
const toUpdate = (f: SecretField): FieldUpdate => (f.value ? { set: f.value } : f.clear ? "clear" : "keep");

export function CredentialsDialog({ doc, vault, onSaveCredential, onDeleteCredential, onOpenVault, onClose }: Props) {
  const [selectedId, setSelectedId] = useState<string | null>(doc.credentials[0]?.id ?? null);
  const [draft, setDraft] = useState<Credential | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [stored, setStored] = useState<SecretStatus | null>(null);
  const [password, setPassword] = useState(emptyField);
  const [privateKey, setPrivateKey] = useState(emptyField);
  const [passphrase, setPassphrase] = useState(emptyField);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const select = (c: Credential | null, fresh = false) => {
    setSelectedId(c?.id ?? null);
    setDraft(c ? { ...c } : null);
    setIsNew(fresh);
    setPassword(emptyField());
    setPrivateKey(emptyField());
    setPassphrase(emptyField());
    setError(null);
    setStored(null);
  };

  useEffect(() => {
    if (!draft) select(doc.credentials.find((c) => c.id === selectedId) ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!draft || isNew || !vault.unlocked) return;
    api.secretStatus(draft.id).then(setStored, () => setStored(null));
  }, [draft?.id, isNew, vault.unlocked]); // eslint-disable-line react-hooks/exhaustive-deps

  const usedBy = (id: string) => doc.connections.filter((c) => c.credentialId === id);
  const hasSecretInput = [password, privateKey, passphrase].some((f) => f.value || f.clear);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const cred = { ...draft, name: draft.name.trim() || draft.username || "Credential" };
      await onSaveCredential(cred);
      if (hasSecretInput) {
        await api.secretUpdate(cred.id, {
          password: toUpdate(password),
          privateKey: toUpdate(privateKey),
          passphrase: toUpdate(passphrase),
        });
      }
      select(cred);
      if (vault.unlocked) setStored(await api.secretStatus(cred.id));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const browseKey = async () => {
    const path = await open({ title: "Choose a private key", multiple: false, directory: false });
    if (typeof path === "string" && draft) setDraft({ ...draft, keyPath: path });
  };

  const secretInput = (label: string, field: SecretField, setField: (f: SecretField) => void, has: boolean | undefined, multiline = false) => (
    <>
      <label>{label}</label>
      <div className="row" style={multiline ? { alignItems: "flex-start" } : undefined}>
        {multiline ? (
          <textarea
            rows={5}
            style={{ flex: 1 }}
            value={field.value}
            disabled={!vault.unlocked}
            placeholder={field.clear ? "(will be removed)" : has ? "Stored in the vault. Paste a key to replace it." : "-----BEGIN OPENSSH PRIVATE KEY-----"}
            onChange={(e) => setField({ value: e.target.value, clear: false })}
          />
        ) : (
          <input
            type="password"
            value={field.value}
            disabled={!vault.unlocked}
            placeholder={field.clear ? "(will be removed)" : has ? "•••••••• stored (type to replace)" : ""}
            onChange={(e) => setField({ value: e.target.value, clear: false })}
          />
        )}
        {has && !field.clear && (
          <button type="button" className="small" onClick={() => setField({ value: "", clear: true })}>
            Clear
          </button>
        )}
      </div>
    </>
  );

  return (
    <Modal wide title="Credentials" onClose={onClose} footer={<button onClick={onClose}>Close</button>}>
      {!vault.unlocked && (
        <div className="warn-box" style={{ marginBottom: 12, display: "flex", gap: 10, alignItems: "center" }}>
          <span style={{ flex: 1 }}>
            {vault.exists
              ? "The vault is locked. Unlock it to view or change saved passwords and keys."
              : "Set a master password to store passwords and keys in an encrypted vault."}
          </span>
          <button onClick={onOpenVault}>{vault.exists ? "Unlock…" : "Create vault…"}</button>
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "200px 1fr", gap: 16, minHeight: 320 }}>
        <div style={{ borderRight: "1px solid var(--border)", paddingRight: 12, display: "flex", flexDirection: "column", gap: 4 }}>
          <button onClick={() => select(newCredential(), true)}>+ New credential</button>
          <div style={{ overflow: "auto", marginTop: 6 }}>
            {doc.credentials.map((c) => (
              <div
                key={c.id}
                className={"tree-row" + (selectedId === c.id && !isNew ? " selected" : "")}
                style={{ paddingLeft: 8 }}
                onClick={() => select(c)}
              >
                <span className="label">{c.name || c.username}</span>
                <span className="sub">{c.kind === "privateKey" ? "key" : "password"}</span>
              </div>
            ))}
            {doc.credentials.length === 0 && <div className="hint">No credentials yet.</div>}
          </div>
        </div>
        <div>
          {draft ? (
            <form className="form" onSubmit={(e) => (e.preventDefault(), save())}>
              <label>Name</label>
              <input type="text" value={draft.name} placeholder="e.g. Prod admin" onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
              <label>Username</label>
              <input type="text" value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} />
              <label>Type</label>
              <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as Credential["kind"] })}>
                <option value="password">Password</option>
                <option value="privateKey">SSH private key</option>
              </select>
              {draft.kind === "password" ? (
                secretInput("Password", password, setPassword, stored?.password)
              ) : (
                <>
                  <label>Key file</label>
                  <div className="row">
                    <input
                      type="text"
                      value={draft.keyPath ?? ""}
                      placeholder="~/.ssh/id_ed25519"
                      onChange={(e) => setDraft({ ...draft, keyPath: e.target.value || null })}
                    />
                    <button type="button" onClick={browseKey}>
                      Browse…
                    </button>
                  </div>
                  {secretInput("Or key text", privateKey, setPrivateKey, stored?.privateKey, true)}
                  {secretInput("Passphrase", passphrase, setPassphrase, stored?.passphrase)}
                  <span />
                  <span className="hint">Leave the passphrase empty to be asked when connecting.</span>
                </>
              )}
              {error && <div className="full error-text">{error}</div>}
              <div className="full" style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                {!isNew && (
                  <button
                    type="button"
                    className="danger"
                    style={{ marginRight: "auto" }}
                    onClick={() => {
                      const n = usedBy(draft.id).length;
                      void (async () => {
                        if (n > 0 && !(await confirm(`${n} connection(s) use this credential and will ask for a password instead. Delete it?`, { kind: "warning" }))) return;
                        onDeleteCredential(draft);
                        select(null);
                      })();
                    }}
                  >
                    Delete
                  </button>
                )}
                <button type="submit" className="primary" disabled={busy}>
                  {isNew ? "Create" : "Save"}
                </button>
              </div>
              {!isNew && usedBy(draft.id).length > 0 && (
                <div className="full hint">Used by: {usedBy(draft.id).map((c) => c.name).join(", ")}</div>
              )}
            </form>
          ) : (
            <div className="hint">Select a credential or create a new one.</div>
          )}
        </div>
      </div>
    </Modal>
  );
}
