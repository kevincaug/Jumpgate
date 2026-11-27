// Writes THIRD-PARTY-NOTICES.txt: the licences of every library the app
// ships (Rust crates via cargo-about, JavaScript packages from
// package-lock.json), as their licences require. Used by release.yml.
//
//   node scripts/third-party-notices.mjs <out-file>
//
// Needs cargo-about (`cargo install cargo-about --features cli`); the
// accepted licences and target platforms are in about.toml.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RULE = "=".repeat(78);

/** Packages in package-lock.json that end up in the app (not dev-only). */
export function npmRuntimePackages(lock) {
  return Object.entries(lock.packages ?? {})
    .filter(([path, p]) => path && !p.dev)
    .map(([path, p]) => ({ name: path.split("node_modules/").pop(), version: p.version, license: p.license ?? "unknown", path }));
}

/**
 * The notices file. `cargo` is cargo-about's JSON output; `npm` lists
 * `{ name, version, license, text }` with each package's licence text.
 */
export function renderNotices({ cargo, npm }) {
  const parts = [
    "ConnectAggregator includes the following third-party software. Each part is",
    "used under the licence shown with it.",
    "",
  ];
  for (const l of cargo.licenses) {
    const users = [...new Set(l.used_by.map((u) => `${u.crate.name} ${u.crate.version}`))].sort();
    parts.push(RULE, `${l.name} (${l.id})`, `Used by: ${users.join(", ")}`, "", l.text.trim(), "");
  }
  for (const p of npm) {
    parts.push(RULE, `${p.name} ${p.version} (${p.license})`, "", p.text.trim(), "");
  }
  return parts.join("\n");
}

/** A package's licence file among `files` (MIT's for dual-licensed ones); not SPDX tags. */
export function licenseFileName(files) {
  const texts = files.filter((f) => /^(licen[cs]e|copying)([-._].*)?$/i.test(f) && !/\.spdx$/i.test(f));
  return texts.find((f) => /mit/i.test(f)) ?? texts[0];
}

/**
 * The licence text for an npm package that ships none: Tauri's plugin
 * packages (`@tauri-apps/plugin-x`) carry only an SPDX tag; their Rust
 * crate (`tauri-plugin-x`, same project and licence) has the texts.
 */
export function npmFallbackText(pkg, cargo) {
  const crate = pkg.name.replace(/^@tauri-apps\//, "tauri-");
  const ids = pkg.license.split(/\s+OR\s+|[()]/).filter(Boolean);
  for (const id of ids) {
    const l = cargo.licenses.find((x) => x.id === id && x.used_by.some((u) => u.crate.name === crate));
    if (l) return l.text;
  }
  throw new Error(`no licence text for ${pkg.name} (${pkg.license})`);
}

function npmLicenseText(root, pkg, cargo) {
  const dir = join(root, pkg.path);
  const file = existsSync(dir) ? licenseFileName(readdirSync(dir)) : undefined;
  return file ? readFileSync(join(dir, file), "utf8") : npmFallbackText(pkg, cargo);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: third-party-notices.mjs <out-file>");
    process.exit(1);
  }
  const root = resolve(fileURLToPath(import.meta.url), "../..");
  const cargo = JSON.parse(
    execFileSync(
      "cargo",
      ["about", "generate", "--format", "json", "-c", join(root, "about.toml"), "--manifest-path", join(root, "src-tauri/Cargo.toml")],
      { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
    ),
  );
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const npm = npmRuntimePackages(lock).map((p) => ({ ...p, text: npmLicenseText(root, p, cargo) }));
  writeFileSync(out, renderNotices({ cargo, npm }));
  console.log(`${out}: ${cargo.crates.length} crates, ${npm.length} npm packages`);
}
