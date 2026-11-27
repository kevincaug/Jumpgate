// Release helpers for .github/workflows/release.yml.
//
//   node scripts/release-manifest.mjs check <tag>
//     Fails unless the tag (v1.2.3) matches the app version in Cargo.toml and
//     package.json and the updater public key is set in tauri.conf.json.
//
//   node scripts/release-manifest.mjs manifest <dir> <version> <downloadBase> <notesFile>
//     Prints latest.json for the Tauri updater from the update files in <dir>
//     (*.app.tar.gz, *-setup.exe, *.msi, each with its .sig), after checking
//     every signature against the public key built into the app.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** "v1.2.3" → "1.2.3". */
export function versionFromTag(tag) {
  const m = /^v(\d+\.\d+\.\d+)$/.exec(tag);
  if (!m) throw new Error(`tag must look like v1.2.3: ${tag}`);
  return m[1];
}

/** The lines of a Tauri key or signature file (base64 of minisign's text format). */
const minisignLines = (base64Text) => Buffer.from(base64Text.trim(), "base64").toString("utf8").split("\n");

/**
 * Checks a minisign signature as made by `tauri signer` (the updater's own
 * check): the key id must be the public key's, the Ed25519 signature must
 * match the file (prehashed with BLAKE2b-512 for "ED" signatures), and the
 * trusted comment must carry its own valid signature. With `version`, the
 * signature must also be bound to that app version (`--app-version`), as
 * the app requires (`requireSignedVersion`). Throws with the reason.
 */
export function verifySignature(file, sigText, pubkeyText, version) {
  const lines = minisignLines(sigText);
  const sig = Buffer.from(lines[1], "base64");
  const pub = Buffer.from(minisignLines(pubkeyText)[1], "base64");
  if (sig.length !== 74 || pub.length !== 42) throw new Error("not a minisign signature or public key");
  if (!sig.subarray(2, 10).equals(pub.subarray(2, 10))) {
    throw new Error("signed with a different key than the app's public key (plugins.updater.pubkey)");
  }
  const algorithm = sig.subarray(0, 2).toString("latin1");
  const message = algorithm === "ED" ? createHash("blake2b512").update(file).digest() : file;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub.subarray(10).toString("base64url") }, format: "jwk" });
  if (!verify(null, message, key, sig.subarray(10))) throw new Error("signature does not match the file");
  const trusted = (lines[2] ?? "").replace(/^trusted comment: /, "");
  const global = Buffer.from(lines[3] ?? "", "base64");
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(trusted)]), key, global)) {
    throw new Error("the signature's trusted comment was altered");
  }
  if (version !== undefined) {
    const signed = trusted.split("\t").find((f) => f.startsWith("version:"))?.slice("version:".length);
    if (!signed) throw new Error("signature not bound to a version (sign with --app-version)");
    if (signed !== version) throw new Error(`signed for version ${signed}, not ${version}`);
  }
}

/**
 * The update files in `dir` with their signatures, each verified against
 * `pubkeyText` (and bound to `version` when given).
 */
export function readAssets(dir, pubkeyText, version) {
  const files = readdirSync(dir);
  return files
    .filter((f) => f.endsWith(".app.tar.gz") || f.endsWith("-setup.exe") || f.endsWith(".msi"))
    .map((name) => {
      if (!files.includes(`${name}.sig`)) throw new Error(`${name} has no signature (${name}.sig)`);
      const signature = readFileSync(join(dir, `${name}.sig`), "utf8").trim();
      try {
        verifySignature(readFileSync(join(dir, name)), signature, pubkeyText, version);
      } catch (e) {
        throw new Error(`${name}: ${e.message}`);
      }
      return { name, signature };
    });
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

/**
 * Why a release for `tag` can't be built from these files (empty when it can):
 * the version in Cargo.toml, Cargo.lock and package.json must be the tag's,
 * and the updater public key must be set.
 */
export function versionProblems({ tag, cargoToml, cargoLock, packageJson, tauriConf }) {
  const version = versionFromTag(tag);
  const cargoVersion = /\[workspace\.package\][^[]*?\nversion\s*=\s*"([^"]+)"/.exec(cargoToml)?.[1];
  const lockVersion = /\nname = "connectaggregator"\nversion = "([^"]+)"/.exec(cargoLock)?.[1];
  const npmVersion = JSON.parse(packageJson).version;
  const pubkey = JSON.parse(tauriConf).plugins?.updater?.pubkey ?? "";
  const problems = [];
  if (cargoVersion !== version) problems.push(`Cargo.toml version is ${cargoVersion}, the tag says ${version}`);
  if (npmVersion !== version) problems.push(`package.json version is ${npmVersion}, the tag says ${version}`);
  if (lockVersion !== version) {
    problems.push(`Cargo.lock still says ${lockVersion} (run cargo check after changing the version and commit Cargo.lock)`);
  }
  if (!pubkey.trim()) problems.push("the updater public key (plugins.updater.pubkey in src-tauri/tauri.conf.json) is empty");
  return problems;
}

function check(tag) {
  const root = resolve(fileURLToPath(import.meta.url), "../..");
  const read = (f) => readFileSync(join(root, f), "utf8");
  const problems = versionProblems({
    tag,
    cargoToml: read("Cargo.toml"),
    cargoLock: read("Cargo.lock"),
    packageJson: read("package.json"),
    tauriConf: read("src-tauri/tauri.conf.json"),
  });
  if (problems.length) throw new Error(problems.join("\n"));
  console.log(`version ${versionFromTag(tag)} ok`);
}

function manifest(dir, version, downloadBase, notesFile) {
  const root = resolve(fileURLToPath(import.meta.url), "../..");
  const pubkey = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).plugins?.updater?.pubkey ?? "";
  const assets = readAssets(dir, pubkey, version);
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
