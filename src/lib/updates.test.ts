import { describe, expect, it } from "vitest";
import { CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS, sessionWarning } from "./updates";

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
});
