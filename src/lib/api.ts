import { Channel, invoke } from "@tauri-apps/api/core";
import { orderedSender } from "./orderedSend";
import type {
  Connection,
  DirEntry,
  Document,
  FieldUpdate,
  SecretStatus,
  TunnelStatus,
  VaultStatus,
} from "./types";

export interface AppInfo {
  version: string;
  dataDir: string;
  platform: string;
}

/** A status message from a session; terminal output arrives separately as bytes. */
export type SessionEvent =
  | { type: "connected" }
  | { type: "banner"; text: string }
  | { type: "closed"; exitCode: number | null };

/** How far a transfer has got (bytes and files). */
export interface Progress {
  done: number;
  total: number;
  filesDone: number;
  filesTotal: number;
  /** Still finding out what is in a folder. */
  scanning: boolean;
  /** The file being copied, relative to the transferred folder. */
  current: string;
}

/** What a finished transfer copied, and what it could not. */
export interface TransferReport {
  files: number;
  bytes: number;
  failed: { path: string; error: string }[];
  failedCount: number;
  skipped: string[];
}

export interface AgentKey {
  algorithm: string;
  fingerprint: string;
  comment: string;
  /** Which agent holds it ("ssh-agent", "Pageant", …). */
  agent: string;
  certificate: boolean;
}

/** A newer version on offer (from update_check). */
export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes: string | null;
  /** RFC 3339, as published. */
  date: string | null;
}

export interface UpdateProgress {
  done: number;
  total: number | null;
}

export const api = {
  appInfo: () => invoke<AppInfo>("app_info"),
  docLoad: () => invoke<Document>("doc_load"),
  docSave: (doc: Document) => invoke<void>("doc_save", { doc }),

  vaultStatus: () => invoke<VaultStatus>("vault_status"),
  vaultCreate: (password: string, remember: boolean) => invoke<VaultStatus>("vault_create", { password, remember }),
  vaultUnlock: (password: string, remember: boolean) => invoke<VaultStatus>("vault_unlock", { password, remember }),
  vaultLock: (forgetDevice: boolean) => invoke<VaultStatus>("vault_lock", { forgetDevice }),
  vaultChangePassword: (current: string, newPassword: string) =>
    invoke<void>("vault_change_password", { current, newPassword }),
  secretStatus: (credentialId: string) => invoke<SecretStatus>("secret_status", { credentialId }),
  secretUpdate: (
    credentialId: string,
    update: { password: FieldUpdate; privateKey: FieldUpdate; passphrase: FieldUpdate },
  ) => invoke<void>("secret_update", { credentialId, update }),
  promptRespond: (id: string, value: unknown) => invoke<void>("prompt_respond", { id, value }),

  sshOpen: (
    sessionId: string,
    connectionId: string,
    cols: number,
    rows: number,
    onData: (bytes: Uint8Array) => void,
    onEvent: (ev: SessionEvent) => void,
    /** A quick-connect connection that is not in the document. */
    adhoc?: Connection,
  ) => {
    const channel = new Channel<ArrayBuffer | SessionEvent>();
    channel.onmessage = (msg) => {
      if (msg instanceof ArrayBuffer) onData(new Uint8Array(msg));
      else onEvent(msg);
    };
    return invoke<void>("ssh_open", { sessionId, connectionId, cols, rows, onEvent: channel, adhoc: adhoc ?? null });
  },
  sessionLogStart: (sessionId: string, path: string, header: string) =>
    invoke<void>("session_log_start", { sessionId, path, header }),
  sessionLogStop: (sessionId: string) => invoke<void>("session_log_stop", { sessionId }),
  /** Sends terminal input; it reaches the session in the order it was sent. */
  sshInput: orderedSender<string>((sessionId, parts) => invoke<void>("ssh_input", { sessionId, data: parts.join("") })),
  sshResize: (sessionId: string, cols: number, rows: number) => invoke<void>("ssh_resize", { sessionId, cols, rows }),
  sessionClose: (sessionId: string) => invoke<void>("session_close", { sessionId }),
  /** Keys offered by the SSH agent at `path` (empty: the system's agent). */
  sshAgentKeys: (path: string) => invoke<AgentKey[]>("ssh_agent_keys", { path }),
  tunnelList: (sessionId: string) => invoke<TunnelStatus[]>("tunnel_list", { sessionId }),
  tunnelSet: (sessionId: string, tunnelId: string, active: boolean) =>
    invoke<void>("tunnel_set", { sessionId, tunnelId, active }),

  sftpHome: (sessionId: string) => invoke<string>("sftp_home", { sessionId }),
  sftpList: (sessionId: string, path: string) => invoke<DirEntry[]>("sftp_list", { sessionId, path }),
  sftpMkdir: (sessionId: string, path: string) => invoke<void>("sftp_mkdir", { sessionId, path }),
  sftpRename: (sessionId: string, from: string, to: string) => invoke<void>("sftp_rename", { sessionId, from, to }),
  sftpRemove: (sessionId: string, path: string) => invoke<void>("sftp_remove", { sessionId, path }),
  /** Copies a remote file or folder to `local` (the path of the copy). */
  sftpDownload: (sessionId: string, transferId: string, remote: string, local: string, onProgress: (p: Progress) => void) => {
    const ch = new Channel<Progress>();
    ch.onmessage = onProgress;
    return invoke<TransferReport>("sftp_download", { sessionId, transferId, remote, local, onProgress: ch });
  },
  /** Copies a local file or folder to `remote` (the path of the copy). */
  sftpUpload: (sessionId: string, transferId: string, local: string, remote: string, onProgress: (p: Progress) => void) => {
    const ch = new Channel<Progress>();
    ch.onmessage = onProgress;
    return invoke<TransferReport>("sftp_upload", { sessionId, transferId, local, remote, onProgress: ch });
  },
  sftpCancel: (transferId: string) => invoke<void>("sftp_cancel", { transferId }),
  localPathExists: (path: string) => invoke<boolean>("local_path_exists", { path }),

  /** A newer version, or null when this is the latest. */
  updateCheck: () => invoke<UpdateInfo | null>("update_check"),
  /** Downloads the update from the last check and verifies its signature. */
  updateDownload: (onProgress: (p: UpdateProgress) => void) => {
    const ch = new Channel<UpdateProgress>();
    ch.onmessage = onProgress;
    return invoke<void>("update_download", { onProgress: ch });
  },
  /** Installs the downloaded update and restarts the app. */
  updateInstall: () => invoke<void>("update_install"),
};

/** Tauri rejects with the error string from the backend. */
export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
