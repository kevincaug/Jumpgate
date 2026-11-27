import { useState } from "react";
import { api, errorText, type UpdateInfo, type UpdateProgress } from "../lib/api";
import { formatSize } from "../lib/files";
import { sessionWarning } from "../lib/updates";
import { Modal } from "./Modal";

type Phase = { step: "ask" } | { step: "downloading"; progress: UpdateProgress | null } | { step: "installing" } | { step: "error"; error: string };

/** Offers a newer version; installing downloads it, verifies it and restarts the app. */
export function UpdateDialog({ info, openSessions, onClose }: { info: UpdateInfo; openSessions: number; onClose(): void }) {
  const [phase, setPhase] = useState<Phase>({ step: "ask" });
  const busy = phase.step === "downloading" || phase.step === "installing";
  const warning = sessionWarning(openSessions);

  const install = async () => {
    setPhase({ step: "downloading", progress: null });
    try {
      await api.updateDownload((progress) => setPhase({ step: "downloading", progress }));
      setPhase({ step: "installing" });
      await api.updateInstall(); // restarts the app when it succeeds
    } catch (e) {
      setPhase({ step: "error", error: errorText(e) });
    }
  };

  const p = phase.step === "downloading" ? phase.progress : null;
  return (
    <Modal
      title="Update available"
      onClose={busy ? undefined : onClose}
      footer={
        phase.step === "error" ? (
          <button onClick={onClose}>Close</button>
        ) : (
          <>
            <button onClick={onClose} disabled={busy}>
              Later
            </button>
            <button className="primary" onClick={() => void install()} disabled={busy}>
              Install and restart
            </button>
          </>
        )
      }
    >
      <p style={{ marginTop: 0 }}>
        Version {info.version} is available (you have {info.currentVersion}).
      </p>
      {info.notes && <div className="update-notes">{info.notes}</div>}
      {warning && phase.step === "ask" && <p className="warn-text">{warning} Save your work first.</p>}
      {phase.step === "downloading" && (
        <div className="update-progress">
          <div className="progress">
            <div style={{ width: `${p?.total ? (p.done / p.total) * 100 : 0}%` }} />
          </div>
          <span className="hint">
            Downloading… {p ? (p.total ? `${formatSize(p.done)} of ${formatSize(p.total)}` : formatSize(p.done)) : ""}
          </span>
        </div>
      )}
      {phase.step === "installing" && <p className="hint">Installing… the app will restart.</p>}
      {phase.step === "error" && (
        <p className="error-text" role="alert">
          {phase.error}
        </p>
      )}
    </Modal>
  );
}
