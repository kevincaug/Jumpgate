// Saving a typed password to the connection's credential.
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const s = await session(app);
const step = (m) => console.log("✓", m);
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickModal = (text) => s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes(arguments[0])).click()`, [text]);
const open = (name) => s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.querySelector('.label')?.textContent===arguments[0]).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`, [name]);
/** Answers trust prompts until a modal containing `needle` appears. */
async function until(needle, label) {
  for (let i = 0; i < 100; i++) {
    const t = await s.exec(modalText);
    if (t.includes(needle)) return t;
    if (t.includes("Unknown host") || t.includes("Unverified server certificate")) await clickModal("Trust");
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("timed out waiting for " + label);
}
const tabConnected = (n) => `return document.querySelectorAll('.tab .status-dot.connected').length >= ${n}`;

try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  if ((await inv("vault_create", { password: "master-pw", remember: false })).startsWith("ERR")) throw new Error("vault");
  const doc = JSON.parse(await inv("doc_load"));
  const folder = doc.folders[0].id;
  const id = () => crypto.randomUUID();
  const credSsh = id(), credRdp = id();
  doc.credentials.push(
    { id: credSsh, name: "lab login", username: "tester", kind: "password", keyPath: null, notes: "" },
    { id: credRdp, name: "rdp login", username: "tester", kind: "password", keyPath: null, notes: "" },
  );
  const conn = (name, protocol, port, credentialId) => ({
    id: id(), name, parentId: folder, sort: 0, protocol, host: "127.0.0.1", port, username: null, credentialId,
    gatewayId: null, notes: "", ssh: {}, rdp: {},
  });
  doc.connections.push(
    conn("ssh with credential", "ssh", 2222, credSsh),
    conn("rdp sharing it", "rdp", null, credSsh),
    conn("rdp own credential", "rdp", null, credRdp),
  );
  if ((await inv("doc_save", { doc })).startsWith("ERR")) throw new Error("doc_save");
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')?.textContent.includes('🔓')`, "unlocked vault after reload");
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.querySelector('.label')?.textContent==='Lab')?.click()`);
  await s.waitFor(`return document.body.textContent.includes('ssh with credential')`, "connections");

  // 1. Wrong password first, then the right one, with "save" ticked.
  await open("ssh with credential");
  let t = await until("Log in to ssh with credential", "password prompt");
  if (!t.includes("Save to credential “lab login”")) throw new Error("no save option: " + t);
  if (!(await s.exec(`return document.querySelector('.modal input[type=checkbox]').checked`))) throw new Error("save not ticked");
  await s.shot(`${out}/c1-save-option.png`);
  await s.type(await s.find(".modal input[type=password]"), "nope");
  await clickModal("Continue");
  t = await until("Login failed", "retry prompt");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickModal("Continue");
  await s.waitFor(tabConnected(1), "ssh connected");
  await s.waitFor(`return document.querySelector('.toast')?.textContent.includes('Password saved to credential')`, "saved toast");
  const st = JSON.parse(await inv("secret_status", { credentialId: credSsh }));
  if (!st.password) throw new Error("password not stored");
  step("typed password is saved to the credential after a successful login (not the wrong one)");

  // 2. A second tab uses the saved password: no prompt at all.
  await open("ssh with credential");
  await s.waitFor(tabConnected(2), "second ssh tab connected", 20000);
  if ((await s.exec(modalText)).includes("Log in")) throw new Error("asked again");
  step("the next connection uses the saved password");

  // 3. An RDP connection sharing the credential logs on without asking.
  await open("rdp sharing it");
  for (let i = 0; i < 100 && !(await s.exec(tabConnected(3))); i++) {
    const m = await s.exec(modalText);
    if (m.includes("Log in")) throw new Error("RDP asked for the shared password");
    if (m.includes("Unverified server certificate")) await clickModal("Trust");
    await new Promise((r) => setTimeout(r, 200));
  }
  await s.waitFor(tabConnected(3), "rdp connected", 20000);
  step("RDP with the same credential logs on with the saved password");

  // 4. RDP prompt saves too.
  await open("rdp own credential");
  t = await until("Log in to rdp own credential", "rdp password prompt");
  if (!t.includes("Save to credential “rdp login”")) throw new Error("no save option on RDP prompt");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickModal("Continue");
  for (let i = 0; i < 100; i++) {
    if (JSON.parse(await inv("secret_status", { credentialId: credRdp })).password) break;
    const m = await s.exec(modalText);
    if (m.includes("Unverified server certificate")) await clickModal("Trust");
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!JSON.parse(await inv("secret_status", { credentialId: credRdp })).password) throw new Error("RDP password not saved");
  await s.shot(`${out}/c2-saved.png`);
  step("a password typed for RDP is saved once the logon succeeds");
} catch (e) {
  await s.shot(`${out}/zz-creds-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
