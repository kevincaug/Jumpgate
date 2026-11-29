// Native file pickers and confirmations. End-to-end tests can't click native
// dialogs, so they answer them by setting `window.__jumpgateDialogs`; nothing sets
// it otherwise (and script running in the app could call its commands anyway).
import {
  confirm as nativeConfirm,
  open as nativeOpen,
  save as nativeSave,
  type ConfirmDialogOptions,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "@tauri-apps/plugin-dialog";

type Answerer = (kind: "open" | "save" | "confirm", arg: unknown) => Promise<unknown>;
const answerer = () => (window as unknown as { __jumpgateDialogs?: Answerer }).__jumpgateDialogs;

/** Picks files or folders; `null` when cancelled. */
export async function pick(options: OpenDialogOptions): Promise<string | string[] | null> {
  const a = answerer();
  if (a) return (await a("open", options)) as string | string[] | null;
  return nativeOpen(options);
}

/** Picks where to save; `null` when cancelled. */
export async function pickSave(options: SaveDialogOptions): Promise<string | null> {
  const a = answerer();
  if (a) return (await a("save", options)) as string | null;
  return nativeSave(options);
}

export async function ask(message: string, options: ConfirmDialogOptions): Promise<boolean> {
  const a = answerer();
  if (a) return (await a("confirm", { message, ...options })) === true;
  return nativeConfirm(message, options);
}
