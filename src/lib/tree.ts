import type { Connection, Document, Folder } from "./types";

export type TreeNode =
  | { type: "folder"; folder: Folder; children: TreeNode[] }
  | { type: "connection"; connection: Connection };

const byName = (a: { sort: number; name: string }, b: { sort: number; name: string }) =>
  a.sort - b.sort || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

export function connectionMatches(c: Connection, q: string): boolean {
  const hay = [c.name, c.host, c.username ?? "", c.notes].join("\n").toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

/** Builds the folder tree. With a query, keeps only matching connections and
 * the folders leading to them (a folder whose name matches keeps everything). */
export function buildTree(doc: Document, query = ""): TreeNode[] {
  const q = query.trim();
  const build = (parentId: string | null, forceAll: boolean): TreeNode[] => {
    const folders = doc.folders.filter((f) => (f.parentId ?? null) === parentId).sort(byName);
    const conns = doc.connections.filter((c) => (c.parentId ?? null) === parentId).sort(byName);
    const nodes: TreeNode[] = [];
    for (const folder of folders) {
      const all = forceAll || (q !== "" && folder.name.toLowerCase().includes(q.toLowerCase()));
      const children = build(folder.id, all);
      if (!q || all || children.length > 0) nodes.push({ type: "folder", folder, children });
    }
    for (const connection of conns) {
      if (!q || forceAll || connectionMatches(connection, q)) nodes.push({ type: "connection", connection });
    }
    return nodes;
  };
  return build(null, false);
}

export function descendantFolderIds(doc: Document, folderId: string): Set<string> {
  const out = new Set<string>([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of doc.folders) {
      if (f.parentId && out.has(f.parentId) && !out.has(f.id)) {
        out.add(f.id);
        grew = true;
      }
    }
  }
  return out;
}

export function folderPath(doc: Document, folderId: string | null): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let id = folderId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const f = doc.folders.find((x) => x.id === id);
    if (!f) break;
    parts.unshift(f.name);
    id = f.parentId;
  }
  return parts.join(" / ");
}

/** Removes a folder with everything inside it. Gateways that pointed at a
 * removed connection are cleared. */
export function deleteFolder(doc: Document, folderId: string): Document {
  const ids = descendantFolderIds(doc, folderId);
  const removedConns = new Set(doc.connections.filter((c) => c.parentId && ids.has(c.parentId)).map((c) => c.id));
  return clearGateways(
    {
      ...doc,
      folders: doc.folders.filter((f) => !ids.has(f.id)),
      connections: doc.connections.filter((c) => !removedConns.has(c.id)),
    },
    removedConns,
  );
}

export function deleteConnection(doc: Document, id: string): Document {
  return clearGateways({ ...doc, connections: doc.connections.filter((c) => c.id !== id) }, new Set([id]));
}

function clearGateways(doc: Document, removed: Set<string>): Document {
  return {
    ...doc,
    connections: doc.connections.map((c) =>
      c.gatewayId && removed.has(c.gatewayId) ? { ...c, gatewayId: null } : c,
    ),
  };
}

/** Moves a folder or connection under `parentId` (null = root). Refuses to
 * move a folder into itself or one of its own subfolders. */
export function moveItem(doc: Document, itemId: string, parentId: string | null): Document {
  const folder = doc.folders.find((f) => f.id === itemId);
  if (folder) {
    if (parentId && descendantFolderIds(doc, itemId).has(parentId)) return doc;
    return { ...doc, folders: doc.folders.map((f) => (f.id === itemId ? { ...f, parentId } : f)) };
  }
  return { ...doc, connections: doc.connections.map((c) => (c.id === itemId ? { ...c, parentId } : c)) };
}

export function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  return list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];
}

/** Connections that `connectionId` may use as its gateway: SSH connections
 * that are not itself and do not (indirectly) go through it. */
export function gatewayCandidates(doc: Document, connectionId: string): Connection[] {
  const goesThrough = (c: Connection): boolean => {
    const seen = new Set<string>();
    let cur: Connection | undefined = c;
    while (cur && !seen.has(cur.id)) {
      if (cur.id === connectionId) return true;
      seen.add(cur.id);
      cur = cur.gatewayId ? doc.connections.find((x) => x.id === cur!.gatewayId) : undefined;
    }
    return false;
  };
  return doc.connections.filter((c) => c.protocol === "ssh" && !goesThrough(c)).sort(byName);
}

/** The colour tag that applies to a connection: its own, or the nearest folder's. */
export function effectiveColor(doc: Document, c: Connection): string | null {
  if (c.color) return c.color;
  const seen = new Set<string>();
  let id = c.parentId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const f = doc.folders.find((x) => x.id === id);
    if (!f) break;
    if (f.color) return f.color;
    id = f.parentId;
  }
  return null;
}

/** The colour a folder shows: its own, or inherited from a parent folder. */
export function folderColor(doc: Document, folderId: string): string | null {
  const seen = new Set<string>();
  let id: string | null = folderId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const f = doc.folders.find((x) => x.id === id);
    if (!f) break;
    if (f.color) return f.color;
    id = f.parentId;
  }
  return null;
}

/** All credential ids a connection needs, including those of its gateways. */
export function credentialsUsedBy(doc: Document, connectionId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = doc.connections.find((c) => c.id === connectionId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.credentialId) out.push(cur.credentialId);
    cur = cur.gatewayId ? doc.connections.find((c) => c.id === cur!.gatewayId) : undefined;
  }
  return out;
}
