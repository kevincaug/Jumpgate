import { useMemo, useState } from "react";
import { folderPath, gatewayCandidates } from "../lib/tree";
import { DEFAULT_PORT, newId, type Connection, type Document, type Tunnel, type TunnelKind } from "../lib/types";
import type { TermScheme } from "../lib/terminalSchemes";
import { ColorPicker } from "./ColorPicker";
import { Modal } from "./Modal";

interface Props {
  doc: Document;
  initial: Connection;
  isNew: boolean;
  onSave: (c: Connection) => void;
  onCancel: () => void;
  onManageCredentials: () => void;
  /** Terminal colour schemes (built-in and custom) for the per-connection override. */
  schemes: TermScheme[];
}

type Section = "general" | "ssh" | "rdp" | "tunnels" | "notes";

const numOrNull = (v: string): number | null => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function ConnectionEditor({ doc, initial, isNew, onSave, onCancel, onManageCredentials, schemes }: Props) {
  const [c, setC] = useState<Connection>(initial);
  const [section, setSection] = useState<Section>("general");
  const set = (patch: Partial<Connection>) => setC((prev) => ({ ...prev, ...patch }));
  const setSsh = (patch: Partial<Connection["ssh"]>) => setC((p) => ({ ...p, ssh: { ...p.ssh, ...patch } }));
  const setRdp = (patch: Partial<Connection["rdp"]>) => setC((p) => ({ ...p, rdp: { ...p.rdp, ...patch } }));

  const gateways = useMemo(() => gatewayCandidates(doc, c.id), [doc, c.id]);
  const folders = useMemo(
    () => doc.folders.map((f) => ({ id: f.id, path: folderPath(doc, f.id) })).sort((a, b) => a.path.localeCompare(b.path)),
    [doc],
  );
  const credential = doc.credentials.find((x) => x.id === c.credentialId);
  const valid = c.host.trim() !== "";

  const setTunnel = (id: string, patch: Partial<Tunnel>) =>
    setSsh({ tunnels: c.ssh.tunnels.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
  const addTunnel = (kind: TunnelKind) =>
    setSsh({
      tunnels: [
        ...c.ssh.tunnels,
        { id: newId(), kind, bindHost: "127.0.0.1", bindPort: kind === "dynamic" ? 1080 : 0, destHost: "localhost", destPort: 0, autoStart: true },
      ],
    });

  const save = () => {
    if (!valid) return;
    onSave({ ...c, name: c.name.trim() || c.host.trim(), host: c.host.trim() });
  };

  const sections: [Section, string][] = [
    ["general", "General"],
    ...(c.protocol === "ssh"
      ? ([
          ["ssh", "Terminal"],
          ["tunnels", `Tunnels${c.ssh.tunnels.length ? ` (${c.ssh.tunnels.length})` : ""}`],
        ] as [Section, string][])
      : ([["rdp", "Display"]] as [Section, string][])),
    ["notes", "Notes"],
  ];

  return (
    <Modal
      wide
      title={`${isNew ? "New" : "Edit"} ${c.protocol.toUpperCase()} connection`}
      onClose={onCancel}
      footer={
        <>
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" disabled={!valid} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="subtabs">
        {sections.map(([id, label]) => (
          <button key={id} className={section === id ? "active" : ""} onClick={() => setSection(id)}>
            {label}
          </button>
        ))}
      </div>

      {section === "general" && (
        <form className="form" onSubmit={(e) => (e.preventDefault(), save())}>
          <label>Name</label>
          <input type="text" value={c.name} placeholder={c.host || "Display name"} onChange={(e) => set({ name: e.target.value })} autoFocus />
          <label>Protocol</label>
          <select value={c.protocol} onChange={(e) => set({ protocol: e.target.value as Connection["protocol"] })}>
            <option value="ssh">SSH</option>
            <option value="rdp">RDP (Remote Desktop)</option>
          </select>
          <label>Host</label>
          <div className="row">
            <input type="text" value={c.host} placeholder="hostname or IP" onChange={(e) => set({ host: e.target.value })} />
            <input
              type="number"
              style={{ maxWidth: 90 }}
              value={c.port ?? ""}
              placeholder={String(DEFAULT_PORT[c.protocol])}
              onChange={(e) => set({ port: numOrNull(e.target.value) })}
            />
          </div>
          <label>Folder</label>
          <select value={c.parentId ?? ""} onChange={(e) => set({ parentId: e.target.value || null })}>
            <option value="">(top level)</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.path}
              </option>
            ))}
          </select>
          <label>Credential</label>
          <div className="row">
            <select value={c.credentialId ?? ""} onChange={(e) => set({ credentialId: e.target.value || null })}>
              <option value="">None (ask when connecting)</option>
              {doc.credentials.map((cr) => (
                <option key={cr.id} value={cr.id}>
                  {cr.name || cr.username} {cr.username && cr.name ? `(${cr.username})` : ""}
                </option>
              ))}
            </select>
            <button type="button" onClick={onManageCredentials}>
              Manage…
            </button>
          </div>
          <label>Username</label>
          <input
            type="text"
            value={c.username ?? ""}
            placeholder={credential?.username ? `${credential.username} (from credential)` : "username"}
            onChange={(e) => set({ username: e.target.value || null })}
          />
          {c.protocol === "rdp" && (
            <>
              <label>Domain</label>
              <input type="text" value={c.rdp.domain ?? ""} placeholder="optional" onChange={(e) => setRdp({ domain: e.target.value || null })} />
            </>
          )}
          <label>Colour</label>
          <ColorPicker value={c.color} onChange={(color) => set({ color })} noneLabel="Use the folder's colour" />
          <label>Connect through</label>
          <select value={c.gatewayId ?? ""} onChange={(e) => set({ gatewayId: e.target.value || null })}>
            <option value="">Direct connection</option>
            {gateways.map((g) => (
              <option key={g.id} value={g.id}>
                SSH: {g.name || g.host}
              </option>
            ))}
          </select>
          <span />
          <span className="hint">
            {c.protocol === "rdp"
              ? "Pick an SSH connection to tunnel Remote Desktop through it (jump host / bastion)."
              : "Pick another SSH connection to use as a jump host (like ssh -J)."}
          </span>
        </form>
      )}

      {section === "ssh" && (
        <div className="form">
          <label>Terminal type</label>
          <input type="text" value={c.ssh.term} onChange={(e) => setSsh({ term: e.target.value })} />
          <label>Font size</label>
          <input
            type="number"
            value={c.ssh.fontSize ?? ""}
            placeholder="14"
            onChange={(e) => setSsh({ fontSize: numOrNull(e.target.value) })}
          />
          <label>Colour scheme</label>
          <select value={c.ssh.scheme ?? ""} onChange={(e) => setSsh({ scheme: e.target.value || null })}>
            <option value="">Use the app setting (light/dark)</option>
            {schemes.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <span />
          <span className="hint">For example a red-tinted scheme for production servers.</span>
          <label>Keep-alive (s)</label>
          <input
            type="number"
            value={c.ssh.keepaliveSecs}
            onChange={(e) => setSsh({ keepaliveSecs: Math.max(0, parseInt(e.target.value, 10) || 0) })}
          />
          <label>Run on connect</label>
          <input
            type="text"
            value={c.ssh.startupCommand ?? ""}
            placeholder="optional command, e.g. sudo -i"
            onChange={(e) => setSsh({ startupCommand: e.target.value || null })}
          />
          <label>SSH agent</label>
          <label className="check">
            <input type="checkbox" checked={c.ssh.useAgent} onChange={(e) => setSsh({ useAgent: e.target.checked })} />
            Log in with the agent's keys (ssh-agent, Pageant)
          </label>
          <span />
          <label className="check">
            <input
              type="checkbox"
              checked={c.ssh.forwardAgent}
              onChange={(e) => setSsh({ forwardAgent: e.target.checked })}
            />
            Forward the agent to the server (ssh -A)
          </label>
          <span />
          <span className="hint">
            {c.ssh.forwardAgent
              ? "Lets git or ssh on the server use your keys. Only for servers you trust: whoever controls the server can use your keys while you are connected."
              : "The agent's keys are tried after this connection's own key or password. Choose the agent in Settings → SSH."}
          </span>
        </div>
      )}

      {section === "tunnels" && (
        <div>
          <p className="hint" style={{ marginTop: 0 }}>
            Local: listen on this computer and forward through the server. Remote: the server listens and forwards
            back here. SOCKS: a local proxy whose traffic leaves from the server.
          </p>
          {c.ssh.tunnels.length > 0 && (
            <table className="grid">
              <thead>
                <tr>
                  <th style={{ width: 90 }}>Type</th>
                  <th>Listen address</th>
                  <th style={{ width: 80 }}>Port</th>
                  <th>Destination</th>
                  <th style={{ width: 80 }}>Port</th>
                  <th style={{ width: 50 }}>Auto</th>
                  <th style={{ width: 30 }} />
                </tr>
              </thead>
              <tbody>
                {c.ssh.tunnels.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <select value={t.kind} onChange={(e) => setTunnel(t.id, { kind: e.target.value as TunnelKind })}>
                        <option value="local">Local</option>
                        <option value="remote">Remote</option>
                        <option value="dynamic">SOCKS</option>
                      </select>
                    </td>
                    <td>
                      <input type="text" value={t.bindHost} onChange={(e) => setTunnel(t.id, { bindHost: e.target.value })} />
                    </td>
                    <td>
                      <input type="number" value={t.bindPort || ""} onChange={(e) => setTunnel(t.id, { bindPort: numOrNull(e.target.value) ?? 0 })} />
                    </td>
                    <td>
                      <input
                        type="text"
                        disabled={t.kind === "dynamic"}
                        value={t.kind === "dynamic" ? "" : t.destHost}
                        onChange={(e) => setTunnel(t.id, { destHost: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        disabled={t.kind === "dynamic"}
                        value={t.kind === "dynamic" ? "" : t.destPort || ""}
                        onChange={(e) => setTunnel(t.id, { destPort: numOrNull(e.target.value) ?? 0 })}
                      />
                    </td>
                    <td style={{ textAlign: "center" }}>
                      <input type="checkbox" checked={t.autoStart} onChange={(e) => setTunnel(t.id, { autoStart: e.target.checked })} />
                    </td>
                    <td>
                      <button className="ghost small" title="Remove" onClick={() => setSsh({ tunnels: c.ssh.tunnels.filter((x) => x.id !== t.id) })}>
                        ✕
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
            <button onClick={() => addTunnel("local")}>+ Local</button>
            <button onClick={() => addTunnel("remote")}>+ Remote</button>
            <button onClick={() => addTunnel("dynamic")}>+ SOCKS proxy</button>
          </div>
        </div>
      )}

      {section === "rdp" && (
        <div className="form">
          <label>Resolution</label>
          <div className="row">
            <input type="number" value={c.rdp.width ?? ""} placeholder="auto" onChange={(e) => setRdp({ width: numOrNull(e.target.value) })} />
            <span>×</span>
            <input type="number" value={c.rdp.height ?? ""} placeholder="auto" onChange={(e) => setRdp({ height: numOrNull(e.target.value) })} />
          </div>
          <span />
          <span className="hint">Leave empty to match the size of the tab.</span>
          <label>When resized</label>
          <select value={c.rdp.resizeMode} onChange={(e) => setRdp({ resizeMode: e.target.value as Connection["rdp"]["resizeMode"] })}>
            <option value="resize">Change the remote resolution</option>
            <option value="fit">Scale the picture to fit</option>
            <option value="fixed">Keep size (scroll)</option>
          </select>
          <span />
          <label className="check">
            <input type="checkbox" checked={c.rdp.clipboard} onChange={(e) => setRdp({ clipboard: e.target.checked })} />
            Share clipboard text
          </label>
          <span />
          <label className="check">
            <input
              type="checkbox"
              checked={c.rdp.ignoreCertificate}
              onChange={(e) => setRdp({ ignoreCertificate: e.target.checked })}
            />
            Don't ask about the server certificate
          </label>
        </div>
      )}

      {section === "notes" && (
        <textarea
          style={{ width: "100%", minHeight: 220, fontFamily: "var(--font)", fontSize: 13 }}
          value={c.notes}
          onChange={(e) => set({ notes: e.target.value })}
          placeholder="Anything worth remembering about this server"
        />
      )}
    </Modal>
  );
}
