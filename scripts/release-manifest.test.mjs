import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildManifest, readAssets, verifySignature, versionFromTag, versionProblems } from "./release-manifest.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const FILE = fixture("update.bin");
const SIG = fixture("update.bin.sig").toString();
const PUB = fixture("test.key.pub").toString();
const OTHER_PUB = fixture("other.key.pub").toString();
/** update.bin signed with --app-version 0.2.0. */
const SIG_0_2_0 = fixture("update-0.2.0.bin.sig").toString();

const BASE = "https://github.com/kevincaug/ConnectAggregator-releases/releases/download/v0.2.0";
const MAC = { name: "ConnectAggregator_0.2.0_universal.app.tar.gz", signature: "MAC" };
const NSIS = { name: "ConnectAggregator_0.2.0_x64-setup.exe", signature: "NSIS" };
const MSI = { name: "ConnectAggregator_0.2.0_x64_en-US.msi", signature: "MSI" };
const release = (assets) =>
  buildManifest({ version: "0.2.0", notes: "Faster tunnels", pubDate: "2026-11-27T12:00:00.000Z", downloadBase: BASE, assets });

describe("release manifest", () => {
  it("maps the three update files to the updater's platform keys", () => {
    const m = release([MAC, NSIS, MSI]);
    expect(m.version).toBe("0.2.0");
    expect(m.notes).toBe("Faster tunnels");
    expect(m.pub_date).toBe("2026-11-27T12:00:00.000Z");
    const mac = { url: `${BASE}/ConnectAggregator_0.2.0_universal.app.tar.gz`, signature: "MAC" };
    const nsis = { url: `${BASE}/ConnectAggregator_0.2.0_x64-setup.exe`, signature: "NSIS" };
    const msi = { url: `${BASE}/ConnectAggregator_0.2.0_x64_en-US.msi`, signature: "MSI" };
    expect(m.platforms).toEqual({
      "darwin-aarch64": mac,
      "darwin-x86_64": mac,
      "darwin-aarch64-app": mac,
      "darwin-x86_64-app": mac,
      "windows-x86_64": nsis,
      "windows-x86_64-nsis": nsis,
      "windows-x86_64-msi": msi,
    });
  });

  it("encodes file names in download links", () => {
    const m = release([{ ...MAC, name: "Connect Aggregator.app.tar.gz" }, NSIS]);
    expect(m.platforms["darwin-aarch64"].url).toBe(`${BASE}/Connect%20Aggregator.app.tar.gz`);
  });

  it("refuses a release without a macOS update", () => {
    expect(() => release([NSIS, MSI])).toThrow(/macOS/);
  });

  it("refuses a release without a Windows update", () => {
    expect(() => release([MAC])).toThrow(/Windows/);
    // The MSI alone isn't enough: most installs update through the NSIS installer.
    expect(() => release([MAC, MSI])).toThrow(/Windows/);
  });

  it("reads the version from a v1.2.3 tag only", () => {
    expect(versionFromTag("v1.2.3")).toBe("1.2.3");
    for (const bad of ["1.2.3", "v1.2", "v1.2.3-beta", "release-1.2.3"]) {
      expect(() => versionFromTag(bad)).toThrow(`tag must look like v1.2.3: ${bad}`);
    }
  });

  it("verifies an update signed with the app's key", () => {
    expect(() => verifySignature(FILE, SIG, PUB)).not.toThrow();
  });

  it("refuses an update signed with a different key than the app's", () => {
    expect(() => verifySignature(FILE, SIG, OTHER_PUB)).toThrow(/different key/);
  });

  it("refuses an update whose contents changed after signing", () => {
    const changed = Buffer.concat([FILE, Buffer.from("x")]);
    expect(() => verifySignature(changed, SIG, PUB)).toThrow(/does not match/);
  });

  it("reads and verifies the update files of a release folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "assets-"));
    for (const name of ["ConnectAggregator_0.2.0_universal.app.tar.gz", "ConnectAggregator_0.2.0_x64-setup.exe"]) {
      copyFileSync(new URL("./fixtures/update.bin", import.meta.url), join(dir, name));
      writeFileSync(join(dir, `${name}.sig`), SIG);
    }
    writeFileSync(join(dir, "ConnectAggregator_0.2.0_universal.dmg"), "installer, not an update");
    const assets = readAssets(dir, PUB);
    expect(assets.map((a) => a.name).sort()).toEqual([
      "ConnectAggregator_0.2.0_universal.app.tar.gz",
      "ConnectAggregator_0.2.0_x64-setup.exe",
    ]);
    expect(assets[0].signature).toBe(SIG.trim());
    expect(() => readAssets(dir, OTHER_PUB)).toThrow(/ConnectAggregator_0\.2\.0_.*different key/);
  });

  it("checks every place the version is written, and the public key", () => {
    const files = (v, lockV = v, pubkey = "KEY") => ({
      cargoToml: `[workspace]\nmembers = []\n\n[workspace.package]\nversion = "${v}"\nedition = "2021"\n`,
      cargoLock: `[[package]]\nname = "ca-core"\nversion = "${lockV}"\n\n[[package]]\nname = "connectaggregator"\nversion = "${lockV}"\ndependencies = []\n`,
      packageJson: JSON.stringify({ name: "connectaggregator", version: v }),
      tauriConf: JSON.stringify({ plugins: { updater: { pubkey } } }),
    });
    expect(versionProblems({ tag: "v0.2.0", ...files("0.2.0") })).toEqual([]);
    expect(versionProblems({ tag: "v0.2.0", ...files("0.2.0", "0.1.0") })).toEqual([
      "Cargo.lock still says 0.1.0 (run cargo check after changing the version and commit Cargo.lock)",
    ]);
    const all = versionProblems({ tag: "v0.3.0", ...files("0.2.0", "0.2.0", "") });
    expect(all).toHaveLength(4);
    expect(all.join("\n")).toMatch(/Cargo\.toml version is 0\.2\.0[\s\S]*package\.json[\s\S]*Cargo\.lock[\s\S]*public key/);
  });

  it("requires the signature to be made for the release's version", () => {
    expect(() => verifySignature(FILE, SIG_0_2_0, PUB, "0.2.0")).not.toThrow();
    expect(() => verifySignature(FILE, SIG_0_2_0, PUB, "0.3.0")).toThrow(/signed for version 0\.2\.0, not 0\.3\.0/);
    // A signature without a version would be refused by the app (requireSignedVersion).
    expect(() => verifySignature(FILE, SIG, PUB, "0.2.0")).toThrow(/not bound to a version/);
  });

  it("refuses a signature whose trusted comment was altered", () => {
    const lines = Buffer.from(SIG_0_2_0, "base64").toString("utf8").split("\n");
    lines[2] = lines[2].replace("version:0.2.0", "version:0.3.0");
    const forged = Buffer.from(lines.join("\n")).toString("base64");
    expect(() => verifySignature(FILE, forged, PUB, "0.3.0")).toThrow(/trusted comment/);
  });
});
