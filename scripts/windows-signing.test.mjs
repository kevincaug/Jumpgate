import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { metadata, signingSettings, tauriConfig } from "./windows-signing.mjs";

const ALL = {
  AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
  AZURE_ARTIFACT_SIGNING_ACCOUNT: "connectaggregator",
  AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE: "public",
  AZURE_TENANT_ID: "tenant",
  AZURE_CLIENT_ID: "client",
  AZURE_CLIENT_SECRET: "secret",
};
const NONE = Object.fromEntries(Object.keys(ALL).map((k) => [k, ""]));
/** The repository variables alone: all that writing the config needs. */
const VARS = {
  AZURE_SIGNING_ENDPOINT: ALL.AZURE_SIGNING_ENDPOINT,
  AZURE_ARTIFACT_SIGNING_ACCOUNT: ALL.AZURE_ARTIFACT_SIGNING_ACCOUNT,
  AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE: ALL.AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE,
};

const script = fileURLToPath(new URL("./windows-signing.mjs", import.meta.url));
const run = (args, env) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });

describe("signingSettings", () => {
  it("is off when nothing is set up, as in the workflow before the Azure account exists", () => {
    expect(signingSettings(NONE)).toEqual({ enabled: false });
    expect(signingSettings({})).toEqual({ enabled: false });
  });

  it("reads the endpoint, account and profile when everything is set, ignoring stray spaces", () => {
    expect(signingSettings({ ...ALL, AZURE_ARTIFACT_SIGNING_ACCOUNT: " connectaggregator\n" })).toEqual({
      enabled: true,
      endpoint: "https://eus.codesigning.azure.net",
      account: "connectaggregator",
      profile: "public",
    });
  });

  it("names what is missing when only part is set up, rather than building unsigned", () => {
    expect(() => signingSettings({ ...ALL, AZURE_CLIENT_SECRET: "", AZURE_SIGNING_ENDPOINT: " " })).toThrow(
      /missing.*AZURE_SIGNING_ENDPOINT \(variable\).*AZURE_CLIENT_SECRET \(secret\)/,
    );
  });

  it("refuses an endpoint that isn't an Artifact Signing region URI", () => {
    for (const endpoint of [
      "eus.codesigning.azure.net",
      "http://eus.codesigning.azure.net",
      "https://eus.codesigning.azure.net.example.com",
      "https://example.com/eus.codesigning.azure.net",
    ]) {
      expect(() => signingSettings({ ...ALL, AZURE_SIGNING_ENDPOINT: endpoint }), endpoint).toThrow(/AZURE_SIGNING_ENDPOINT/);
    }
    expect(signingSettings({ ...ALL, AZURE_SIGNING_ENDPOINT: "https://wus2.codesigning.azure.net/" }).endpoint).toBe(
      "https://wus2.codesigning.azure.net/",
    );
  });
});

describe("metadata", () => {
  it("describes the account for the signing client and only lets it log in with the app registration", () => {
    const m = metadata(signingSettings(ALL));
    expect(m).toMatchObject({
      Endpoint: "https://eus.codesigning.azure.net",
      CodeSigningAccountName: "connectaggregator",
      CertificateProfileName: "public",
    });
    // Nothing that could wait for someone to log in on a build machine.
    expect(m.ExcludeCredentials).toContain("InteractiveBrowserCredential");
    expect(m.ExcludeCredentials).toContain("AzureCliCredential");
    expect(m.ExcludeCredentials).not.toContain("EnvironmentCredential");
  });
});

describe("tauriConfig", () => {
  it("has the bundler sign each file with signtool through the Artifact Signing client, timestamped", () => {
    const signtool = "C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\signtool.exe";
    const conf = tauriConfig({ signtool, dlib: "D:\\t\\bin\\x64\\Azure.CodeSigning.Dlib.dll", metadataFile: "D:\\t\\metadata.json" });
    const { cmd, args } = conf.bundle.windows.signCommand;
    expect(cmd).toBe(signtool);
    const after = (flag) => args[args.indexOf(flag) + 1];
    expect(args[0]).toBe("sign");
    expect(after("/fd")).toBe("SHA256");
    expect(after("/tr")).toBe("http://timestamp.acs.microsoft.com");
    expect(after("/td")).toBe("SHA256");
    expect(after("/dlib")).toBe("D:\\t\\bin\\x64\\Azure.CodeSigning.Dlib.dll");
    expect(after("/dmdf")).toBe("D:\\t\\metadata.json");
    // The name Windows shows in the UAC prompt for the .msi.
    expect(after("/d")).toBe("ConnectAggregator");
    expect(args.at(-1)).toBe("%1");
  });
});

describe("command line", () => {
  it("check: warns and reports enabled=false when signing isn't set up", () => {
    const out = join(mkdtempSync(join(tmpdir(), "ca-sign-")), "output");
    writeFileSync(out, "");
    const r = run(["check"], { ...NONE, GITHUB_OUTPUT: out });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^::warning::.*not code-signed/m);
    expect(readFileSync(out, "utf8")).toBe("enabled=false\n");
  });

  it("check: reports enabled=true when everything is set", () => {
    const out = join(mkdtempSync(join(tmpdir(), "ca-sign-")), "output");
    writeFileSync(out, "");
    const r = run(["check"], { ...ALL, GITHUB_OUTPUT: out });
    expect(r.status).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("enabled=true\n");
  });

  it("check: fails with an error annotation when signing is half set up", () => {
    const r = run(["check"], { ...ALL, AZURE_CLIENT_ID: "" });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^::error::.*AZURE_CLIENT_ID/m);
  });

  it("config: writes metadata.json and the Tauri config from the variables alone and prints the config's path", () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-sign-"));
    const signtool = join(dir, "signtool.exe");
    const dlib = join(dir, "Azure.CodeSigning.Dlib.dll");
    writeFileSync(signtool, "");
    writeFileSync(dlib, "");
    const r = run(["config", dir, signtool, dlib], VARS);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const confPath = r.stdout.trim();
    expect(existsSync(confPath)).toBe(true);
    const conf = JSON.parse(readFileSync(confPath, "utf8"));
    const metadataFile = conf.bundle.windows.signCommand.args[conf.bundle.windows.signCommand.args.indexOf("/dmdf") + 1];
    expect(JSON.parse(readFileSync(metadataFile, "utf8")).CodeSigningAccountName).toBe("connectaggregator");
  });

  it("config: fails clearly when signtool or the signing client is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-sign-"));
    const r = run(["config", dir, join(dir, "signtool.exe"), join(dir, "Azure.CodeSigning.Dlib.dll")], VARS);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/signtool\.exe/);
  });
});
