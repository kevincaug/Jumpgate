# Releases and auto-update: design

Approved 2026-11-27.

## Intent

Publish versioned releases that people install with one download and that
keep themselves up to date, while the source stays private and before any
paid code-signing certificates are bought.

## Decisions (by the owner)

- Releases and updates are published to a separate **public, releases-only
  repository**: `kevincaug/ConnectAggregator-releases`. The source repository
  stays private.
- **No macOS or Windows code signing for now.** First installs keep the
  existing warnings (right-click › Open on macOS, More info › Run anyway on
  Windows). Signing can be added later without changing the rest.
- Updates are verified with the owner's own **updater key** (minisign, via the
  Tauri updater). The private key lives only in GitHub secrets and the owner's
  backup.

## Goals

- `git tag v0.2.0` + push builds and publishes a release.
- Installed apps notice the new version and update after the user agrees.
- An update that isn't signed with the owner's key is never installed.

## Non-goals

- OS code signing / notarization (later).
- Linux packages.
- Delta updates, update channels (beta), rollback.

## Anti-goals

- Installing or restarting without asking: an update closes every open SSH
  and RDP session.
- A half-published release being visible to the app (e.g. a `latest.json`
  that lists only one platform).
- Putting a GitHub token or any secret into the app.

## Approaches considered

1. **Own release workflow (chosen).** Build jobs (macOS universal, Windows)
   build with the updater key and upload their files as workflow artifacts;
   one final job creates the release in the releases repository, uploads
   everything, writes `latest.json` once with direct download links, then
   publishes the release.
2. **tauri-action for everything.** Rejected: its matrix jobs merge
   `latest.json` without locking (two platforms finishing together can drop
   one), and v1 writes GitHub API asset URLs instead of direct download links.
3. **Other hosting (S3/R2).** Rejected by the owner in favour of the public
   releases repository.

## Design

### Release workflow (`.github/workflows/release.yml`)

- Trigger: push of a tag `v*.*.*`.
- Check job: the tag's version must equal the workspace `Cargo.toml` version
  and `package.json` version; otherwise fail before building.
- Build matrix: macOS (`--target universal-apple-darwin`) and Windows, with
  `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
  `bundle.createUpdaterArtifacts: true` produces the updater files and `.sig`
  signatures: macOS `.app.tar.gz` (+ `.dmg` for first installs), Windows NSIS
  `-setup.exe` and `.msi` (each with a `.sig`).
- Publish job (Linux) with `RELEASES_TOKEN` (fine-grained token, contents
  read/write on the releases repository only):
  - creates a **draft** release `vX.Y.Z` in the releases repository,
  - uploads installers and updater files,
  - writes `latest.json` (Tauri static manifest: `version`, `notes`,
    `pub_date`, `platforms`) with direct `https://github.com/.../releases/download/vX.Y.Z/<file>`
    links and the `.sig` contents, platform keys:
    `darwin-aarch64`, `darwin-x86_64`, `darwin-aarch64-app`,
    `darwin-x86_64-app` (all the universal `.app.tar.gz`),
    `windows-x86_64` and `windows-x86_64-nsis` (NSIS), `windows-x86_64-msi`
    (MSI, so MSI installs update through MSI),
  - uploads `latest.json`, then publishes the release.
- Release notes: the tag's annotation message if there is one, otherwise the
  commit subjects since the previous `v*` tag.
- The everyday `build.yml` keeps building unsigned test installers on pushes
  and pull requests, but not for tags.

### App

- Plugins: `tauri-plugin-updater`, `tauri-plugin-process` (relaunch).
- Config: `plugins.updater.pubkey` (owner's public key), endpoint
  `https://github.com/kevincaug/ConnectAggregator-releases/releases/latest/download/latest.json`,
  Windows `installMode: passive`.
- The check, download and install run in Rust commands (`update_check`,
  `update_install`) using the updater builder; the webview gets no updater
  permissions. Debug builds only: `CONNECTAGGREGATOR_UPDATE_ENDPOINT` and
  `CONNECTAGGREGATOR_UPDATE_PUBKEY` override the endpoint and key (tests).
- UI:
  - checks ~10 s after start and every 24 h (setting `updates.autoCheck`,
    default on);
  - a newer version shows a notice in the sidebar footer; it opens a dialog
    with the version, release notes, **Install and restart** / **Later**, and
    a warning when sessions are open;
  - Settings › Updates: automatic check on/off, Check now, current version,
    last check result.
  - Install shows download progress; then the app restarts (Windows: the NSIS
    installer restarts it; macOS: relaunch).

### Security

- Update signature verified against the public key compiled into the app;
  HTTPS only; no secrets in the app; private key only in GitHub secrets.
- Losing the private key means installed copies can't auto-update any more.

## Owner's one-time setup

1. Create the public repository `ConnectAggregator-releases` with a README.
2. Fine-grained token (that repository only, Contents: read & write) saved as
   the secret `RELEASES_TOKEN` in the source repository.
3. `npx @tauri-apps/cli signer generate -w ConnectAggregator-updates.key`,
   secrets `TAURI_SIGNING_PRIVATE_KEY` (key file contents) and
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; send the `.key.pub` contents; back
   up the key and password.

## Left to the builder

Layout and wording of the update notice and dialog; how release notes are
rendered (plain text); exact retry/timeout values for checks.

## Verification

- Here: a local update server and a throwaway key: notice appears for a newer
  version, nothing for the same version, a valid update downloads and
  verifies, a wrongly signed one is refused; workflow logic checked with a
  dry run of the manifest generation.
- On real machines: release 0.2.0, then 0.2.1, and update.
