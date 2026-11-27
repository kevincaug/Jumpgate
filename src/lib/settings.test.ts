import { describe, expect, it } from "vitest";
import { activeScheme, DEFAULT_SETTINGS, fontStack, MAX_RECENT, normalizeSettings, pushRecent } from "./settings";

describe("settings", () => {
  it("defaults when empty or broken", () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ theme: "purple", terminal: "nope" })).toEqual(DEFAULT_SETTINGS);
  });

  it("checks for updates automatically unless turned off", () => {
    expect(normalizeSettings({}).updates.autoCheck).toBe(true);
    expect(normalizeSettings({ updates: { autoCheck: false } }).updates.autoCheck).toBe(false);
    expect(normalizeSettings({ updates: { autoCheck: "no" } }).updates.autoCheck).toBe(true);
  });

  it("keeps the SSH agent path", () => {
    expect(normalizeSettings({ ssh: { agentPath: " ~/.1password/agent.sock " } }).ssh.agentPath).toBe("~/.1password/agent.sock");
    expect(normalizeSettings({ ssh: { agentPath: 42 } }).ssh.agentPath).toBe("");
  });

  it("clamps numbers and validates schemes", () => {
    const s = normalizeSettings({
      theme: "dark",
      terminal: {
        fontSize: 200,
        lineHeight: 1.234,
        cursorStyle: "bar",
        lightScheme: "solarized-light",
        darkScheme: "missing",
        customSchemes: [
          { id: "mine", name: "Mine", colors: { background: "#123456", red: "not a colour" } },
          { id: "dracula", name: "Shadowing a built-in" },
          { name: "no id" },
        ],
      },
    });
    expect(s.theme).toBe("dark");
    expect(s.terminal.fontSize).toBe(36);
    expect(s.terminal.lineHeight).toBe(1.2);
    expect(s.terminal.cursorStyle).toBe("bar");
    expect(s.terminal.lightScheme).toBe("solarized-light");
    expect(s.terminal.darkScheme).toBe("default-dark");
    expect(s.terminal.customSchemes.map((c) => c.id)).toEqual(["mine"]);
    expect(s.terminal.customSchemes[0].colors.background).toBe("#123456");
    expect(s.terminal.customSchemes[0].colors.red).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("picks the scheme for the shown theme", () => {
    const t = normalizeSettings({ terminal: { lightScheme: "gruvbox-light", darkScheme: "nord" } }).terminal;
    expect(activeScheme(t, "light").id).toBe("gruvbox-light");
    expect(activeScheme(t, "dark").id).toBe("nord");
  });

  it("keeps a short, unique recent list", () => {
    expect(normalizeSettings({ recent: ["a", "b", "a", 3, "c"] }).recent).toEqual(["a", "b", "c"]);
    let r: string[] = [];
    for (let i = 0; i < 12; i++) r = pushRecent(r, `c${i}`);
    expect(r.length).toBe(MAX_RECENT);
    expect(pushRecent(r, "c5")[0]).toBe("c5");
  });

  it("puts a chosen font first with fallbacks", () => {
    const t = normalizeSettings({ terminal: { fontFamily: "JetBrains Mono" } }).terminal;
    expect(fontStack(t).startsWith('"JetBrains Mono", ')).toBe(true);
    expect(fontStack(DEFAULT_SETTINGS.terminal)).not.toContain("null");
  });
});
