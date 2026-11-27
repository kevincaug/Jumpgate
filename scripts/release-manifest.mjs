// Release helpers for .github/workflows/release.yml.
//
//   node scripts/release-manifest.mjs check <tag>
//     Fails unless the tag (v1.2.3) matches the app version in Cargo.toml and
//     package.json and the updater public key is set in tauri.conf.json.
//
//   node scripts/release-manifest.mjs manifest <dir> <version> <downloadBase> <notesFile>
//     Prints latest.json for the Tauri updater from the update files in <dir>
//     (*.app.tar.gz, *-setup.exe, *.msi, each with its .sig).
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** "v1.2.3" → "1.2.3". */
export function versionFromTag(tag) {
  const m = /^v(\d+\.\d+\.\d+)$/.exec(tag);
  if (!m) throw new Error(`tag must look like v1.2.3: ${tag}`);
  return m[1];
}

/**
 * The updater's static manifest. `assets` are the update files with their
 * signatures; both a macOS and a Windows (NSIS) update are required, so a
 * release that lost a platform is never published.
 */
export function buildManifest({ version, notes, pubDate, downloadBase, assets }) {
  const entry = (a) => ({ url: `${downloadBase}/${encodeURIComponent(a.name)}`, signature: a.signature });
  const find = (suffix) => assets.find((a) => a.name.endsWith(suffix));
  const mac = find(".app.tar.gz");
  const nsis = find("-setup.exe");
  const msi = find(".msi");
  if (!mac) throw new Error("no macOS update (.app.tar.gz) in the release");
  if (!nsis) throw new Error("no Windows update (-setup.exe) in the release");
  const platforms = {
    // The universal app serves both Mac architectures.
    "darwin-aarch64": entry(mac),
    "darwin-x86_64": entry(mac),
    "darwin-aarch64-app": entry(mac),
    "darwin-x86_64-app": entry(mac),
    "windows-x86_64": entry(nsis),
    "windows-x86_64-nsis": entry(nsis),
  };
  // MSI installs update through the MSI.
  if (msi) platforms["windows-x86_64-msi"] = entry(msi);
  return { version, notes, pub_date: pubDate, platforms };
}

function check(tag) {
  const version = versionFromTag(tag);
  const root = resolve(fileURLToPath(import.meta.url), "../..");
  const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
  const cargoVersion = /\[workspace\.package\][^[]*?\nversion\s*=\s*"([^"]+)"/.exec(cargo)?.[1];
  const npmVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const conf = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
  const problems = [];
  if (cargoVersion !== version) problems.push(`Cargo.toml version is ${cargoVersion}, the tag says ${version}`);
  if (npmVersion !== version) problems.push(`package.json version is ${npmVersion}, the tag says ${version}`);
  if (!conf.plugins?.updater?.pubkey?.trim()) {
    problems.push("the updater public key (plugins.updater.pubkey in src-tauri/tauri.conf.json) is empty");
  }
  if (problems.length) throw new Error(problems.join("\n"));
  console.log(`version ${version} ok`);
}

function manifest(dir, version, downloadBase, notesFile) {
  const files = readdirSync(dir);
  const assets = files
    .filter((f) => f.endsWith(".app.tar.gz") || f.endsWith("-setup.exe") || f.endsWith(".msi"))
    .map((name) => {
      if (!files.includes(`${name}.sig`)) throw new Error(`${name} has no signature (${name}.sig)`);
      return { name, signature: readFileSync(join(dir, `${name}.sig`), "utf8").trim() };
    });
  const notes = readFileSync(notesFile, "utf8").trim();
  const m = buildManifest({ version, notes, pubDate: new Date().toISOString(), downloadBase, assets });
  console.log(JSON.stringify(m, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "check" && args.length === 1) check(args[0]);
    else if (command === "manifest" && args.length === 4) manifest(...args);
    else throw new Error("usage: release-manifest.mjs check <tag> | manifest <dir> <version> <downloadBase> <notesFile>");
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
