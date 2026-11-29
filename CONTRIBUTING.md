# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.
For anything bigger than a small fix, open an issue first so we can agree on
the approach before you spend time on it.

Security problems: please follow [SECURITY.md](SECURITY.md) instead of
opening an issue.

## Building

You need [Rust](https://rustup.rs) (stable), Node.js 22+ and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```sh
npm install
npm run tauri dev        # the app with hot reload
```

The [README](README.md) explains the project layout and where the app keeps
its data (set `JUMPGATE_DATA_DIR` to use a throwaway folder while
developing).

## Before opening a pull request

```sh
npm run typecheck
npm test                                   # UI logic and release scripts (vitest)
cargo test --workspace
cargo clippy --workspace --all-targets     # no warnings, please
```

- Add or update tests for what you change: unit tests next to the code
  (`*.test.ts`, Rust `#[cfg(test)]`), or end-to-end tests for behaviour you
  can only see in the app.
- Keep a pull request to one change, with a description of what and why.

### Tests against real servers

- **Live SSH/RDP tests** (`crates/jumpgate-ssh/tests/live.rs`,
  `crates/jumpgate-rdp/tests/live.rs`) run when the `JUMPGATE_SSH_TEST_*` /
  `JUMPGATE_RDP_TEST_*` variables described at the top of those files point
  at test servers; otherwise they are skipped.
- **End-to-end tests** (`e2e/`) drive the real app through WebDriver against
  local OpenSSH, xrdp and FreeRDP servers. They run on Linux; see
  [e2e/README.md](e2e/README.md) (`e2e/setup-servers.sh` sets the servers up,
  `e2e/run.sh` runs everything).

## Licence

Jumpgate is [MIT](LICENSE) licensed. By contributing you agree that
your contribution is licensed under the same terms, and you confirm you have
the right to contribute it.

New dependencies must use a licence listed in [`about.toml`](about.toml)
(MIT, Apache-2.0, BSD and similar): release builds collect their licence
texts into `THIRD-PARTY-NOTICES.txt` and stop on anything else.
