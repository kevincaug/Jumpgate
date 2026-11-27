import { describe, expect, it } from "vitest";
import type { UpdateInfo } from "./api";
import { CHECK_INTERVAL_MS, checkFailed, checkFinished, checkStarted, FIRST_CHECK_DELAY_MS, sessionWarning } from "./updates";

const info: UpdateInfo = { version: "0.3.0", currentVersion: "0.2.0", notes: "Faster tunnels", date: null };

describe("updates", () => {
  it("warns how many sessions an update closes", () => {
    expect(sessionWarning(0)).toBeNull();
    expect(sessionWarning(1)).toBe("1 open session will close.");
    expect(sessionWarning(3)).toBe("3 open sessions will close.");
  });

  it("checks soon after start, then daily", () => {
    expect(FIRST_CHECK_DELAY_MS).toBe(10_000);
    expect(CHECK_INTERVAL_MS).toBe(86_400_000);
  });

  it("keeps an update on offer while checking again and when a later check fails", () => {
    const available = checkFinished({ state: "idle" }, info, 1);
    expect(available).toEqual({ state: "available", info, checkedAt: 1 });
    const checking = checkStarted(available);
    expect(checking).toEqual({ state: "checking", info, checkedAt: 1 });
    // Offline at the next daily check: the update is still there to install.
    expect(checkFailed(checking, "network unreachable", 2)).toEqual({ state: "error", error: "network unreachable", info, checkedAt: 2 });
  });

  it("drops the offer when the server no longer has a newer version", () => {
    const failed = checkFailed(checkFinished({ state: "idle" }, info, 1), "offline", 2);
    expect(checkFinished(failed, null, 3)).toEqual({ state: "current", checkedAt: 3 });
  });
});
