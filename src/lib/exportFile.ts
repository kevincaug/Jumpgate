/** What an export holds (the `export_summary` / `export_write` commands). */
export interface ExportSummary {
  name: string;
  folders: number;
  connections: number;
  credentials: number;
  snippets: number;
  /** Credentials with a saved password or key that can be included. */
  passwords: number;
  vaultUnlocked: boolean;
  jumpHostsFromElsewhere: string[];
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "4 connections in 1 folder, with 2 credentials and 1 snippet". */
export function exportCounts(s: ExportSummary): string {
  if (s.connections === 0) return "Nothing to export: there are no connections here";
  let text = count(s.connections, "connection");
  if (s.folders > 0) text += ` in ${count(s.folders, "folder")}`;
  const extras = [s.credentials > 0 && count(s.credentials, "credential"), s.snippets > 0 && count(s.snippets, "snippet")].filter(Boolean);
  if (extras.length) text += `, with ${extras.join(" and ")}`;
  return text;
}

/** A file name for the export of `name`, without characters file systems refuse. */
export function exportFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").trim();
  return `${safe || "Jumpgate"}.jumpgate`;
}
