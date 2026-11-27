// Windows code signing with Azure Artifact Signing, for the release workflow.
//
//   node scripts/windows-signing.mjs check
//     Reads the settings from the environment (the repository variables and
//     secrets below) and writes enabled=true|false to $GITHUB_OUTPUT. Nothing
//     set up: a warning, and the Windows files are built unsigned. Partly set
//     up: an error naming what is missing.
//
//   node scripts/windows-signing.mjs config <dir> <signtool.exe> <Azure.CodeSigning.Dlib.dll>
//     Writes <dir>/metadata.json for Microsoft's Artifact Signing client and
//     <dir>/tauri.sign.conf.json, a Tauri config that has the bundler sign the
//     app, its installers and their parts with signtool through that client.
//     Prints the config's path, for `tauri build --config`. Needs only the
//     three variables.
//
// The client logs in with AZURE_TENANT_ID, AZURE_CLIENT_ID and
// AZURE_CLIENT_SECRET from the environment of the build itself.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VARIABLES = ["AZURE_SIGNING_ENDPOINT", "AZURE_ARTIFACT_SIGNING_ACCOUNT", "AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE"];
const SECRETS = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"];

/** An account's regional endpoint, e.g. https://eus.codesigning.azure.net. */
const ENDPOINT = /^https:\/\/[a-z0-9]+\.codesigning\.azure\.net\/?$/;

const value = (env, name) => (env[name] ?? "").trim();

function missingError(missing) {
  const kind = (n) => (VARIABLES.includes(n) ? "variable" : "secret");
  return new Error(`Windows code signing is only partly set up; missing: ${missing.map((n) => `${n} (${kind(n)})`).join(", ")}`);
}

/**
 * { enabled: false } when nothing is set up, otherwise the account to sign
 * with. Throws when only part is set up or the endpoint is wrong.
 */
export function signingSettings(env) {
  const names = [...VARIABLES, ...SECRETS];
  const missing = names.filter((n) => !value(env, n));
  if (missing.length === names.length) return { enabled: false };
  if (missing.length) throw missingError(missing);
  return { enabled: true, ...account(env) };
}

/** The account from the repository variables alone (no secrets needed). */
function account(env) {
  const missing = VARIABLES.filter((n) => !value(env, n));
  if (missing.length) throw missingError(missing);
  const endpoint = value(env, "AZURE_SIGNING_ENDPOINT");
  if (!ENDPOINT.test(endpoint)) {
    throw new Error(`AZURE_SIGNING_ENDPOINT must be the account's endpoint, like https://eus.codesigning.azure.net, not: ${endpoint}`);
  }
  return {
    endpoint,
    account: value(env, "AZURE_ARTIFACT_SIGNING_ACCOUNT"),
    profile: value(env, "AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE"),
  };
}

/** metadata.json for the signing client (its DefaultAzureCredential, less everything but the app registration). */
export function metadata({ endpoint, account, profile }) {
  return {
    Endpoint: endpoint,
    CodeSigningAccountName: account,
    CertificateProfileName: profile,
    ExcludeCredentials: [
      "ManagedIdentityCredential",
      "WorkloadIdentityCredential",
      "SharedTokenCacheCredential",
      "VisualStudioCredential",
      "VisualStudioCodeCredential",
      "AzureCliCredential",
      "AzurePowerShellCredential",
      "AzureDeveloperCliCredential",
      "InteractiveBrowserCredential",
    ],
  };
}

/** The Tauri config that signs every Windows binary the bundler makes (%1 is the file). */
export function tauriConfig({ signtool, dlib, metadataFile }) {
  return {
    bundle: {
      windows: {
        signCommand: {
          cmd: signtool,
          args: [
            "sign", "/v",
            "/fd", "SHA256",
            // The certificates last three days; the timestamp keeps signatures valid after that.
            "/tr", "http://timestamp.acs.microsoft.com", "/td", "SHA256",
            "/dlib", dlib, "/dmdf", metadataFile,
            "/d", "ConnectAggregator",
            "%1",
          ],
        },
      },
    },
  };
}

function check() {
  let enabled;
  try {
    enabled = signingSettings(process.env).enabled;
  } catch (e) {
    console.log(`::error::${e.message}. See README › Releasing.`);
    process.exit(1);
  }
  if (!enabled) {
    console.log("::warning::The Windows files are not code-signed: Azure Artifact Signing isn't set up (README › Releasing).");
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `enabled=${enabled}\n`);
  else console.log(`enabled=${enabled}`);
}

function config(dir, signtool, dlib) {
  const settings = account(process.env);
  for (const file of [signtool, dlib]) if (!existsSync(file)) throw new Error(`not found: ${file}`);
  const metadataFile = resolve(dir, "metadata.json");
  const confFile = resolve(dir, "tauri.sign.conf.json");
  writeFileSync(metadataFile, JSON.stringify(metadata(settings), null, 2));
  writeFileSync(confFile, JSON.stringify(tauriConfig({ signtool, dlib, metadataFile }), null, 2));
  console.log(confFile);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "check" && args.length === 0) check();
    else if (command === "config" && args.length === 3) config(...args);
    else throw new Error("usage: windows-signing.mjs check | config <dir> <signtool.exe> <Azure.CodeSigning.Dlib.dll>");
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
