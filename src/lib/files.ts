// Helpers for the SFTP file panel: paths on both sides, selection, and how
// transfers are described.
import type { Progress, TransferReport } from "./api";

/** Joins remote (always `/`-separated) paths. */
export const remoteJoin = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);

/** The parent of a remote path (`/` stays `/`). */
export function remoteParent(p: string): string {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  return i <= 0 ? "/" : t.slice(0, i);
}

/** The last part of a local or remote path. */
export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** Joins a local folder (as the OS file dialog returned it) and a name. */
export function localJoin(dir: string, name: string): string {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(dir);
  const sep = windows ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + sep + name;
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Whether a name from the server can be one file name on this computer
 * without meaning anything else (same rules as `safe_local_name` in
 * crates/jumpgate-ssh/src/sftp.rs). On Windows a Linux file name may contain
 * `\` or `:`, or be a device name like `CON`.
 */
export function safeLocalName(name: string, windows: boolean): boolean {
  if (!name || name === "." || name === ".." || /[/\0]/.test(name)) return false;
  if (!windows) return true;
  const stem = name.split(".")[0].trimEnd();
  // eslint-disable-next-line no-control-regex
  return !/[\\:*?"<>|\x00-\x1f\x7f-\x9f]/.test(name) && !/[. ]$/.test(name) && !RESERVED.test(stem);
}

/** A name to suggest in a save dialog for a file the server listed. */
export function suggestedFileName(name: string, windows: boolean): string {
  if (safeLocalName(name, windows)) return name;
  // eslint-disable-next-line no-control-regex
  let s = name.replace(windows ? /[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/g : /[/\0]/g, "_");
  if (windows) s = s.replace(/[. ]+$/, "");
  return safeLocalName(s, windows) ? s : "download";
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/**
 * The selection after clicking `path` in `order` (the listed paths):
 * plain click selects it alone, Ctrl/Cmd toggles it, Shift selects the
 * range from `anchor`.
 */
export function clickSelection(
  order: string[],
  selected: string[],
  anchor: string | null,
  path: string,
  mods: { toggle: boolean; range: boolean },
): string[] {
  if (mods.range && anchor && order.includes(anchor)) {
    const [a, b] = [order.indexOf(anchor), order.indexOf(path)].sort((x, y) => x - y);
    const range = order.slice(a, b + 1);
    return mods.toggle ? [...new Set([...selected, ...range])] : range;
  }
  if (mods.toggle) return selected.includes(path) ? selected.filter((p) => p !== path) : [...selected, path];
  return [path];
}

/** The question asked before replacing what is already there. */
export function replaceQuestion(names: string[], where: string): string {
  const what =
    names.length === 1
      ? `“${names[0]}” already exists in ${where}.`
      : `${names.length} items already exist in ${where}: ${names.slice(0, 4).map((n) => `“${n}”`).join(", ")}${names.length > 4 ? ", …" : ""}.`;
  return `${what}\n\nFiles with the same name are replaced; folders are merged (files only on one side are kept).`;
}

/** Status text of a running transfer. */
export function progressText(p: Progress | null, folder: boolean): string {
  if (!p) return "starting…";
  if (p.scanning) return `counting… ${p.filesTotal} file${p.filesTotal === 1 ? "" : "s"}`;
  const pct = p.total ? `${Math.floor((p.done / p.total) * 100)}%` : formatSize(p.done);
  return folder ? `${p.filesDone} / ${p.filesTotal} files · ${pct}` : pct;
}

/** Status text of a finished transfer. */
export function reportText(r: TransferReport, folder: boolean): string {
  const copied = folder ? `${r.files} file${r.files === 1 ? "" : "s"}, ${formatSize(r.bytes)}` : "done";
  return r.failedCount ? `${copied} · ${r.failedCount} failed` : copied;
}
