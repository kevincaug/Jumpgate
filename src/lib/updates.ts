// When and how the app looks for new versions (see src-tauri/src/commands/update.rs).
import type { UpdateInfo } from "./api";

/** The first automatic check, after start. */
export const FIRST_CHECK_DELAY_MS = 10_000;
/** Automatic checks while the app stays open. */
export const CHECK_INTERVAL_MS = 86_400_000;

export type UpdateStatus = {
  state: "idle" | "checking" | "current" | "available" | "error";
  info?: UpdateInfo;
  error?: string;
  checkedAt?: number;
};

/** Installing restarts the app, which ends every SSH and RDP session. */
export function sessionWarning(openSessions: number): string | null {
  if (openSessions <= 0) return null;
  return `${openSessions} open session${openSessions === 1 ? "" : "s"} will close.`;
}

/** A check began: an update already on offer stays on offer. */
export function checkStarted(prev: UpdateStatus): UpdateStatus {
  return { ...prev, state: "checking" };
}

/** The server answered: a newer version (`info`) or none. */
export function checkFinished(_prev: UpdateStatus, info: UpdateInfo | null, now: number): UpdateStatus {
  return info ? { state: "available", info, checkedAt: now } : { state: "current", checkedAt: now };
}

/** The check failed (offline, server down): keep any update already found. */
export function checkFailed(prev: UpdateStatus, error: string, now: number): UpdateStatus {
  return { state: "error", error, ...(prev.info ? { info: prev.info } : {}), checkedAt: now };
}
