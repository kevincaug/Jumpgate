# Releases and Auto-Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `v*.*.*` tag builds and publishes a release to the public releases repository, and the installed app finds, verifies and (after asking) installs newer versions.

**Architecture:** A GitHub Actions release workflow builds macOS (universal) and Windows with the updater key, then one publish job creates a draft release in `kevincaug/ConnectAggregator-releases`, uploads everything, writes `latest.json` once (Node script, unit-tested) and publishes. In the app, `tauri-plugin-updater` is driven from three Rust commands (check, download+verify, install+restart); the React UI shows a footer notice, an update dialog and a Settings › Updates tab.

**Tech Stack:** Tauri 2.10 / tauri-plugin-updater 2.14 (Rust), React 19 + TypeScript, vitest, GitHub Actions with `gh`, WebDriver E2E (tauri-driver).

**Spec:** `docs/superpowers/specs/2026-11-27-release-updates-design.md`

## Global Constraints

- Releases repository: `kevincaug/ConnectAggregator-releases`; endpoint `https://github.com/kevincaug/ConnectAggregator-releases/releases/latest/download/latest.json`.
- Secrets (names exact): `RELEASES_TOKEN`, `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
- Tag format `vX.Y.Z`; it must equal the workspace `Cargo.toml` version and `package.json` version.
- `latest.json` platform keys: `darwin-aarch64`, `darwin-x86_64`, `darwin-aarch64-app`, `darwin-x86_64-app` → universal `.app.tar.gz`; `windows-x86_64`, `windows-x86_64-nsis` → NSIS `-setup.exe`; `windows-x86_64-msi` → `.msi`.
- Windows `installMode: "passive"`. Checks ~10 s after start and every 24 h; setting `updates.autoCheck` default `true`.
- Never install or restart without the user clicking Install. No secrets in the app. Webview gets no updater permissions (commands are ours).
- `bundle.createUpdaterArtifacts` stays `false` in `tauri.conf.json` (everyday and E2E builds have no key); the release build turns it on with `--config src-tauri/tauri.release.conf.json`.
- `plugins.updater.pubkey` is `""` until the owner sends the public key; the release workflow refuses to build with an empty key; debug builds accept `CONNECTAGGREGATOR_UPDATE_ENDPOINT` / `CONNECTAGGREGATOR_UPDATE_PUBKEY` overrides, release builds ignore them.
- Commit messages end with the two attribution lines used throughout this repository.

## Review Focus

1. **A release missing one platform** (one build job failed or produced no updater file): the publish job must fail before anything becomes visible — `buildManifest` throws without both macOS and Windows (Task 1 test).
2. **Update file not signed with the app's key** (tampered or wrong key): never installed; the dialog says the signature doesn't match (Task 3 E2E `bad signature`).
3. **Same or older version on the server**: no notice, "You have the latest version" (Task 3/4 E2E `same version`).
4. **Updates not configured** (empty pubkey in a local or test build without overrides): check reports "Updates aren't set up in this build" instead of failing obscurely (Task 3 E2E via a second launch is costly; covered by a Rust unit test of `update_config_error`).
5. **Open sessions when installing**: the dialog warns how many sessions will close before the user confirms (Task 4 E2E `warns about open sessions`).

---

### Task 1: Release manifest and version check script

**Files:**
- Create: `scripts/release-manifest.mjs`
- Test: `scripts/release-manifest.test.mjs` (picked up by vitest's default include)

**Interfaces:**
- Produces:
  - `export function versionFromTag(tag: string): string` — `"v0.2.0"` → `"0.2.0"`; throws `Error("tag must look like v1.2.3: <tag>")` otherwise.
  - `export function buildManifest({ version, notes, pubDate, downloadBase, assets }): { version, notes, pub_date, platforms }` where `assets: { name: string, signature: string }[]` are the updater files only; `url = downloadBase + "/" + encodeURIComponent(name)`.
  - CLI `node scripts/release-manifest.mjs check <tag>`: exits 1 with a message unless `versionFromTag(tag)` equals the `version` in `Cargo.toml` `[workspace.package]` and in `package.json`, and `src-tauri/tauri.conf.json` `plugins.updater.pubkey` is non-empty.
  - CLI `node scripts/release-manifest.mjs manifest <dir> <version> <downloadBase> <notesFile>`: reads `*.app.tar.gz`, `*-setup.exe`, `*.msi` in `<dir>`, each with its `<name>.sig`, prints the manifest JSON to stdout.

- [ ] **Step 1: Write the failing tests** in `scripts/release-manifest.test.mjs`:
  - `maps the three update files to the updater's platform keys`: assets `ConnectAggregator_0.2.0_universal.app.tar.gz` (sig `"MAC"`), `ConnectAggregator_0.2.0_x64-setup.exe` (`"NSIS"`), `ConnectAggregator_0.2.0_x64_en-US.msi` (`"MSI"`), base `https://github.com/kevincaug/ConnectAggregator-releases/releases/download/v0.2.0` → the seven keys from Global Constraints with the right `url` and `signature`; `version === "0.2.0"`, `pub_date` and `notes` passed through.
  - `refuses a release without a macOS update` → throws `/macOS/`; `refuses a release without a Windows update` (no setup.exe) → throws `/Windows/`; an MSI alone is not enough for Windows.
  - `versionFromTag`: `"v1.2.3"` → `"1.2.3"`; throws for `"1.2.3"`, `"v1.2"`, `"v1.2.3-beta"`.
