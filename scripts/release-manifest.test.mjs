import { describe, expect, it } from "vitest";
import { buildManifest, versionFromTag } from "./release-manifest.mjs";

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
});
