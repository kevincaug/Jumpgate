import { useState } from "react";
import type { PromptRequest } from "../lib/types";
import { Modal } from "./Modal";

interface Props {
  prompt: PromptRequest;
  tabTitle?: string;
  onAnswer: (value: unknown) => void;
}

/** Host-key confirmation, password / passphrase entry, and
 * keyboard-interactive (e.g. one-time code) prompts. */
export function PromptDialog({ prompt, tabTitle, onAnswer }: Props) {
  const [values, setValues] = useState<string[]>(() =>
    prompt.kind === "keyboardInteractive" ? prompt.data.prompts.map(() => "") : [""],
  );
  const [save, setSave] = useState(true);
  const cancel = () => onAnswer(null);
  const context = tabTitle ? <span className="hint"> · {tabTitle}</span> : null;

  if (prompt.kind === "hostKey") {
    const d = prompt.data;
    return (
      <Modal
        title={<>{d.changed ? "Host key has CHANGED" : "Unknown host"}{context}</>}
        onClose={cancel}
        footer={
          <>
            <button onClick={cancel}>Cancel</button>
            <button className={d.changed ? "danger" : "primary"} onClick={() => onAnswer(true)}>
              {d.changed ? "Accept new key" : "Trust and connect"}
            </button>
          </>
        }
      >
        {d.changed ? (
          <div className="danger-box" style={{ marginBottom: 12 }}>
            The server {d.host}:{d.port} presented a different key than the one saved before. This can mean the server
            was reinstalled, or that someone is intercepting the connection. Only continue if you know why it changed.
          </div>
        ) : (
          <p style={{ marginTop: 0 }}>
            This is the first connection to <b>{d.host}</b> (port {d.port}). Check that the fingerprint matches the
            server before trusting it.
          </p>
        )}
        <div className="form">
          <label>Key type</label>
          <span className="mono">{d.algorithm}</span>
          <label>Fingerprint</label>
          <span className="mono selectable">{d.fingerprint}</span>
        </div>
      </Modal>
    );
  }

  if (prompt.kind === "rdpCertificate") {
    const d = prompt.data;
    return (
      <Modal
        title={<>{d.changed ? "Server certificate has CHANGED" : "Unverified server certificate"}{context}</>}
        onClose={cancel}
        footer={
          <>
            <button onClick={cancel}>Cancel</button>
            <button className={d.changed ? "danger" : "primary"} onClick={() => onAnswer(true)}>
              {d.changed ? "Trust new certificate" : "Trust and connect"}
            </button>
          </>
        }
      >
        {d.changed ? (
          <div className="danger-box" style={{ marginBottom: 12 }}>
            {d.host}:{d.port} presented a different certificate than before. This happens when a certificate is
            renewed, but can also mean the connection is being intercepted.
          </div>
        ) : (
          <p style={{ marginTop: 0 }}>
            This is the first connection to <b>{d.host}</b>. Remote Desktop servers usually use self-signed
            certificates; check the fingerprint if you can.
          </p>
        )}
        <div className="form">
          <label>Subject</label>
          <span className="mono selectable">{d.subject || "(none)"}</span>
          <label>Issuer</label>
          <span className="mono selectable">{d.issuer || "(none)"}</span>
          <label>Valid until</label>
          <span className="mono">{d.notAfter}</span>
          <label>SHA-256</label>
          <span className="mono selectable">{d.fingerprint}</span>
        </div>
      </Modal>
    );
  }

  if (prompt.kind === "secret") {
    const d = prompt.data;
    const isPass = d.kind === "keyPassphrase";
    const canSave = d.saveTo?.vault === "unlocked";
    const submit = () => onAnswer(d.saveTo ? { value: values[0], save: canSave && save } : values[0]);
    return (
      <Modal
        title={<>{isPass ? "Private key passphrase" : "Password"}{context}</>}
        onClose={cancel}
        footer={
          <>
            <button onClick={cancel}>Cancel</button>
            <button className="primary" onClick={submit}>
              Continue
            </button>
          </>
        }
      >
        <form className="form" onSubmit={(e) => (e.preventDefault(), submit())}>
          {d.retry && <div className="full error-text">{isPass ? "Wrong passphrase, try again." : "Login failed, try again."}</div>}
          <div className="full hint">
            {isPass ? `The key for ${d.username}@${d.host} is encrypted.` : `Log in to ${d.host} as ${d.username}.`}
          </div>
          <label>{isPass ? "Passphrase" : "Password"}</label>
          <input type="password" autoFocus value={values[0]} onChange={(e) => setValues([e.target.value])} />
          {d.saveTo && (
            <>
              <span />
              {canSave ? (
                <label className="check">
                  <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
                  Save to credential “{d.saveTo.credential}” once it works
                </label>
              ) : (
                <span className="hint">
                  {d.saveTo.vault === "locked"
                    ? `Unlock the vault to save this to “${d.saveTo.credential}”.`
                    : `Create a vault (under Credentials) to save this to “${d.saveTo.credential}”.`}
                </span>
              )}
            </>
          )}
        </form>
      </Modal>
    );
  }

  const d = prompt.data;
  const submit = () => onAnswer(values);
  return (
    <Modal
      title={<>{d.name || "Authentication"}{context}</>}
      onClose={cancel}
      footer={
        <>
          <button onClick={cancel}>Cancel</button>
          <button className="primary" onClick={submit}>
            Continue
          </button>
        </>
      }
    >
      <form className="form" onSubmit={(e) => (e.preventDefault(), submit())}>
        <div className="full hint">{d.instructions || `The server ${d.host} asks:`}</div>
        {d.prompts.map((p, i) => (
          <div key={i} style={{ display: "contents" }}>
            <label>{p.prompt.replace(/:\s*$/, "")}</label>
            <input
              type={p.echo ? "text" : "password"}
              autoFocus={i === 0}
              value={values[i]}
              onChange={(e) => setValues((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
            />
          </div>
        ))}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
