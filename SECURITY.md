# Security

Jumpgate holds the keys to other computers: saved passwords and
private keys, host keys and certificates, open sessions. Security reports are
very welcome.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through
[GitHub's private vulnerability reporting](https://github.com/kevincaug/Jumpgate/security/advisories/new)
(the repository's **Security** tab › **Report a vulnerability**).

Include what you found, how to reproduce it, and the version (Settings ›
Updates shows it). You'll get an answer within a week; this is a one-person
project, so a fix can take longer, and you'll be kept informed and credited
in the release notes unless you'd rather not be.

## Supported versions

Only the latest release gets fixes. The app updates itself, so the fix
reaches people once it's released.

## What counts

Anything that could let someone else get at a user's credentials, sessions or
files, for example:

- the vault (`vault.json`, keychain unlock) or secrets reaching logs, the UI
  or disk unencrypted;
- SSH host key or RDP certificate checks being bypassed, or credentials being
  sent before them;
- a malicious server reaching beyond its session: writing local files outside
  a chosen folder (SFTP), opening connections the user didn't configure (port
  forwards, agent forwarding), running commands on the user's computer;
- export files (`.jumpgate`) revealing passwords or keys without the master
  password;
- import files (Royal TS, mRemoteNG, `.rdp`, SSH config, CSV, `.jumpgate`) doing more than
  creating connections;
- the update channel: an update that isn't signed with the publisher's key,
  or is signed for a different version, being installed.

How updates are protected: every update is signed with the publisher's key
(minisign, via the Tauri updater); the app has the public key built in,
refuses anything else, and requires each signature to name the version it is
for. The release workflow checks the same before publishing.
