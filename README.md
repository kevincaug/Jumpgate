# Jumpgate

A cross-platform (Windows and macOS) connection manager for SSH and Remote
Desktop, in the spirit of Royal TS: keep all your servers in one searchable
tree, store credentials once in an encrypted vault, and open sessions in tabs.

Built with [Tauri 2](https://tauri.app) (Rust backend, React + TypeScript UI).
SSH uses [russh](https://github.com/Eugeny/russh), Remote Desktop uses
[IronRDP](https://github.com/Devolutions/IronRDP), terminals use
[xterm.js](https://xtermjs.org).

## Features

**Working now**

- Connection tree with folders, search, drag and drop, duplicate; colour tags
  on folders and connections (inherited by folder contents) shown in the tree,
  tabs and session toolbar; Favourites and Recent sections
- Search everything with Ctrl+Shift+K (⌘K on macOS): connections, snippets
  and commands; type `user@host[:port]` (or `rdp://host`) to connect without
  saving, and save it later from the tab menu
- Split panes: a tab can show several sessions side by side and stacked, in
  any arrangement; drag the dividers to resize (double-click to even out).
  Split with ⌘D / ⇧⌘D on macOS, Alt+Shift+= / Alt+Shift+- elsewhere, move
  between panes with ⌥⌘ / Alt + arrow keys, or use the tab menu (also to split
  with another connection). "Type into all panes" sends the same keystrokes
  to every terminal in the tab
- Snippets: saved commands sent from a terminal's toolbar or the search
- Session logs: record a terminal to a text file (colour codes removed), or
  set a folder to record every new session
- Light and dark themes, or follow the system setting (Settings, gear icon at
  the bottom of the sidebar)
- Terminal appearance: any installed monospace font, size, line spacing,
  cursor style; a colour scheme for light mode and one for dark mode (Solarized,
  Dracula, Nord, Gruvbox, Tango, Campbell, …) that switch with the theme, your
  own schemes via a colour editor with live preview, schemes imported from
  iTerm2 (`.itermcolors`) or Windows Terminal, and a scheme per connection
- SSH terminal tabs (xterm.js): password, private key (OpenSSH, PEM, PuTTY
  `.ppk`, encrypted keys), keyboard-interactive / one-time codes
- SSH agent: logs in with the keys of `ssh-agent` (macOS keychain agent,
  1Password, Secretive, …) or, on Windows, Pageant and the Windows OpenSSH
  agent; an encrypted key that the agent already holds is used through the
  agent instead of asking for its passphrase; agent forwarding (`ssh -A`) per
  connection. Settings → SSH sets the agent and lists its keys
- Host key verification with its own `known_hosts`, also trusting keys already
  in `~/.ssh/known_hosts`; changed keys get a clear warning
- Jump hosts / bastions: any connection can go through another SSH connection,
  chains of any length
- Tunnels per connection: local (`-L`), remote (`-R`) and SOCKS5 (`-D`),
  auto-start or toggled from the tab
- SFTP side panel: browse, rename, delete, new folder; upload and download
  files and whole folders (subfolders, empty folders and permissions
  included), several at a time (Ctrl/⌘-click, Shift-click), or drop files
  and folders from the desktop onto the panel or onto a folder in it.
  Progress shows bytes and files; transfers can be cancelled (no
  half-copied files are left); a file that can't be copied is listed and
  the rest carries on; replacing anything is asked first. File names a
  server sends that would land outside the chosen folder (`../x`, or on
  Windows `..\x`, `C:x`, `CON`) are refused and listed
- Credential vault: reusable credentials shared by many connections; secrets
  encrypted with your master password (Argon2id + XChaCha20-Poly1305),
  optionally unlocked automatically through the macOS Keychain / Windows
  Credential Manager
- Login prompts: a connection without a user name asks for the user name and
  password; what you type can be saved (to the connection's credential, as a
  new credential, or just the user name), but only once the server accepts it
- Remote Desktop in tabs: NLA (CredSSP/NTLM) or TLS logon, the remote
  resolution follows the tab size (HiDPI aware) or scales to fit, server
  pointer shapes, keyboard and mouse, Ctrl+Alt+Del, clipboard text sharing in
  both directions; certificates are confirmed once and remembered; a rejected
  logon asks for the user name and password again (servers with NLA, such as
  Windows; servers without NLA show their own logon screen instead)
- RDP through an SSH gateway / jump host chain, without opening local ports
- Import from Royal TS (`.rtsz`: folders, connections and credentials with
  user names; Royal keeps passwords encrypted), mRemoteNG (`confCons.xml`,
  including saved passwords), `.rdp` files, `~/.ssh/config` (ProxyJump and port forwards
  included, as are `ForwardAgent` and `IdentityAgent none`) and CSV
  spreadsheets
- Export a folder (right-click it) or everything (right-click the empty part
  of the tree, or search "Export") to a `.jumpgate` file, for a backup or
  another computer: folders, connections, the credentials they use and the
  jump hosts they go through, even from other folders (and snippets, when
  exporting everything). Saved passwords and
  keys can be included; they stay encrypted, and importing them needs the
  master password you had when exporting. Import the file with **Import ›
  Jumpgate export**; it lands next to what is there, never over it

**Not yet**

- RDP: copying files or images through the clipboard, sound, drive/printer
  redirection, RD Gateway, Kerberos-only servers (NTLM is used)

## Keyboard shortcuts

| | macOS | Windows / Linux |
| --- | --- | --- |
| Search, quick connect, commands | ⌘K | Ctrl+Shift+K |
| Split right / down | ⌘D / ⇧⌘D | Alt+Shift+= / Alt+Shift+- |
| Move to the pane left, right, above, below | ⌥⌘ + arrow | Alt + arrow |
| Close the pane (or the tab) | ⌘W | Ctrl+Shift+W |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab | Ctrl+Tab / Ctrl+Shift+Tab |

In a Remote Desktop pane, the split and arrow shortcuts go to the remote
computer instead. Alt + arrow only moves to another pane when there is one
that way; otherwise the terminal gets the key as usual.

## Getting the app

Download the latest release from
[Jumpgate-releases](https://github.com/kevincaug/Jumpgate-releases/releases/latest):
`…_universal.dmg` for macOS (Apple Silicon and Intel), `…_x64-setup.exe` for
Windows (or the `.msi`).

The installers are not code-signed yet:

- **Windows**: SmartScreen may warn. Choose *More info → Run anyway*.
- **macOS**: the first time, right-click the app and choose *Open*, or run
  `xattr -cr /Applications/Jumpgate.app`.

After that the app updates itself: it checks for a new version when it
starts and once a day (Settings → Updates to turn that off or check now),
shows a notice at the bottom of the sidebar, and installs only when you
choose *Install and restart* (which closes open sessions). Every update is
verified against the publisher's key built into the app and must be signed
for the version it claims to be; anything else is refused.

Test builds of every push are also available from the latest run of the
**Build** workflow (artifacts `Jumpgate-Windows` / `-macOS`).

## Releasing

1. Set the new version in `Cargo.toml` (`[workspace.package]`) and
   `package.json`, then run `npm install` and `cargo check` so
   `package-lock.json` and `Cargo.lock` follow. The Release workflow refuses
   a tag that doesn't match all of them.
2. Commit, then tag and push: `git tag -a v0.2.0 -m "What's new…"` and
   `git push origin v0.2.0`. The tag message becomes the release notes
   (with a plain tag, the commit titles since the last release are used).
3. The **Release** workflow checks the version, builds macOS and Windows
   (code-signing the Windows files once that is set up, see below), signs
   the update files for that version, checks every signature against the
   app's public key, uploads everything to the releases repository as a
   draft with `latest.json` and then publishes the release.

To try a release build without publishing anything, run the workflow by
hand: **Actions › Release › Run workflow**. It builds and signs the version
in the files; the installers are the run's artifacts. It needs the one-time
setup below, as a release does.

One-time setup (already needed for the first release):

- A public repository `Jumpgate-releases` with at least a README.
- A fine-grained token with access to that repository only (Contents: read
  and write), saved as the Actions secret `RELEASES_TOKEN` here.
- The update key: `npx @tauri-apps/cli signer generate -w Jumpgate-updates.key`.
  Save the key file's contents as the secret `TAURI_SIGNING_PRIVATE_KEY` and
  its password as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; put the contents of
  the `.pub` file into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.
  Keep a backup of the key and password: without them, installed copies
  can't be updated any more.

### Windows code signing

Until this is set up, the Windows files are built unsigned and the run shows
a warning. Once it is, the release build signs the app, both installers and
the installer's parts with
[Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/)
(about US$10 a month; individuals must be in the US or Canada), and checks
that every file has a valid, timestamped signature.

1. An Azure subscription that isn't free or a trial, on a billing account of
   type *Individual*. The identity check uses its legal name and address, so
   check those first.
2. In the Azure portal: **Subscriptions › (yours) › Resource providers**,
   register `Microsoft.CodeSigning`. Then create an **Artifact Signing
   account** (Basic). Its *Account URI*, such as
   `https://eus.codesigning.azure.net`, is the endpoint for its region.
3. On the account, **Access control (IAM)**: give yourself the role
   *Artifact Signing Identity Verifier*. Then **Identity validations › New ›
   Public › Individual** and complete the ID check (it can take a few days).
4. **Certificate profiles › Create › Public Trust**, with that identity.
5. In Microsoft Entra ID, **App registrations › New registration** (for
   example "Jumpgate signing"). Note its *Application (client) ID*
   and *Directory (tenant) ID*, and under **Certificates & secrets** create
   a client secret. Note when it expires: signing stops until it is replaced.
6. On the Artifact Signing account, **Access control (IAM) › Add role
   assignment**: *Artifact Signing Certificate Profile Signer* for that app
   registration.
7. Here, **Settings › Secrets and variables › Actions**: the secrets
   `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`, and the
   variables `AZURE_SIGNING_ENDPOINT` (the Account URI),
   `AZURE_ARTIFACT_SIGNING_ACCOUNT` (the account's name) and
   `AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE` (the profile's name).
8. Check it with **Run workflow** (above). The Windows job lists each file's
   signature; in the `release-Windows` artifact, a file's *Properties ›
   Digital Signatures* shows it too.

The signing client is Microsoft's (NuGet `Microsoft.ArtifactSigning.Client`),
pinned to a version and checksum in `release.yml`. A new publisher can still
get SmartScreen warnings for a while; they fade as the app gets downloaded.

## Building from source

Prerequisites: [Rust](https://rustup.rs) (stable), Node.js 22+, and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS
(Xcode Command Line Tools on macOS; Microsoft C++ Build Tools and WebView2 on
Windows).

```sh
npm install
npm run tauri dev        # run with hot reload
npm run tauri build      # build an installer for this OS
```

Tests:

```sh
npm test                 # UI logic (vitest)
npm run typecheck
cargo test --workspace   # Rust unit tests
```

The SSH and RDP layers also have live tests against real servers
(`crates/jumpgate-ssh/tests/live.rs` against OpenSSH,
`crates/jumpgate-rdp/tests/live.rs` against xrdp); they are skipped unless
the `JUMPGATE_SSH_TEST_*` / `JUMPGATE_RDP_TEST_*` variables described at the
top of those files are set.

## Where your data lives

| File | Contents |
| --- | --- |
| `connections.json` | Folders, connections and credential names/usernames. No secrets, safe to back up or keep in Git. |
| `vault.json` | Passwords, private keys and passphrases, encrypted with your master password. |
| `known_hosts` | SSH host keys you have accepted. |
| `rdp_certificates.json` | Remote Desktop server certificates you have accepted. |

The folder is `%APPDATA%\io.github.kevincaug.jumpgate` on Windows and
`~/Library/Application Support/io.github.kevincaug.jumpgate` on macOS. Set
`JUMPGATE_DATA_DIR` to use another folder (for example a portable install on
a USB drive).

## Project layout

```
crates/jumpgate-core   data model, document store, encrypted vault, importers
crates/jumpgate-ssh    SSH client: auth, host keys, jump hosts, shells, SFTP, tunnels
crates/jumpgate-rdp    RDP client engine: connect, certificates, framebuffer, input
src-tauri              the desktop app: Tauri commands and session management
src                    the UI (React + TypeScript)
```

## Roadmap

1. ~~Foundation: tree, vault, SSH terminal, host keys, jump hosts~~
2. ~~SFTP browser and SSH tunnels~~
3. ~~Embedded RDP tabs (IronRDP), RDP via SSH gateway~~
4. ~~Importers: Royal TS, mRemoteNG, `.rdp`, `~/.ssh/config`, CSV~~
5. ~~SSH agent / Pageant, themes and fonts, session logging, split panes,
   folder transfers in SFTP~~
6. Release: ~~releases and auto-update, MIT licence, Windows code signing
   in the release workflow~~; next: macOS signing and notarization
7. Later: AI agent integration, letting an AI (your own LLM) do work through
   the app's terminal sessions, file panel and connection list. Ground rules
   so far: the AI never sees passwords or keys (it uses connections, not
   their secrets), and by default it asks before anything that changes a
   server. Still to decide: what work to hand it, and whether the AI lives
   inside the app or the app is opened up to an AI used elsewhere

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for building and testing, and
[SECURITY.md](SECURITY.md) for reporting vulnerabilities privately.

## License

[MIT](LICENSE).

The installers also contain `THIRD-PARTY-NOTICES.txt` with the licences of
the libraries the app is built from (Rust crates and JavaScript packages:
MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0 and similar). Release builds
generate it with `node scripts/third-party-notices.mjs <file>`, which needs
[cargo-about](https://github.com/EmbarkStudios/cargo-about)
(`cargo install cargo-about --features cli`); the accepted licences are
listed in `about.toml`. Each release also has the file attached.
