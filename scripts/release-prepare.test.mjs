import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./release-prepare.sh", import.meta.url));

/** The layout download-artifact (merge-multiple) gives: each artifact keeps its bundle subfolders. */
function downloaded() {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  const files = [
    "dmg/Jumpgate_0.2.0_universal.dmg",
    "macos/Jumpgate.app.tar.gz",
    "macos/Jumpgate.app.tar.gz.sig",
    "nsis/Jumpgate_0.2.0_x64-setup.exe",
    "nsis/Jumpgate_0.2.0_x64-setup.exe.sig",
    "msi/Jumpgate_0.2.0_x64_en-US.msi",
    "msi/Jumpgate_0.2.0_x64_en-US.msi.sig",
  ];
  for (const f of files) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), f);
  }
  return dir;
}

describe("release-prepare.sh", () => {
  it("flattens the downloaded artifacts and names the macOS update after the version", () => {
    const dir = downloaded();
    execFileSync("bash", [SCRIPT, dir, "0.2.0"], { stdio: "pipe" });
    expect(readdirSync(dir).sort()).toEqual([
      "Jumpgate_0.2.0_universal.app.tar.gz",
      "Jumpgate_0.2.0_universal.app.tar.gz.sig",
      "Jumpgate_0.2.0_universal.dmg",
      "Jumpgate_0.2.0_x64-setup.exe",
      "Jumpgate_0.2.0_x64-setup.exe.sig",
      "Jumpgate_0.2.0_x64_en-US.msi",
      "Jumpgate_0.2.0_x64_en-US.msi.sig",
    ]);
  });

  it("fails when two files would get the same name", () => {
    const dir = downloaded();
    writeFileSync(join(dir, "Jumpgate_0.2.0_universal.dmg"), "duplicate");
    expect(() => execFileSync("bash", [SCRIPT, dir, "0.2.0"], { stdio: "pipe" })).toThrow();
  });
});
