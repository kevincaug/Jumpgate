// Mirrors the Rust model in crates/jumpgate-core/src/model.rs (serde camelCase).

export type Protocol = "ssh" | "rdp";
export type TunnelKind = "local" | "remote" | "dynamic";
export type RdpResizeMode = "resize" | "fit" | "fixed";
export type CredentialKind = "password" | "privateKey";

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  sort: number;
  /** Colour tag (#rrggbb), inherited by everything inside. */
  color?: string | null;
}

export interface Tunnel {
  id: string;
  kind: TunnelKind;
  bindHost: string;
  bindPort: number;
  destHost: string;
  destPort: number;
  autoStart: boolean;
}

export interface SshSettings {
  term: string;
  keepaliveSecs: number;
  startupCommand: string | null;
  fontSize: number | null;
  tunnels: Tunnel[];
  /** Terminal colour scheme for this connection (overrides the app setting). */
  scheme?: string | null;
  /** Try the SSH agent's / Pageant's keys. */
  useAgent: boolean;
  /** Forward the agent to the server (ssh -A). */
  forwardAgent: boolean;
}

export interface RdpSettings {
  domain: string | null;
  width: number | null;
  height: number | null;
  resizeMode: RdpResizeMode;
  clipboard: boolean;
  ignoreCertificate: boolean;
}

export interface Connection {
  id: string;
  name: string;
  parentId: string | null;
  sort: number;
  protocol: Protocol;
  host: string;
  port: number | null;
  username: string | null;
  credentialId: string | null;
  gatewayId: string | null;
  notes: string;
  /** Colour tag (#rrggbb); when unset, the nearest folder's colour applies. */
  color?: string | null;
  favorite?: boolean;
  /** UI only: a quick-connect connection that is not saved (ignored by the backend). */
  adhoc?: boolean;
  ssh: SshSettings;
  rdp: RdpSettings;
}

export interface Credential {
  id: string;
  name: string;
  username: string;
  kind: CredentialKind;
  keyPath: string | null;
  notes: string;
}

export interface Snippet {
  id: string;
  name: string;
  text: string;
  /** Press Enter after sending. */
  run: boolean;
}

export interface Document {
  version: number;
  folders: Folder[];
  connections: Connection[];
  credentials: Credential[];
  snippets?: Snippet[];
}

export interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  remembered: boolean;
  warning?: string;
}

export interface SecretStatus {
  password: boolean;
  privateKey: boolean;
  passphrase: boolean;
}

export type FieldUpdate = "keep" | "clear" | { set: string };

export interface TunnelStatus {
  id: string;
  kind: TunnelKind;
  label: string;
  active: boolean;
  description: string | null;
  error: string | null;
}

export interface DirEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink" | "other";
  size: number;
  modified: number | null;
  permissions: number | null;
}

export interface HostKeyPrompt {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  changed: boolean;
}

export interface SecretPrompt {
  host: string;
  username: string;
  kind: "password" | "keyPassphrase";
  retry: boolean;
  hop: number;
  /** Offered when the connection uses a saved credential. */
  saveTo: { credential: string; vault: "unlocked" | "locked" | "missing" } | null;
}

export interface LoginPrompt {
  host: string;
  hop: number;
  username: string | null;
  retry: boolean;
  /** Why the last attempt failed, when known. */
  error: string | null;
  /** The credential the login would be saved to; null means a new one. */
  credential: string | null;
  vault: "unlocked" | "locked" | "missing";
  /** False for quick-connect sessions, which are not saved. */
  canSave: boolean;
}

export interface KbdPrompt {
  host: string;
  name: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
}

export interface CertPrompt {
  host: string;
  port: number;
  fingerprint: string;
  subject: string;
  issuer: string;
  notAfter: string;
  changed: boolean;
}

export type PromptRequest =
  | { id: string; sessionId: string; kind: "hostKey"; data: HostKeyPrompt }
  | { id: string; sessionId: string; kind: "secret"; data: SecretPrompt }
  | { id: string; sessionId: string; kind: "keyboardInteractive"; data: KbdPrompt }
  | { id: string; sessionId: string; kind: "rdpCertificate"; data: CertPrompt }
  | { id: string; sessionId: string; kind: "login"; data: LoginPrompt };

export const DEFAULT_PORT: Record<Protocol, number> = { ssh: 22, rdp: 3389 };

export function newId(): string {
  return crypto.randomUUID();
}

export function newConnection(protocol: Protocol, parentId: string | null): Connection {
  return {
    id: newId(),
    name: "",
    parentId,
    sort: 0,
    protocol,
    host: "",
    port: null,
    username: null,
    credentialId: null,
    gatewayId: null,
    notes: "",
    ssh: {
      term: "xterm-256color",
      keepaliveSecs: 30,
      startupCommand: null,
      fontSize: null,
      tunnels: [],
      scheme: null,
      useAgent: true,
      forwardAgent: false,
    },
    rdp: { domain: null, width: null, height: null, resizeMode: "resize", clipboard: true, ignoreCertificate: false },
  };
}

/** Colour tags offered in pickers. */
export const TAG_COLORS: { name: string; value: string }[] = [
  { name: "Red", value: "#e5484d" },
  { name: "Orange", value: "#f76b15" },
  { name: "Yellow", value: "#ffc53d" },
  { name: "Green", value: "#30a46c" },
  { name: "Teal", value: "#12a594" },
  { name: "Blue", value: "#0090ff" },
  { name: "Purple", value: "#8e4ec6" },
  { name: "Pink", value: "#d6409f" },
  { name: "Grey", value: "#8b8d98" },
];

export function newCredential(): Credential {
  return { id: newId(), name: "", username: "", kind: "password", keyPath: null, notes: "" };
}
