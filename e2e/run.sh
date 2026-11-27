#!/usr/bin/env bash
# Runs the UI end-to-end tests against the debug app on a virtual display.
# Prerequisites: ./e2e/setup-servers.sh, `cargo install tauri-driver`,
# and `npx tauri build --debug --no-bundle`.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=${E2E_WORK:-/tmp/ca-e2e}
APP="$ROOT/target/debug/connectaggregator"
export E2E_WORK=$WORK E2E_SAMPLE="$ROOT/e2e/fixtures/confCons.xml"
mkdir -p "$WORK/shots"
export DISPLAY=${DISPLAY:-:99}
pgrep -f "Xvfb $DISPLAY" >/dev/null || { Xvfb "$DISPLAY" -screen 0 1400x900x24 >/dev/null 2>&1 & sleep 1; }

run() { # name script
  local data="$WORK/data-$1"
  rm -rf "$data" && mkdir -p "$data"
  node "$ROOT/e2e/seed.mjs" "$data/connections.json" "$WORK/sshd/client_ed25519"
  pkill -x tauri-driver || true
  CONNECTAGGREGATOR_DATA_DIR="$data" tauri-driver >"$WORK/driver-$1.log" 2>&1 &
  sleep 1
  node "$ROOT/e2e/$2" "$APP" "$WORK/shots"
}
run ssh smoke.mjs
run rdp rdp.mjs
E2E_SAMPLE="$ROOT/e2e/fixtures/confCons.xml" run import import.mjs
run creds credentials.mjs
run logins logins.mjs
run settings settings.mjs
rm -rf "$WORK/logs" && mkdir -p "$WORK/logs"
E2E_LOGDIR="$WORK/logs" run extras extras.mjs
E2E_AGENT_KEY="$WORK/sshd/client_ed25519" run panes panes-agent.mjs
run files files.mjs
# Updates: a throwaway key pair signs test updates; the app (debug build) is
# pointed at the test server and trusts only the good key.
mkdir -p "$WORK/upd"
npx tauri signer generate --ci -p "" -f -w "$WORK/upd/good.key" >/dev/null
npx tauri signer generate --ci -p "" -f -w "$WORK/upd/bad.key" >/dev/null
CONNECTAGGREGATOR_UPDATE_ENDPOINT=http://127.0.0.1:17654/latest.json \
CONNECTAGGREGATOR_UPDATE_PUBKEY="$(cat "$WORK/upd/good.key.pub")" \
E2E_UPDATE_DIR="$WORK/upd" run updates updates.mjs
echo "screenshots in $WORK/shots"
