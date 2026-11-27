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

  it("binds every update's signature to the release version after building", () => {
    const build = yml.slice(yml.indexOf("\n  build:"), yml.indexOf("\n  publish:"));
    const step = build.slice(build.indexOf("- name: Bind the update signatures to the version"));
    expect(build.indexOf("npm run tauri build")).toBeLessThan(build.indexOf("- name: Bind the update signatures to the version"));
    expect(step).toContain('tauri signer sign --app-version "${GITHUB_REF_NAME#v}"');
    expect(step).toContain("TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}");
  });

  it("gives the releases token only to the steps that publish", () => {
    const steps = publish.split(/\n      - /).slice(1);
    expect(publish.slice(0, publish.indexOf("steps:"))).not.toContain("RELEASES_TOKEN");
    const publishing = steps.filter((st) => /\bgh release\b/.test(st));
    expect(publishing.length).toBeGreaterThan(0);
    for (const st of steps) {
      expect(st.includes("GH_TOKEN: ${{ secrets.RELEASES_TOKEN }}"), st.split("\n")[0]).toBe(publishing.includes(st));
    }
  });
});