- [ ] **Step 2:** `npx vitest run scripts/release-manifest.test.mjs` → FAIL (module not found).
- [ ] **Step 3: Implement** `scripts/release-manifest.mjs` (ESM, no dependencies; CLI runs only when `import.meta.url` is the entry script).
- [ ] **Step 4:** `npx vitest run scripts/release-manifest.test.mjs` → PASS; `node scripts/release-manifest.mjs check v0.1.0` → exits 1 mentioning the empty public key (pubkey not set yet — expected until the owner's key arrives).
- [ ] **Step 5: Commit** `Release: manifest and version check script`.

### Task 2: Release workflow and build configuration

**Files:**
- Create: `.github/workflows/release.yml`, `src-tauri/tauri.release.conf.json` (`{"bundle":{"createUpdaterArtifacts":true}}`)
- Modify: `.github/workflows/build.yml` (`on.push`: `branches: ["**"]` + `tags-ignore: ["v*"]` — `tags-ignore` alone would stop branch builds)

**Interfaces:**
- Consumes: Task 1 CLI (`check`, `manifest`).

- [ ] **Step 1: Write `release.yml`** with `on: push: tags: ["v*.*.*"]`, `permissions: contents: read`, and jobs:
  - `check` (ubuntu-24.04): checkout; `node scripts/release-manifest.mjs check "$GITHUB_REF_NAME"`.
  - `build` (needs check; matrix macOS `--target universal-apple-darwin` / Windows, same setup as `build.yml`): `npm run tauri build -- <args> --config src-tauri/tauri.release.conf.json` with env `TAURI_SIGNING_PRIVATE_KEY` / `_PASSWORD` from secrets; upload artifact `release-<name>`: macOS `target/universal-apple-darwin/release/bundle/dmg/*.dmg`, `…/bundle/macos/*.app.tar.gz`, `…/bundle/macos/*.app.tar.gz.sig`; Windows `target/release/bundle/nsis/*-setup.exe*`, `target/release/bundle/msi/*.msi*`; `if-no-files-found: error`.
  - `publish` (needs build; ubuntu-24.04; checkout with `fetch-depth: 0`; env `GH_TOKEN: ${{ secrets.RELEASES_TOKEN }}`, `REPO: kevincaug/ConnectAggregator-releases`): download artifacts (`merge-multiple: true`) into `release/`; rename the macOS `ConnectAggregator.app.tar.gz{,.sig}` to `ConnectAggregator_${VERSION}_universal.app.tar.gz{,.sig}`; notes = the tag's annotation (`git tag -l --format='%(contents)' "$TAG"`) or else `git log --format='- %s' <previous v* tag>..$TAG` (all commits when there is none); `gh release create "$TAG" --repo "$REPO" --draft --target main --title "ConnectAggregator $VERSION" --notes-file notes.md`; `gh release upload` every file in `release/`; `node scripts/release-manifest.mjs manifest release "$VERSION" "https://github.com/$REPO/releases/download/$TAG" notes.md > latest.json`; upload `latest.json`; `gh release edit "$TAG" --repo "$REPO" --draft=false --latest`.
- [ ] **Step 2: Verify the YAML parses**: `python3 -c "import yaml,sys; [yaml.safe_load(open(f)) for f in sys.argv[1:]]" .github/workflows/release.yml .github/workflows/build.yml` → no output.
- [ ] **Step 3: Dry-run the publish step's manifest** on fake files: create `/tmp/rel/ConnectAggregator_0.2.0_universal.app.tar.gz{,.sig}`, `…_x64-setup.exe{,.sig}`, `…_x64_en-US.msi{,.sig}`, run the `manifest` CLI → JSON with seven platform keys; remove the setup.exe → exits 1.
- [ ] **Step 4: Commit** `Release: tag-triggered release workflow publishing to the releases repository`.

### Task 3: Update commands in the app

**Files:**
- Create: `src-tauri/src/commands/update.rs`, `e2e/updates.mjs`
- Modify: `src-tauri/Cargo.toml` (`tauri-plugin-updater = "2"`), `src-tauri/src/lib.rs` (plugin + `UpdateState` + 3 commands), `src-tauri/src/commands/mod.rs`, `src-tauri/tauri.conf.json` (`plugins.updater`: `pubkey: ""`, the endpoint, `windows.installMode: "passive"`), `src/lib/api.ts`, `e2e/run.sh`, `e2e/README.md`

**Interfaces:**
- Produces (Rust, `commands::update`):
  - `#[derive(Serialize)] #[serde(rename_all = "camelCase")] pub struct UpdateInfo { pub version: String, pub current_version: String, pub notes: Option<String>, pub date: Option<String> }` (`date` RFC 3339).
  - `pub struct UpdateState` (managed; holds the pending `tauri_plugin_updater::Update` and its downloaded bytes).
  - `#[tauri::command] async fn update_check(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<Option<UpdateInfo>>`
  - `#[tauri::command] async fn update_download(state: State<'_, UpdateState>, on_progress: Channel<UpdateProgress>) -> CmdResult<()>` — `UpdateProgress { done: u64, total: Option<u64> }` (camelCase), at most ~10/s; bytes are verified by `Update::download`.
  - `#[tauri::command] async fn update_install(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<()>` — `Update::install(bytes)` then `app.restart()` (Windows exits inside install).
  - `fn update_config_error(pubkey_configured: bool, overridden: bool) -> Option<&'static str>` returning `Some("Updates aren't set up in this build.")` when neither.
  - A failed signature check (`tauri_plugin_updater::Error::Minisign(_)` or `SignatureUtf8`) becomes `"The update's signature doesn't match the publisher's key, so it was not installed."`
- Produces (TS, `src/lib/api.ts`): `UpdateInfo`, `UpdateProgress` types; `api.updateCheck(): Promise<UpdateInfo | null>`, `api.updateDownload(onProgress): Promise<void>`, `api.updateInstall(): Promise<void>`.
- E2E harness: `e2e/run.sh` generates two throwaway keys (`npx tauri signer generate --ci -p "" -f -w $WORK/upd/good.key` and `bad.key`), starts the `updates` run with `CONNECTAGGREGATOR_UPDATE_ENDPOINT=http://127.0.0.1:17654/latest.json` and `CONNECTAGGREGATOR_UPDATE_PUBKEY=$(cat good.key.pub)`, and passes `E2E_UPDATE_DIR=$WORK/upd`. `e2e/updates.mjs` serves `/latest.json` and payload files from memory on 127.0.0.1:17654 (platform key `linux-x86_64`), signing payloads with `npx tauri signer sign -f <key> -p "" <file>`.

- [ ] **Step 1: Write the failing tests**
  - Rust unit test `update_config_error_only_without_key_or_override`: `(false,false)` → Some, `(true,false)`/`(false,true)` → None.
  - `e2e/updates.mjs` backend section (via `invoke`): `same version` — manifest version `0.1.0` → `update_check` returns `null`; `newer version` — `9.9.9` with notes `"Faster tunnels"` → `{ version: "9.9.9", currentVersion: "0.1.0", notes: "Faster tunnels" }`; `good signature downloads` — `update_download` resolves and progress reached the payload size; `bad signature` — payload signed with `bad.key` → `update_download` rejects with the signature message.
- [ ] **Step 2:** `cargo test -p connectaggregator update_config` → FAIL (not defined); build and run the `updates` E2E → FAIL (`update_check` unknown command).
- [ ] **Step 3: Implement** `update.rs`, register plugin/state/commands, config, `api.ts` bindings, `run.sh` wiring. The updater builder applies the env overrides only under `#[cfg(debug_assertions)]`.
- [ ] **Step 4:** `cargo test -p connectaggregator`, `cargo clippy --workspace --all-targets` (no warnings), `npx tauri build --debug --no-bundle`, run the `updates` E2E → backend checks PASS.
- [ ] **Step 5: Commit** `Updates: check, verified download and install commands`.

### Task 4: Update notice, dialog and Settings › Updates

**Files:**
- Create: `src/components/UpdateDialog.tsx`, `src/lib/updates.ts`, `src/lib/updates.test.ts`
- Modify: `src/lib/settings.ts` (+test), `src/App.tsx`, `src/components/SettingsDialog.tsx`, `src/styles.css`, `e2e/updates.mjs`, `README.md`

**Interfaces:**
- Consumes: Task 3 `api.updateCheck/updateDownload/updateInstall`, `UpdateInfo`.
- Produces:
  - `AppSettings.updates: { autoCheck: boolean }` (default `true`, normalized).
  - `src/lib/updates.ts`: `FIRST_CHECK_DELAY_MS = 10_000`, `CHECK_INTERVAL_MS = 86_400_000`; `export type UpdateStatus = { state: "idle" | "checking" | "current" | "available" | "error"; info?: UpdateInfo; error?: string; checkedAt?: number }`; `export function sessionWarning(openSessions: number): string | null` (`null` for 0, `"1 open session will close."`, `"3 open sessions will close."`).
  - `UpdateDialog` props: `{ info: UpdateInfo; openSessions: number; onClose(): void }` — shows "Version X is available (you have Y)", notes as plain text (pre-wrap), `sessionWarning`, buttons **Install and restart** / **Later**; while installing: progress bar from `updateDownload`, then "Installing…" and `updateInstall`; errors shown in the dialog.
  - Footer notice: a footer button `Update X` (aria-label `Update to version X`) when status is `available`; opens the dialog.
  - Settings tab **Updates**: current version, checkbox "Check for updates automatically", **Check now** with result text ("You have the latest version." / "Version X is available." / the error).
- [ ] **Step 1: Write the failing tests**
  - vitest `settings`: `normalizeSettings({})` has `updates.autoCheck === true`; `{updates:{autoCheck:false}}` keeps false; non-boolean → true.
  - vitest `updates`: `sessionWarning(0) === null`, `(1)` and `(3)` strings above.
  - `e2e/updates.mjs` UI section: `Check now shows the latest version` (same version → text "You have the latest version."); `newer version shows the footer notice` (9.9.9 → `button[aria-label="Update to version 9.9.9"]` appears after Check now); `dialog shows notes and warns about open sessions` (connect `lab key` first; dialog text includes "Faster tunnels" and "1 open session will close."); `bad signature is reported in the dialog` (Install → dialog shows the signature message, app still running); `automatic check can be turned off` (uncheck → `settings_get` has `updates.autoCheck === false`).
- [ ] **Step 2:** run vitest and the `updates` E2E → FAIL.
- [ ] **Step 3: Implement** the hook logic in `App.tsx` (timer: first check after `FIRST_CHECK_DELAY_MS` when `autoCheck`, then every `CHECK_INTERVAL_MS`; failures of automatic checks stay silent apart from Settings), the dialog, the footer notice, the Settings tab, styles; README: "Getting the app" points to the releases repository and explains updates; a "Releasing" section (bump version, tag, push; owner's one-time setup list from the spec).
- [ ] **Step 4:** `npm run typecheck`, `npx vitest run`, `npx tauri build --debug --no-bundle`, full `e2e/run.sh` → all PASS.
- [ ] **Step 5: Commit** `Updates: notice, update dialog and Settings › Updates`.

---

## Self-review notes

- Spec coverage: workflow (Tasks 1–2), notes from tag/commits (Task 2), no half release (Task 1 + draft→publish in Task 2), app plugin/config/commands/overrides (Task 3), UI/timer/setting (Task 4), security (Tasks 3–4 tests), docs (Task 4). Real install/restart on macOS/Windows is verified only by an actual release (spec § Verification).
- Deviation from spec, deliberate: no `tauri-plugin-process`; `AppHandle::restart()` does the relaunch because install runs in Rust.
