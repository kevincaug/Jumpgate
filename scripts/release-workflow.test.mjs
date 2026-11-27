// The parts of .github/workflows/release.yml that only fail on a real release.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const publish = yml.slice(yml.indexOf("\n  publish:"));
const at = (text) => {
  const i = publish.indexOf(text);
  expect(i, `publish job runs ${text}`).toBeGreaterThan(-1);
  return i;
};

describe("release workflow", () => {
  it("builds in bash, so the arguments after -- reach tauri on Windows too", () => {
    const step = yml.slice(yml.indexOf("- name: Build installers"), yml.indexOf("- uses: actions/upload-artifact"));
    expect(step).toMatch(/\n\s+shell: bash\n/);
    expect(step).toContain("--config src-tauri/tauri.release.conf.json");
  });

  it("flattens the downloaded artifacts before anything reads them", () => {
    expect(at("scripts/release-prepare.sh release")).toBeLessThan(at("release-manifest.mjs manifest release"));
  });

  it("checks the signatures and writes latest.json before creating the draft release", () => {
    expect(at("release-manifest.mjs manifest release")).toBeLessThan(at("gh release create"));
    expect(at("gh release create")).toBeLessThan(at("gh release upload"));
    expect(at("gh release upload")).toBeLessThan(at("--draft=false"));
  });

  it("generates the third-party notices before building, ships them in the installers and the release", () => {
    const build = yml.slice(yml.indexOf("\n  build:"), yml.indexOf("\n  publish:"));
    expect(build).toContain("tool: cargo-about");
    expect(build.indexOf("node scripts/third-party-notices.mjs src-tauri/THIRD-PARTY-NOTICES.txt")).toBeGreaterThan(-1);
    expect(build.indexOf("third-party-notices.mjs")).toBeLessThan(build.indexOf("npm run tauri build"));
    // Once in the release (from the macOS job), not twice.
    expect(build.match(/^\s+src-tauri\/THIRD-PARTY-NOTICES\.txt$/gm)).toHaveLength(1);
    const conf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.release.conf.json", import.meta.url), "utf8"));
    expect(conf.bundle.resources).toEqual({ "THIRD-PARTY-NOTICES.txt": "THIRD-PARTY-NOTICES.txt", "../LICENSE": "LICENSE.txt" });
  });
});
