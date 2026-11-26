// Mirrors the Rust model in crates/ca-core/src/model.rs (serde camelCase).

export type Protocol = "ssh" | "rdp";
export type TunnelKind = "local" | "remote" | "dynamic";
export type RdpResizeMode = "resize" | "fit" | "fixed";
export type CredentialKind = "password" | "privateKey";

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  sort: number;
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

export interface Document {
  version: number;
  folders: Folder[];
  connections: Connection[];
  credentials: Credential[];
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
    ssh: { term: "xterm-256color", keepaliveSecs: 30, startupCommand: null, fontSize: null, tunnels: [] },
    rdp: { domain: null, width: null, height: null, resizeMode: "resize", clipboard: true, ignoreCertificate: false },
  };
}

export function newCredential(): Credential {
  return { id: newId(), name: "", username: "", kind: "password", keyPath: null, notes: "" };
}
