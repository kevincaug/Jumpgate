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
    expect(step).toContain('tauri signer sign --app-version "$VERSION"');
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

  it("signs the Windows app and installers with Artifact Signing once it is set up, and checks the result", () => {
    const build = yml.slice(yml.indexOf("\n  build:"), yml.indexOf("\n  publish:"));
    const at = (text) => {
      const i = build.indexOf(text);
      expect(i, `build job has ${text}`).toBeGreaterThan(-1);
      return i;
    };
    // Unsigned with a warning until it is set up, an error when half set up.
    expect(at("node scripts/windows-signing.mjs check")).toBeLessThan(at("npm run tauri build"));
    expect(build).toContain("vars.AZURE_ARTIFACT_SIGNING_ACCOUNT");
    // Microsoft's signing client from NuGet, only if it is the expected file.
    expect(build).toMatch(/api\.nuget\.org\/v3-flatcontainer\/microsoft\.artifactsigning\.client\//);
    expect(build).toMatch(/CLIENT_SHA256: [0-9a-f]{64}\n/);
    expect(at("Get-FileHash")).toBeLessThan(at("Expand-Archive"));
    expect(at("node scripts/windows-signing.mjs config")).toBeLessThan(at("npm run tauri build"));
    expect(build).toContain('${WINDOWS_SIGN_CONFIG:+--config "$WINDOWS_SIGN_CONFIG"}');
    // The Azure login reaches the Windows build only.
    const step = build.slice(at("- name: Build installers"), at("- name: Check the Windows signatures"));
    for (const secret of ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"]) {
      expect(step).toContain(`${secret}: \${{ matrix.name == 'Windows' && secrets.${secret} || '' }}`);
    }
    // Code signing happens in the build; the update signatures come after it.
    expect(at("npm run tauri build")).toBeLessThan(at("Get-AuthenticodeSignature"));
    expect(at("Get-AuthenticodeSignature")).toBeLessThan(at("- name: Bind the update signatures to the version"));
  });

  it("can be run by hand to build (and sign) without publishing", () => {
    expect(yml).toMatch(/\non:\n  push:\n    tags: \["v\*\.\*\.\*"\]\n  workflow_dispatch:/);
    expect(publish.slice(0, publish.indexOf("steps:"))).toContain("if: github.event_name == 'push'");
    // A run by hand checks the version in the files instead of a tag's.
    expect(yml).toContain('echo "VERSION=');
  });
});
