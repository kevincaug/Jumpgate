// In-app updates against a local update server: no update for the same
// version, a newer one is offered, a correctly signed update downloads and
// verifies, a wrongly signed one is refused.
//
// e2e/run.sh starts the app with CONNECTAGGREGATOR_UPDATE_ENDPOINT pointing
// at the server below and CONNECTAGGREGATOR_UPDATE_PUBKEY set to the public
// half of $E2E_UPDATE_DIR/good.key (debug builds only honour these).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const DIR = process.env.E2E_UPDATE_DIR;
const PORT = 17654;
const step = (m) => console.log("✓", m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ update server
/** Signs `name` in DIR with `key` (good.key / bad.key) and returns the signature text. */
function signed(name, bytes, key) {
  writeFileSync(join(DIR, name), bytes);
  execFileSync("npx", ["tauri", "signer", "sign", "-f", join(DIR, key), "-p", "", join(DIR, name)], { stdio: "ignore" });
  return readFileSync(join(DIR, `${name}.sig`), "utf8").trim();
}
const payload = randomBytes(300_000);
const goodSig = signed("good.bin", payload, "good.key");
const badSig = signed("bad.bin", payload, "bad.key");
const files = { "/good.bin": payload, "/bad.bin": payload };
let manifest = null;
const release = (version, file, signature) => {
  const entry = { url: `http://127.0.0.1:${PORT}${file}`, signature };
  manifest = {
    version,
    notes: "Faster tunnels",
    pub_date: "2026-11-27T12:00:00Z",
    platforms: { "linux-x86_64": entry, "darwin-aarch64": entry, "darwin-x86_64": entry, "windows-x86_64": entry },
  };
};
const server = createServer((req, res) => {
  if (req.url === "/latest.json" && manifest) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(manifest));
  } else if (files[req.url]) {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": files[req.url].length });
    res.end(files[req.url]);
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

const s = await session(app);
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
/** update_download with a progress channel; returns { result, progress }. */
const download = () =>
  s.exec(`
    const internals = window.__TAURI_INTERNALS__;
    let last = null;
    const id = internals.transformCallback((raw) => {
      const m = raw && typeof raw === 'object' && 'message' in raw ? raw.message : raw;
      if (m && typeof m === 'object' && 'done' in m) last = m;
    });
    return internals.invoke('update_download', { onProgress: '__CHANNEL__:' + id })
      .then(() => JSON.stringify({ result: 'ok', progress: last }), (e) => JSON.stringify({ result: 'ERR:' + e, progress: last }));`).then(JSON.parse);

try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");

  // ------------------------------------------------------------ backend
  release("0.1.0", "/good.bin", goodSig);
  const same = await inv("update_check");
  if (same !== "null") throw new Error("same version: " + same);
  step("the same version is not offered as an update");

  release("9.9.9", "/good.bin", goodSig);
  const info = JSON.parse(await inv("update_check"));
  if (!(info?.version === "9.9.9" && info.currentVersion === "0.1.0" && info.notes === "Faster tunnels")) {
    throw new Error("update_check: " + JSON.stringify(info));
  }
  step(`a newer version is offered (${info.currentVersion} → ${info.version}, notes "${info.notes}")`);

  const good = await download();
  if (good.result !== "ok" || good.progress?.done !== payload.length) throw new Error("good download: " + JSON.stringify(good));
  step(`a correctly signed update downloads and verifies (${good.progress.done} bytes)`);

  release("9.9.9", "/bad.bin", badSig);
  await inv("update_check");
  const bad = await download();
  if (!bad.result.includes("signature doesn't match the publisher's key")) throw new Error("bad download: " + JSON.stringify(bad));
  step("an update signed with another key is refused");
} catch (e) {
  await s.shot(`${out}/u-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
  server.close();
  await sleep(100);
}
