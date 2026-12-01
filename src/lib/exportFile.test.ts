import { describe, expect, it } from "vitest";
import { exportCounts, exportFileName, type ExportSummary } from "./exportFile";

const summary = (o: Partial<ExportSummary>): ExportSummary => ({
  name: "Lab",
  folders: 0,
  connections: 0,
  credentials: 0,
  snippets: 0,
  passwords: 0,
  vaultUnlocked: true,
  jumpHostsFromElsewhere: [],
  ...o,
});

describe("exportCounts", () => {
  it("says what goes in the file, in plain words", () => {
    expect(exportCounts(summary({ connections: 4, folders: 1, credentials: 2 }))).toBe("4 connections in 1 folder, with 2 credentials");
    expect(exportCounts(summary({ connections: 1 }))).toBe("1 connection");
    expect(exportCounts(summary({ connections: 5, folders: 3, credentials: 1, snippets: 2 }))).toBe(
      "5 connections in 3 folders, with 1 credential and 2 snippets",
    );
    expect(exportCounts(summary({ connections: 2, snippets: 1 }))).toBe("2 connections, with 1 snippet");
  });

  it("says when there is nothing to export", () => {
    expect(exportCounts(summary({}))).toBe("Nothing to export: there are no connections here");
  });
});

describe("exportFileName", () => {
  it("names the file after the folder", () => {
    expect(exportFileName("Lab")).toBe("Lab.jumpgate");
  });

  it("replaces characters Windows and macOS don't allow in file names", () => {
    expect(exportFileName('web/prod: "east"?')).toBe("web-prod- -east--.jumpgate");
    expect(exportFileName("  ")).toBe("Jumpgate.jumpgate");
  });
});
