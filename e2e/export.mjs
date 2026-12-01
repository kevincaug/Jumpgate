// Exporting a folder with its passwords and importing it back.
import { existsSync, readFileSync } from "node:fs";
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const file = `${process.env.E2E_WORK}/lab-export.jumpgate`;
const s = await session(app);
const step = (m) => console.log("✓", m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
const docNow = async () => JSON.parse(await inv("doc_load"));
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickButton = (scope, text) =>
  s.exec(`const b=[...document.querySelectorAll(arguments[0] + ' button')].find(b=>b.textContent.trim().startsWith(arguments[1])); if(!b) throw new Error('no button '+arguments[1]); b.click()`, [scope, text]);
const rowOf = (label) => `[...document.querySelectorAll('.sidebar .tree-row')].find(e=>e.querySelector('.label')?.textContent===${JSON.stringify(label)})`;
const contextMenu = async (selectorExpr, item) => {
  await s.exec(`const r=${selectorExpr}; r.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:120,clientY:150}))`);
  await clickButton(".context-menu", item);
};
const setField = (selector, value) =>
  s.exec(`
    const el = document.querySelector(arguments[0]);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, arguments[1]);
    el.dispatchEvent(new Event('input', { bubbles: true }));`, [selector, value]);
const waitModal = (needle, label) => s.waitFor(`return document.querySelector('.modal')?.textContent.includes(${JSON.stringify(needle)})`, label);

let t;
try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  // A vault with the password of "local sshd".
  if ((await inv("vault_create", { password: "master-pw", remember: false })).startsWith("ERR")) throw new Error("vault");
  const doc = await docNow();
  const cred = crypto.randomUUID();
  doc.credentials.push({ id: cred, name: "lab login", username: "tester", kind: "password", keyPath: null, notes: "" });
  const sshd = doc.connections.find((c) => c.name === "local sshd");
  sshd.credentialId = cred;
  sshd.username = null;
  if ((await inv("doc_save", { doc })).startsWith("ERR")) throw new Error("doc_save");
  const set = await inv("secret_update", { credentialId: cred, update: { password: { set: "testpass123" }, privateKey: "keep", passphrase: "keep" } });
  if (set.startsWith("ERR")) throw new Error(set);
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')?.textContent.includes('🔓')`, "unlocked vault");
  // File pickers answer with the export file.
  await s.exec(`const f = arguments[0]; window.__jumpgateDialogs = async (kind) => (kind === 'confirm' ? true : f)`, [file]);

  // ------------------------------------------------------------ export
  await contextMenu(`document.querySelector('.sidebar-tree')`, "Export all connections…");
  await waitModal("Export all connections", "export everything from the tree's menu");
  t = await s.exec(modalText);
  if (!t.includes("4 connections in 1 folder")) throw new Error("export all counts: " + t);
  await clickButton(".modal-footer", "Cancel");
  await contextMenu(rowOf("Lab"), "Export folder…");
  await waitModal("4 connections", "export dialog with counts");
  t = await s.exec(modalText);
  if (!t.includes("Include saved passwords and keys (1)")) throw new Error("no password option: " + t);
  await s.shot(`${out}/e1-export.png`);
  await s.exec(`[...document.querySelectorAll('.modal label')].find(l=>l.textContent.includes('Include saved passwords')).querySelector('input').click()`);
  await clickButton(".modal-footer", "Export…");
  for (let i = 0; i < 50 && !existsSync(file); i++) await sleep(100);
  await s.waitFor(`return !document.querySelector('.modal')`, "export dialog closes");
  const text = readFileSync(file, "utf8");
  const exported = JSON.parse(text);
  if (exported.format !== "jumpgate-export" || exported.connections.length !== 4 || !exported.secrets) {
    throw new Error("unexpected export: " + text.slice(0, 400));
  }
  if (text.includes("testpass123")) throw new Error("the password is in the export in plain text");
  step("everything or a folder exports, with the password staying encrypted");

  // ------------------------------------------------------------ import
  await s.exec(`[...document.querySelectorAll('.sidebar-footer button')].find(b=>b.textContent==='Import').click()`);
  await waitModal("Import connections", "import dialog");
  await s.exec(`[...document.querySelectorAll('.modal label')].find(l=>l.textContent.includes('Jumpgate export')).querySelector('input').click()`);
  await clickButton(".modal", "Choose file…");
  await waitModal("Found", "import preview");
  t = await s.exec(modalText);
  if (!t.includes("1 saved password")) throw new Error("locked password not offered: " + t);
  await setField(".modal input[type=password]", "wrong-pw");
  await clickButton(".modal", "Unlock");
  await s.waitFor(`return document.querySelector('.modal .error-text')?.textContent.includes('did not work')`, "wrong password refused");
  await setField(".modal input[type=password]", "master-pw");
  await clickButton(".modal", "Unlock");
  await waitModal("Save 1 password in the encrypted vault", "password unlocked");
  await setField(".modal input[type=text]", "Restored lab");
  await s.shot(`${out}/e2-import.png`);
  await clickButton(".modal-footer", "Import 4 connections");
  await s.waitFor(`return !document.querySelector('.modal') && !!(${rowOf("Restored lab")})`, "imported folder in the tree");
  const after = await docNow();
  const restoredFolder = after.folders.find((f) => f.name === "Restored lab");
  const restored = after.connections.filter((c) => c.parentId === restoredFolder.id);
  if (restored.length !== 4) throw new Error("expected the 4 Lab connections in the folder, got " + restored.map((c) => c.name));
  const copy = restored.find((c) => c.name === "local sshd");
  if (copy.id === sshd.id || !copy.credentialId || copy.credentialId === cred) throw new Error("the copy must have its own ids");
  const viaJump = restored.find((c) => c.name === "via jump");
  if (viaJump.gatewayId !== copy.id) throw new Error("via jump should go through the imported local sshd");
  const status = JSON.parse(await inv("secret_status", { credentialId: copy.credentialId }));
  if (!status.password) throw new Error("the imported credential has no password");
  step("it imports next to the original, with new ids, its links, and its password once the master password is given");

  // ------------------------------------------------------------ the copy logs in with the imported password
  await s.exec(`${rowOf("Restored lab")}.click()`);
  await s.waitFor(`return !!document.querySelector('.tree-row[data-id="${copy.id}"]')`, "restored connection visible");
  await s.exec(`document.querySelector('.tree-row[data-id="${copy.id}"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  for (let i = 0; i < 100; i++) {
    if (await s.exec(`return !!document.querySelector('.tab .status-dot.connected')`)) break;
    const m = await s.exec(modalText);
    if (m.includes("Unknown host")) await clickButton(".modal", "Trust");
    else if (m.includes("Log in to")) throw new Error("asked for a password: " + m);
    await sleep(200);
  }
  await s.waitFor(`return !!document.querySelector('.tab .status-dot.connected')`, "connected without a password prompt");
  await s.shot(`${out}/e3-connected.png`);
  step("the imported connection logs in with the imported password");
} catch (e) {
  await s.shot(`${out}/zz-export-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
