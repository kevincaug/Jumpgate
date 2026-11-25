import { useState } from "react";
import { api, errorText } from "../lib/api";
import type { VaultStatus } from "../lib/types";
import { Modal } from "./Modal";

interface Props {
  status: VaultStatus;
  onDone: (s: VaultStatus) => void;
  onCancel: () => void;
  reason?: string;
}

/** Creates the vault (first run) or unlocks it. */
export function VaultDialog({ status, onDone, onCancel, reason }: Props) {
  const creating = !status.exists;
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = creating && confirm !== "" && password !== confirm;
  const canSubmit = password !== "" && (!creating || password === confirm) && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const s = creating ? await api.vaultCreate(password, remember) : await api.vaultUnlock(password, remember);
      onDone(s);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={creating ? "Create your credential vault" : "Unlock vault"}
      onClose={onCancel}
      footer={
        <>
          <button onClick={onCancel}>{creating ? "Not now" : "Skip"}</button>
          <button className="primary" disabled={!canSubmit} onClick={submit}>
            {busy ? "Working…" : creating ? "Create vault" : "Unlock"}
          </button>
        </>
      }
    >
      <form className="form" onSubmit={(e) => (e.preventDefault(), submit())}>
        <div className="full hint">
          {reason ??
            (creating
              ? "Passwords and private keys are encrypted with a master password (Argon2id + XChaCha20-Poly1305). If you forget it, saved secrets cannot be recovered."
              : "Enter your master password to use saved passwords and keys.")}
        </div>
        <label>Master password</label>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
        {creating && (
          <>
            <label>Confirm</label>
            <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </>
        )}
        <span />
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Unlock automatically on this computer (uses the system keychain)
        </label>
        {mismatch && <div className="full error-text">The passwords do not match.</div>}
        {error && <div className="full error-text">{error}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
