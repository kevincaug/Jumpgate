# End-to-end tests

UI tests that drive the real desktop app through WebDriver
([tauri-driver](https://v2.tauri.app/develop/tests/webdriver/)) against real
servers. They run on Linux only (WebKitGTK); Windows and macOS are covered by
the CI builds.

```sh
sudo E2E_WORK=/tmp/jumpgate-e2e ./e2e/setup-servers.sh   # OpenSSH :2222 (+ :2223 keyboard-interactive only), xrdp :3389, FreeRDP NLA :3390; user tester/testpass123
cargo install tauri-driver --locked
npx tauri build --debug --no-bundle
E2E_WORK=/tmp/jumpgate-e2e ./e2e/run.sh                   # screenshots land in $E2E_WORK/shots
```

| Script | Covers |
| --- | --- |
| `smoke.mjs` | tree, host-key and password prompts, terminal I/O, tunnels, SFTP, jump host with key, editor, vault |
| `rdp.mjs` | RDP certificate prompt, desktop rendering, keyboard input, clipboard both ways, RDP through a two-hop SSH gateway |
| `import.mjs` | import dialog, mRemoteNG import with an encrypted password, Royal TS import with linked credentials |
| `logins.mjs` | asking for a user name and password (SSH without a user name, RDP after a rejected NLA logon), saving them |
| `settings.mjs` | theme switch (System / Light / Dark), applied live to the app and terminals, remembered |
| `extras.mjs` | colour tags, favourites and recents, snippets, session logs, split panes with typing into all, search and quick connect |
| `credentials.mjs` | saving a typed password to the connection's credential (SSH and RDP), reusing it on the next connection |
| `files.mjs` | SFTP panel: folder upload and merging, downloading several items, per-file failures, cancelling, multi-select delete (native dialogs answered through `src/lib/dialogs.ts`) |
| `export.mjs` | exporting everything and a folder with its password (encrypted in the file), importing it next to the original with the master password (a wrong one refused), and the copy logging in with the imported password |
| `updates.mjs` | in-app updates against a local update server and throwaway keys: same version, newer version, verified download, wrongly signed update refused (run.sh points the debug build at the server) |
| `panes-agent.mjs` | SSH agent: the agent check in Settings, logging in with the agent's key, agent forwarding; split shortcuts, moving between panes with the keyboard, dragging dividers |
