// User name + password prompts: SSH connections without a user name, and
// RDP asking again when the server (NLA) rejects the logon.
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const s = await session(app);
const step = (m) => console.log("✓", m);
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickModal = (text) => s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes(arguments[0])).click()`, [text]);
const open = (name) => s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.querySelector('.label')?.textContent===arguments[0]).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`, [name]);
const closeTabs = () => s.exec(`document.querySelectorAll('.tab .close').forEach(b => b.click())`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Trusts host keys / certificates until a modal containing `needle` shows. */
async function until(needle, label) {
  for (let i = 0; i < 150; i++) {
    const t = await s.exec(modalText);
    if (t.includes(needle)) return t;
    if (t.includes("Unknown host") || t.includes("Unverified server certificate")) await clickModal("Trust");
    await sleep(200);
  }
  throw new Error("timed out waiting for " + label);
}
/** Waits for the active tab to connect, trusting prompts on the way; fails on any login prompt. */
async function connectedWithoutLogin(label) {
  for (let i = 0; i < 150; i++) {
    if (await s.exec(`return !!document.querySelector('.tab.active .status-dot.connected')`)) return;
    const t = await s.exec(modalText);
    if (t.includes("Log in") || t.includes("Password")) throw new Error(`${label}: asked again`);
    if (t.includes("Unknown host") || t.includes("Unverified server certificate")) await clickModal("Trust");
    await sleep(200);
  }
  throw new Error(`${label}: did not connect`);
}
async function login(user, password) {
  await s.exec(`
    const [u, p] = document.querySelectorAll('.modal input[type=text], .modal input[type=password]');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(u, arguments[0]); u.dispatchEvent(new Event('input', { bubbles: true }));
    set.call(p, arguments[1]); p.dispatchEvent(new Event('input', { bubbles: true }));`, [user, password]);
  await clickModal("Continue");
}
const docNow = async () => JSON.parse(await inv("doc_load"));
/** Opens the Lab folder unless it is already open (open folders are remembered). */
const expandLab = () =>
  s.exec(`if (!document.body.textContent.includes('ssh no user')) [...document.querySelectorAll('.tree-row')].find(e=>e.querySelector('.label')?.textContent==='Lab')?.click()`);

try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  const doc = await docNow();
  const folder = doc.folders[0].id;
  const id = () => crypto.randomUUID();
  const credNla = id();
  const conn = (name, protocol, port, extra = {}) => ({
    id: id(), name, parentId: folder, sort: 0, protocol, host: "127.0.0.1", port, username: null, credentialId: null,
    gatewayId: null, notes: "", ssh: {}, rdp: {}, ...extra,
  });
  const noUser1 = conn("ssh no user", "ssh", 2222);
  const noUser2 = conn("ssh no user, vault", "ssh", 2222);
  const nlaStale = conn("nla stale password", "rdp", 3390, { credentialId: credNla });
  const nlaNoUser = conn("nla no user", "rdp", 3390);
  doc.credentials.push({ id: credNla, name: "nla login", username: "tester", kind: "password", keyPath: null, notes: "" });
  doc.connections.push(noUser1, noUser2, nlaStale, nlaNoUser);
  if ((await inv("doc_save", { doc })).startsWith("ERR")) throw new Error("doc_save");
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await expandLab();
  await s.waitFor(`return document.body.textContent.includes('ssh no user')`, "connections");

  // 1. No vault yet: asks for user name + password, remembers the user name.
  await open("ssh no user");
  let t = await until("Enter the user name and password", "login prompt");
  if (!t.includes("Remember the user name for this connection")) throw new Error("wrong save option: " + t);
  await s.shot(`${out}/l1-login-no-vault.png`);
  await login("tester", "testpass123");
  await s.waitFor(`return !!document.querySelector('.tab.active .status-dot.connected')`, "ssh connected");
  await s.waitFor(`return document.querySelector('.toast')?.textContent.includes('User name saved')`, "saved toast");
  if ((await docNow()).connections.find((c) => c.id === noUser1.id).username !== "tester") throw new Error("user name not saved");
  step("SSH without a user name asks for one; it is remembered on the connection");

  // 2. With a vault: saved as a new credential, next time no prompt at all.
  closeTabs();
  if ((await inv("vault_create", { password: "master-pw", remember: false })).startsWith("ERR")) throw new Error("vault");
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')?.textContent.includes('🔓')`, "unlocked");
  await expandLab();
  await open("ssh no user, vault");
  t = await until("Enter the user name and password", "login prompt (vault)");
  if (!t.includes("Save as a new credential")) throw new Error("wrong save option: " + t);
  await login("tester", "wrong-first");
  t = await until("Login failed", "password retry");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickModal("Continue");
  await s.waitFor(`return !!document.querySelector('.tab.active .status-dot.connected')`, "ssh connected (vault)");
  await s.waitFor(`return [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('new credential'))`, "credential toast");
  let d = await docNow();
  const c2 = d.connections.find((c) => c.id === noUser2.id);
  const newCred = d.credentials.find((c) => c.id === c2.credentialId);
  if (!newCred || newCred.username !== "tester") throw new Error("no new credential: " + JSON.stringify(c2));
  await open("ssh no user, vault");
  await connectedWithoutLogin("second ssh tab");
  step("with a vault, the login is saved as a new credential and reused (after a wrong first password)");

  // 3. RDP with NLA and a stale stored password: rejected, asked again, saved.
  closeTabs();
  await inv("secret_update", { credentialId: credNla, update: { password: { set: "old-password" }, privateKey: "keep", passphrase: "keep" } });
  await open("nla stale password");
  t = await until("The user name or password is incorrect", "RDP logon rejected prompt");
  if (!t.includes("Save to credential “nla login”")) throw new Error("wrong save option: " + t);
  const prefilled = await s.exec(`return document.querySelector('.modal input[type=text]').value`);
  if (prefilled !== "tester") throw new Error("user name not prefilled: " + prefilled);
  await s.shot(`${out}/l2-rdp-rejected.png`);
  await login("tester", "testpass123");
  await s.waitFor(`return !!document.querySelector('.tab.active .status-dot.connected')`, "rdp connected", 30000);
  await s.waitFor(`return [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('saved to credential “nla login”') || t.textContent.includes('saved to credential "nla login"'))`, "rdp saved toast");
  await s.shot(`${out}/l3-rdp-connected.png`);
  closeTabs();
  await sleep(1500);
  await open("nla stale password");
  await connectedWithoutLogin("RDP after update");
  step("RDP asks again when NLA rejects the password, and the corrected one is saved");

  // 4. RDP without a user name.
  closeTabs();
  await sleep(1500);
  await open("nla no user");
  t = await until("Enter the user name and password", "RDP login prompt");
  await login("tester", "testpass123");
  await s.waitFor(`return !!document.querySelector('.tab.active .status-dot.connected')`, "rdp (no user) connected", 30000);
  d = await docNow();
  if (!d.connections.find((c) => c.id === nlaNoUser.id).credentialId) throw new Error("RDP login not saved");
  step("RDP without a user name asks for both and saves them");
} catch (e) {
  await s.shot(`${out}/zz-logins-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
