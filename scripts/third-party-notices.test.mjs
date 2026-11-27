import { describe, expect, it } from "vitest";
import { licenseFileName, npmFallbackText, npmRuntimePackages, renderNotices } from "./third-party-notices.mjs";

const cargo = {
  licenses: [
    {
      name: "MIT License",
      id: "MIT",
      text: "Copyright (c) Some Author\n\nPermission is hereby granted…",
      used_by: [{ crate: { name: "russh", version: "0.65.1" } }, { crate: { name: "anyhow", version: "1.0.98" } }],
    },
    { name: "Apache License 2.0", id: "Apache-2.0", text: "Apache License\nVersion 2.0…", used_by: [{ crate: { name: "tauri", version: "2.10.0" } }] },
  ],
};
const npm = [{ name: "@xterm/xterm", version: "6.0.0", license: "MIT", text: "Copyright (c) The xterm.js authors" }];

describe("third-party notices", () => {
  it("lists every licence text with the libraries that use it", () => {
    const text = renderNotices({ cargo, npm });
    expect(text).toMatch(/^ConnectAggregator includes the following third-party software/);
    expect(text).toContain("MIT License (MIT)\nUsed by: anyhow 1.0.98, russh 0.65.1\n\nCopyright (c) Some Author\n\nPermission is hereby granted…");
    expect(text).toContain("Apache License 2.0 (Apache-2.0)\nUsed by: tauri 2.10.0\n\nApache License\nVersion 2.0…");
    expect(text).toContain("@xterm/xterm 6.0.0 (MIT)\n\nCopyright (c) The xterm.js authors");
  });

  it("takes only the packages the app ships from package-lock.json", () => {
    const lock = {
      packages: {
        "": { name: "connectaggregator", version: "0.1.0" },
        "node_modules/@xterm/xterm": { version: "6.0.0", license: "MIT" },
        "node_modules/react": { version: "19.2.0", license: "MIT" },
        "node_modules/vitest": { version: "4.0.0", license: "MIT", dev: true },
        "node_modules/a/node_modules/b": { version: "1.0.0", license: "ISC" },
      },
    };
    expect(npmRuntimePackages(lock)).toEqual([
      { name: "@xterm/xterm", version: "6.0.0", license: "MIT", path: "node_modules/@xterm/xterm" },
      { name: "react", version: "19.2.0", license: "MIT", path: "node_modules/react" },
      { name: "b", version: "1.0.0", license: "ISC", path: "node_modules/a/node_modules/b" },
    ]);
  });

  it("finds a package's licence file, preferring MIT for dual-licensed packages", () => {
    expect(licenseFileName(["README.md", "LICENSE", "index.js"])).toBe("LICENSE");
    expect(licenseFileName(["LICENSE-APACHE-2.0", "LICENSE-MIT", "app.js"])).toBe("LICENSE-MIT");
    expect(licenseFileName(["LICENCE.md"])).toBe("LICENCE.md");
    // An SPDX tag is not a licence text.
    expect(licenseFileName(["LICENSE.spdx", "README.md"])).toBeUndefined();
  });

  it("uses the Rust crate's licence text for a Tauri plugin package that ships none", () => {
    const crates = {
      licenses: [
        { name: "Apache License 2.0", id: "Apache-2.0", text: "APACHE TEXT", used_by: [{ crate: { name: "tauri-plugin-dialog", version: "2.4.0" } }] },
        { name: "MIT License", id: "MIT", text: "MIT TEXT (Tauri)", used_by: [{ crate: { name: "tauri-plugin-dialog", version: "2.4.0" } }] },
      ],
    };
    expect(npmFallbackText({ name: "@tauri-apps/plugin-dialog", license: "MIT OR Apache-2.0" }, crates)).toBe("MIT TEXT (Tauri)");
    expect(() => npmFallbackText({ name: "left-pad", license: "MIT" }, crates)).toThrow(/no licence text for left-pad/);
  });
});
