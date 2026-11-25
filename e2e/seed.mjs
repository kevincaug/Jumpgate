// Writes a connections.json pointing at the servers from setup-servers.sh.
import { writeFileSync } from "node:fs";
import { randomUUID as id } from "node:crypto";
const [out, keyPath] = process.argv.slice(2);
const folder = id(), sshd = id(), jump = id(), cred = id();
const base = (o) => ({ sort: 0, parentId: folder, port: null, username: null, credentialId: null, gatewayId: null, notes: "", ssh: {}, rdp: {}, ...o });
const doc = {
  version: 1,
  folders: [{ id: folder, name: "Lab", parentId: null, sort: 0 }],
  connections: [
    base({ id: sshd, name: "local sshd", protocol: "ssh", host: "127.0.0.1", port: 2222, username: "tester",
      ssh: { tunnels: [{ id: id(), kind: "local", bindHost: "127.0.0.1", bindPort: 15432, destHost: "127.0.0.1", destPort: 2222, autoStart: true }] } }),
    base({ id: jump, name: "via jump", protocol: "ssh", host: "localhost", port: 2222, gatewayId: sshd, credentialId: cred }),
    base({ id: id(), name: "xrdp desktop", protocol: "rdp", host: "127.0.0.1", username: "tester", rdp: { resizeMode: "resize" } }),
    base({ id: id(), name: "xrdp via ssh", protocol: "rdp", host: "127.0.0.1", username: "tester", gatewayId: jump, rdp: { resizeMode: "fit" } }),
  ],
  credentials: [{ id: cred, name: "tester key", username: "tester", kind: "privateKey", keyPath, notes: "" }],
};
writeFileSync(out, JSON.stringify(doc, null, 2));
