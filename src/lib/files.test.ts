import { describe, expect, it } from "vitest";
import { baseName, clickSelection, localJoin, progressText, remoteJoin, remoteParent, replaceQuestion, reportText, safeLocalName, suggestedFileName } from "./files";

describe("file panel helpers", () => {
  it("joins and splits paths", () => {
    expect(remoteJoin("/home/a", "b")).toBe("/home/a/b");
    expect(remoteJoin("/", "etc")).toBe("/etc");
    expect(remoteParent("/home/a/")).toBe("/home");
    expect(remoteParent("/home")).toBe("/");
    expect(baseName("C:\\Users\\me\\photos")).toBe("photos");
    expect(baseName("/Users/me/photos/")).toBe("photos");
    expect(localJoin("C:\\Users\\me\\", "logs")).toBe("C:\\Users\\me\\logs");
    expect(localJoin("\\\\server\\share", "logs")).toBe("\\\\server\\share\\logs");
    expect(localJoin("/Users/me/Downloads/", "logs")).toBe("/Users/me/Downloads/logs");
  });

  it("only accepts plain file names from the server", () => {
    for (const bad of ["", ".", "..", "../x", "a/b", "x\0y"]) {
      expect(safeLocalName(bad, false)).toBe(false);
      expect(safeLocalName(bad, true)).toBe(false);
    }
    for (const ok of ["notes.txt", ".bashrc", "...", "back\\slash", "c:d", "CON"]) expect(safeLocalName(ok, false)).toBe(true);
    for (const bad of ["..\\x", "C:x", "...", "end.", "end ", "con", "CON.txt", "a|b"]) expect(safeLocalName(bad, true)).toBe(false);
    for (const ok of ["notes.txt", ".bashrc", "console.log", "COM10"]) expect(safeLocalName(ok, true)).toBe(true);
    expect(suggestedFileName("notes.txt", true)).toBe("notes.txt");
    expect(suggestedFileName("..\\..\\start.bat", true)).toBe(".._.._start.bat");
    expect(suggestedFileName("C:x", true)).toBe("C_x");
    expect(suggestedFileName("con", true)).toBe("download");
    expect(suggestedFileName("..", false)).toBe("download");
  });

  it("selects with plain, toggle and range clicks", () => {
    const order = ["a", "b", "c", "d", "e"];
    const none = { toggle: false, range: false };
    expect(clickSelection(order, ["a", "b"], "a", "c", none)).toEqual(["c"]);
    expect(clickSelection(order, ["a"], "a", "c", { toggle: true, range: false })).toEqual(["a", "c"]);
    expect(clickSelection(order, ["a", "c"], "a", "c", { toggle: true, range: false })).toEqual(["a"]);
    expect(clickSelection(order, ["d"], "d", "b", { toggle: false, range: true })).toEqual(["b", "c", "d"]);
    expect(clickSelection(order, ["a"], "c", "e", { toggle: true, range: true })).toEqual(["a", "c", "d", "e"]);
    // No anchor (or one no longer listed): a range click is a plain click.
    expect(clickSelection(order, [], "gone", "b", { toggle: false, range: true })).toEqual(["b"]);
  });

  it("describes transfers", () => {
    const p = { done: 512, total: 2048, filesDone: 3, filesTotal: 12, scanning: false, current: "a/b.txt" };
    expect(progressText(p, true)).toBe("3 / 12 files · 25%");
    expect(progressText(p, false)).toBe("25%");
    expect(progressText({ ...p, scanning: true, filesTotal: 1 }, true)).toBe("counting… 1 file");
    expect(progressText(null, true)).toBe("starting…");
    const r = { files: 32, bytes: 1_572_864, failed: [{ path: "p/x", error: "Permission denied" }], failedCount: 1, skipped: [] };
    expect(reportText(r, true)).toBe("32 files, 1.5 MB · 1 failed");
    expect(reportText({ ...r, failedCount: 0, failed: [] }, false)).toBe("done");
    expect(replaceQuestion(["a"], "/srv")).toMatch(/^“a” already exists in \/srv\./);
    expect(replaceQuestion(["a", "b", "c", "d", "e"], "Downloads")).toMatch(/^5 items already exist in Downloads: “a”, “b”, “c”, “d”, …\./);
  });
});
