import { describe, expect, it } from "vitest";
import { isThemeMode, resolveTheme } from "./theme";

describe("theme", () => {
  it("resolves system mode to the system theme and keeps explicit choices", () => {
    expect(resolveTheme("system", "light")).toBe("light");
    expect(resolveTheme("system", "dark")).toBe("dark");
    expect(resolveTheme("light", "dark")).toBe("light");
    expect(resolveTheme("dark", "light")).toBe("dark");
  });

  it("validates stored modes", () => {
    expect(["system", "light", "dark"].every(isThemeMode)).toBe(true);
    expect(isThemeMode("blue")).toBe(false);
    expect(isThemeMode(null)).toBe(false);
  });
});
