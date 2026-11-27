// In-app updates against a local update server: no update for the same
// version, a newer one is offered, a correctly signed update downloads and
// verifies, a wrongly signed one is refused; then the same through the UI
// (Settings › Updates, the sidebar notice and the update dialog).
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
/**
 * Signs `name` in DIR with `key` (good.key / bad.key), bound to `version`
 * (as release builds do) unless it is null; returns the signature text.
 */
function signed(name, bytes, key, version = "9.9.9") {
  writeFileSync(join(DIR, name), bytes);
  const args = ["tauri", "signer", "sign", "-f", join(DIR, key), "-p", ""];
  if (version) args.push("--app-version", version);
  execFileSync("npx", [...args, join(DIR, name)], { stdio: "ignore" });
  return readFileSync(join(DIR, `${name}.sig`), "utf8").trim();
}
const payload = randomBytes(300_000);
const goodSig = signed("good.bin", payload, "good.key");
const badSig = signed("bad.bin", payload, "bad.key");
const unversionedSig = signed("unversioned.bin", payload, "good.key", null);
const olderSig = signed("older.bin", payload, "good.key", "9.9.8");
const files = { "/good.bin": payload, "/bad.bin": payload, "/unversioned.bin": payload, "/older.bin": payload };
let manifest = null;
let serverDown = false;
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
  if (serverDown) {
    res.writeHead(503);
    res.end();
  } else if (req.url === "/latest.json" && manifest) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(manifest));
  } else if (req.url === "/stall.bin") {
    // Sends a little, then nothing: a connection that stalled.
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": payload.length });
    res.write(payload.subarray(0, 1000));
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
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickButton = (scope, text) =>
  s.exec(`const b=[...document.querySelectorAll(arguments[0] + ' button')].find(b=>(b.textContent.trim()===arguments[1] || (b.firstChild?.textContent ?? '').trim()===arguments[1])); if(!b) throw new Error('no button '+arguments[1]); b.click()`, [scope, text]);
const rowOf = (label) => `[...document.querySelectorAll('.sidebar .tree-row')].find(e=>e.querySelector('.label')?.textContent===${JSON.stringify(label)})`;
const updateStatus = `return document.querySelector('.modal .update-status')?.textContent ?? ''`;
/** Waits, trusting host keys on the way. */
async function until(cond, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await s.exec(cond).catch(() => false)) return;
    if ((await s.exec(modalText)).includes("Unknown host")) await clickButton(".modal", "Trust and connect");
    await sleep(200);
  }
  throw new Error("timed out waiting for " + label);
}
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
  // A key-based connection, to have an open session when updating.
  const doc = JSON.parse(await inv("doc_load"));
  doc.connections.push({
    id: crypto.randomUUID(), name: "lab key", parentId: doc.folders[0].id, sort: 0, protocol: "ssh", host: "127.0.0.1", port: 2222,
    username: null, credentialId: doc.credentials.find((c) => c.kind === "privateKey").id, gatewayId: null, notes: "", ssh: {}, rdp: {},
  });
  await inv("doc_save", { doc });
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");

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

  // A tampered latest.json could pair a new version number with an older,
  // genuinely signed release: signatures must name the version announced.
  for (const [file, sig, what] of [
    ["/unversioned.bin", unversionedSig, "without a version"],
    ["/older.bin", olderSig, "for 9.9.8"],
  ]) {
    release("9.9.9", file, sig);
    await inv("update_check");
    const r = await download();
    if (!r.result.includes("signed for a different version")) throw new Error(`signature ${what}: ` + JSON.stringify(r));
  }
  step("an update whose signature is for another version (or none) is refused");

  // ------------------------------------------------------------ UI
  const openUpdatesTab = async () => {
    await s.exec(`document.querySelector('button[aria-label="Settings"]').click()`);
    await s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b=>b.textContent==='Updates').click()`);
    await s.waitFor(`return !!document.querySelector('.modal .update-status')`, "Updates tab");
  };
  release("0.1.0", "/good.bin", goodSig);
  await openUpdatesTab();
  if (!(await s.exec(modalText)).includes("0.1.0")) throw new Error("current version not shown");
  await clickButton(".modal", "Check now");
  await s.waitFor(`return (${updateStatus.replace("return ", "")}) === 'You have the latest version.'`, "latest version text");
  step("Settings › Updates shows the version, and Check now says it is the latest");

  release("9.9.9", "/bad.bin", badSig);
  await clickButton(".modal", "Check now");
  await s.waitFor(`return (${updateStatus.replace("return ", "")}) === 'Version 9.9.9 is available.'`, "available text");
  await clickButton(".modal-footer", "Done");
  await s.waitFor(`return !!document.querySelector('button[aria-label="Update to version 9.9.9"]')`, "footer notice");
  step("a newer version shows a notice at the bottom of the sidebar");

  // Offline at a later check: the notice stays, the error shows in Settings.
  serverDown = true;
  await openUpdatesTab();
  await clickButton(".modal", "Check now");
  await s.waitFor(`return document.querySelector('.modal .update-status')?.classList.contains('error-text')`, "failed check");
  await clickButton(".modal-footer", "Done");
  if (!(await s.exec(`return !!document.querySelector('button[aria-label="Update to version 9.9.9"]')`))) {
    throw new Error("the notice went away after a failed check");
  }
  serverDown = false;
  step("a failed later check (offline) keeps the notice; the error shows in Settings");

  await s.exec(`if(!document.body.textContent.includes('lab key')) ${rowOf("Lab")}.click()`);
  await s.exec(`(${rowOf("lab key")}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await until(`return !!document.querySelector('.tab-pane:not(.hidden) .status-dot.connected')`, "lab key connected");
  await s.exec(`document.querySelector('button[aria-label="Update to version 9.9.9"]').click()`);
  await s.waitFor(`return (document.querySelector('.modal')?.textContent ?? '').includes('Version 9.9.9 is available')`, "update dialog");
  const dialog = await s.exec(modalText);
  if (!(dialog.includes("you have 0.1.0") && dialog.includes("Faster tunnels") && dialog.includes("1 open session will close."))) {
    throw new Error("dialog: " + dialog);
  }
  await s.shot(`${out}/u1-update-dialog.png`);
  step("the dialog shows the notes and warns that the open session will close");

  await clickButton(".modal-footer", "Install and restart");
  await s.waitFor(`return (document.querySelector('.modal')?.textContent ?? '').includes("signature doesn't match the publisher's key")`, "signature error");
  if (!(await s.exec(`return !!document.querySelector('.tab-pane:not(.hidden) .status-dot.connected')`))) throw new Error("the session closed");
  await s.shot(`${out}/u2-bad-signature.png`);
  await clickButton(".modal-footer", "Close");
  step("a wrongly signed update is refused in the dialog; nothing restarts and the session stays open");

  // A download that stalls: Later still closes the dialog, and a retry ends
  // with an error (read timeout) instead of hanging.
  release("9.9.9", "/stall.bin", goodSig);
  await openUpdatesTab();
  await clickButton(".modal", "Check now");
  await s.waitFor(`return (${updateStatus.replace("return ", "")}) === 'Version 9.9.9 is available.'`, "stalled release offered");
  await clickButton(".modal-footer", "Done");
  await s.exec(`document.querySelector('button[aria-label="Update to version 9.9.9"]').click()`);
  await clickButton(".modal-footer", "Install and restart");
  await s.waitFor(`return (document.querySelector('.modal')?.textContent ?? '').includes('Downloading')`, "downloading");
  await sleep(1500);
  await clickButton(".modal-footer", "Later");
  await s.waitFor(`return !document.querySelector('.modal')`, "dialog closed during a stalled download");
  await s.exec(`document.querySelector('button[aria-label="Update to version 9.9.9"]').click()`);
  await clickButton(".modal-footer", "Install and restart");
  await s.waitFor(`return !!document.querySelector('.modal [role="alert"]')`, "stalled download ends with an error", 60000);
  const stalled = await s.exec(`return document.querySelector('.modal [role="alert"]').textContent`);
  await clickButton(".modal-footer", "Close");
  step(`a stalled download can be left with Later, and ends with an error instead of hanging ("${stalled}")`);

  await openUpdatesTab();
  await s.exec(`[...document.querySelectorAll('.modal label.check')].find(l=>l.textContent.includes('Check for updates automatically')).querySelector('input').click()`);
  await clickButton(".modal-footer", "Done");
  await sleep(300);
  const saved = JSON.parse(await inv("settings_get"));
  if (saved.updates?.autoCheck !== false) throw new Error("autoCheck not saved: " + JSON.stringify(saved.updates));
  step("automatic checks can be turned off");
} catch (e) {
  await s.shot(`${out}/u-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
  server.closeAllConnections();
  server.close();
  await sleep(100);
}
