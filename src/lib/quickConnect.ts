import { newConnection, type Connection, type Protocol } from "./types";

export interface QuickTarget {
  protocol: Protocol;
  host: string;
  port: number | null;
  username: string | null;
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Reads `[ssh://|rdp://|ssh |rdp ][user@]host[:port]` (IPv6 as `[addr]:port`).
 * Returns null for text that does not look like an address, so plain search
 * words ("prod") are not mistaken for host names.
 */
export function parseQuickConnect(input: string): QuickTarget | null {
  let s = input.trim();
  let protocol: Protocol | null = null;
  const prefix = /^(ssh|rdp)(:\/\/|\s+)/i.exec(s);
  if (prefix) {
    protocol = prefix[1].toLowerCase() as Protocol;
    s = s.slice(prefix[0].length).trim();
  }
  if (!s || /\s/.test(s)) return null;
  let username: string | null = null;
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    username = s.slice(0, at) || null;
    s = s.slice(at + 1);
  }
  let host = s;
  let port: number | null = null;
  const v6 = /^\[([0-9a-fA-F:.]+)\](?::(\d+))?$/.exec(s);
  if (v6) {
    host = v6[1];
    port = v6[2] ? Number(v6[2]) : null;
  } else {
    const m = /^([^:]+)(?::(\d+))?$/.exec(s);
    if (!m) return null;
    host = m[1];
    port = m[2] ? Number(m[2]) : null;
    if (!HOST.test(host)) return null;
  }
  if (port !== null && (port < 1 || port > 65535)) return null;
  // Without a prefix, a user name or port, it must look like a host name or IP.
  const looksLikeHost = v6 || host.includes(".") || host === "localhost";
  if (!protocol && !username && port === null && !looksLikeHost) return null;
  return { protocol: protocol ?? (port === 3389 ? "rdp" : "ssh"), host, port, username };
}

export function describeTarget(t: QuickTarget): string {
  const host = t.host.includes(":") ? `[${t.host}]` : t.host;
  return `${t.username ? t.username + "@" : ""}${host}${t.port ? ":" + t.port : ""}`;
}

/** A connection that exists only for this session (not saved). */
export function adhocConnection(t: QuickTarget): Connection {
  const c = newConnection(t.protocol, null);
  return {
    ...c,
    adhoc: true,
    name: describeTarget(t),
    host: t.host,
    port: t.port,
    username: t.username,
  };
}

export function isAdhoc(c: Connection): boolean {
  return !!c.adhoc;
}
