// SSH agent logins and forwarding, split shortcuts, moving between panes
// with the keyboard, and dragging pane dividers.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const KEY = process.env.E2E_AGENT_KEY;
const step = (m) => console.log("✓", m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A private agent holding the test key.
const agentDir = mkdtempSync(join(tmpdir(), "ca-agent-"));
const SOCK = join(agentDir, "agent.sock");
const agent = spawn("ssh-agent", ["-D", "-a", SOCK], { stdio: "ignore" });
for (let i = 0; i < 100 && !existsSync(SOCK); i++) await sleep(50);
const agentEnv = { ...process.env, SSH_AUTH_SOCK: SOCK };
execFileSync("ssh-add", [KEY], { env: agentEnv, stdio: "ignore" });
const FINGERPRINT = execFileSync("ssh-add", ["-l"], { env: agentEnv }).toString().split(" ")[1];

const s = await session(app);
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
const docNow = async () => JSON.parse(await inv("doc_load"));
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickButton = (scope, text) =>
  s.exec(`const b=[...document.querySelectorAll(arguments[0] + ' button')].find(b=>(b.textContent.trim()===arguments[1] || (b.firstChild?.textContent ?? '').trim()===arguments[1])); if(!b) throw new Error('no button '+arguments[1]); b.click()`, [scope, text]);
const rowOf = (label) => `[...document.querySelectorAll('.sidebar .tree-row')].find(e=>e.querySelector('.label')?.textContent===${JSON.stringify(label)})`;
const dbl = (expr) => s.exec(`(${expr}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
const contextMenu = async (selectorExpr, item) => {
  await s.exec(`const r=${selectorExpr}; r.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:300,clientY:60}))`);
  await clickButton(".context-menu", item);
};
const setField = (selector, value) =>
  s.exec(`
    const el = document.querySelector(arguments[0]);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, arguments[1]);
    el.dispatchEvent(new Event('input', { bubbles: true }));`, [selector, value]);
const PANES = `document.querySelectorAll('.tab-pane:not(.hidden) .pane')`;
const paneText = (n) => `return ${PANES}[${n}]?.querySelector('.xterm-rows')?.textContent ?? ''`;
const connectedPanes = `return document.querySelectorAll('.tab-pane:not(.hidden) .pane .status-dot.connected').length`;
const activePane = `return [...${PANES}].findIndex(p => p.classList.contains('active'))`;
const rects = () => s.exec(`return [...${PANES}].map(p => { const r = p.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })`);
/** A key press as the focused element (the terminal) receives it. */
const press = (init) =>
  s.exec(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, arguments[0])))`, [init]);
/** Sends a command line to a pane's session (WebDriver typing can reorder shifted keys). */
const typeIn = async (pane, text) => {
  const id = await s.exec(`return ${PANES}[${pane}].dataset.session`);
  const r = await inv("ssh_input", { sessionId: id, data: text.replace(/\n/g, "\r") });
  if (String(r).startsWith("ERR")) throw new Error(r);
};
const plusCount = async (pane) => ((await s.exec(paneText(pane))).match(/\+/g) ?? []).length;
/** Waits, trusting host keys; fails if a password is asked for unless `allowPassword`. */
async function until(cond, label, { timeout = 20000, allowPassword = false } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await s.exec(cond).catch(() => false)) return;
    const t = await s.exec(modalText);
    if (t.includes("Unknown host")) await clickButton(".modal", "Trust and connect");
    else if (!allowPassword && /password/i.test(t) && !t.includes("Settings")) throw new Error(`unexpected prompt while waiting for ${label}: ${t}`);
    await sleep(200);
  }
  throw new Error("timed out waiting for " + label);
}
const sttySize = async (pane, tag) => {
  await typeIn(pane, `echo ${tag}=$(stty size | tr ' ' x)\n`);
  await s.waitFor(paneText(pane).replace("return ", "return /" + tag + "=\\d+x\\d+/.test(") + ")", `${tag} output`);
  const m = (await s.exec(paneText(pane))).match(new RegExp(tag + "=(\\d+)x(\\d+)"));
  return { rows: +m[1], cols: +m[2] };
};

try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  const doc = await docNow();
  const lab = doc.folders[0];
  const keyCred = doc.credentials.find((c) => c.kind === "privateKey");
  const conn = (name, extra) => ({
    id: crypto.randomUUID(), name, parentId: lab.id, sort: 0, protocol: "ssh", host: "127.0.0.1", port: 2222,
    username: "tester", credentialId: null, gatewayId: null, notes: "", ssh: {}, rdp: {}, ...extra,
  });
  doc.connections.push(
    conn("lab key", { username: null, credentialId: keyCred.id }),
    conn("agent only"),
    conn("no agent", { ssh: { useAgent: false } }),
  );
  await inv("doc_save", { doc });
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await s.exec(`if(!document.body.textContent.includes('agent only')) ${rowOf("Lab")}.click()`);
  await s.waitFor(`return !!${rowOf("agent only")}`, "rows");

  // ------------------------------------------------------------ agent setting
  await s.exec(`document.querySelector('button[aria-label="Settings"]').click()`);
  await s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b=>b.textContent==='SSH').click()`);
  await setField('input[aria-label="SSH agent"]', "/nonexistent/agent.sock");
  await clickButton(".modal", "Check agent");
  await s.waitFor(`return document.querySelector('.agent-check .error-text')?.textContent.includes('nonexistent')`, "error for a wrong path");
  await setField('input[aria-label="SSH agent"]', SOCK);
  await clickButton(".modal", "Check agent");
  await s.waitFor(`return document.querySelector('.agent-keys')?.textContent.includes(${JSON.stringify(FINGERPRINT)})`, "agent key listed");
  await s.shot(`${out}/p1-agent-settings.png`);
  await clickButton(".modal-footer", "Done");
  const saved = JSON.parse(await inv("settings_get"));
  if (saved.ssh?.agentPath !== SOCK) throw new Error("agent path not saved: " + JSON.stringify(saved.ssh));
  step("Settings → SSH checks the agent: an error for a wrong path, the key's fingerprint for the right one");

  // ------------------------------------------------------------ agent login + forwarding
  await dbl(rowOf("agent only"));
  await until(connectedPanes + " === 1", "agent login");
  await typeIn(0, "ssh-add -l >/dev/null 2>&1; echo fwd=$?\n");
  await s.waitFor(paneText(0).replace("return ", "return (") + ").includes('fwd=2')", "no agent on the server");
  step("a connection without a password or key logs in with the agent's key; no agent is forwarded by default");

  await contextMenu(rowOf("agent only"), "Edit…");
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent.includes('Edit SSH connection')`, "editor");
  await s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b=>b.textContent==='Terminal').click()`);
  await s.exec(`[...document.querySelectorAll('.modal label.check')].find(l=>l.textContent.includes('Forward the agent')).querySelector('input').click()`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Only for servers you trust')`, "forwarding warning");
  await clickButton(".modal-footer", "Save");
  await sleep(300);
  if (!(await docNow()).connections.find((c) => c.name === "agent only").ssh.forwardAgent) throw new Error("forwardAgent not saved");
  await contextMenu(`document.querySelector('.tab.active')`, "Reconnect");
  await until(connectedPanes + " === 1", "reconnected");
  await typeIn(0, "ssh-add -l\n");
  await s.waitFor(paneText(0).replace("return ", "return (") + `).includes(${JSON.stringify(FINGERPRINT)})`, "forwarded key listed on the server");
  await s.shot(`${out}/p2-agent-forwarding.png`);
  step("with “Forward the agent” on, ssh-add -l on the server lists the local agent's key");

  await dbl(rowOf("no agent"));
  await until(`return /password/i.test(document.querySelector('.modal')?.textContent ?? '')`, "password prompt", { allowPassword: true });
  await clickButton(".modal", "Cancel");
  step("with the agent turned off for a connection, it asks for the password instead");
  // Close the two agent tabs.
  await s.exec(`document.querySelectorAll('.tab .close').forEach(b => b.click())`);
  await s.waitFor(`return document.querySelectorAll('.tab').length === 0`, "tabs closed");

  // ------------------------------------------------------------ split shortcuts
  await dbl(rowOf("lab key"));
  await until(connectedPanes + " === 1", "lab key connected");
  await typeIn(0, "echo first-pane-$((1+1))\n");
  await s.waitFor(paneText(0).replace("return ", "return (") + ").includes('first-pane-2')", "first pane output");
  const before = await sttySize(0, "full");
  const plusBefore = await plusCount(0);

  await press({ key: "+", code: "Equal", altKey: true, shiftKey: true });
  await until(connectedPanes + " === 2", "split right");
  let r = await rects();
  if (!(Math.abs(r[0][2] - r[1][2]) <= 2 && r[1][0] > r[0][0] && r[0][1] === r[1][1])) throw new Error("split right layout " + JSON.stringify(r));
  if (!(await s.exec(paneText(0))).includes("first-pane-2")) throw new Error("the first pane was reconnected by splitting");
  if ((await s.exec(activePane)) !== 1) throw new Error("the new pane is not active");
  if ((await plusCount(0)) !== plusBefore) throw new Error("the shortcut reached the terminal");

  await press({ key: "_", code: "Minus", altKey: true, shiftKey: true });
  await until(connectedPanes + " === 3", "split down");
  r = await rects();
  // a | (b over c)
  if (!(r[1][0] === r[2][0] && r[2][1] > r[1][1] && Math.abs(r[1][3] - r[2][3]) <= 2 && r[0][3] > r[1][3] * 1.8)) {
    throw new Error("split down layout " + JSON.stringify(r));
  }
  if (!(await s.exec(paneText(0))).includes("first-pane-2")) throw new Error("the first pane was reconnected by the second split");
  step("Alt+Shift+= splits right and Alt+Shift+- splits the active pane down, without reconnecting the others");

  // ------------------------------------------------------------ moving between panes
  await press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true });
  await s.waitFor(`return (${activePane.replace("return ", "")}) === 0`, "focus moved left");
  await press({ key: "ArrowRight", code: "ArrowRight", altKey: true });
  await s.waitFor(`return (${activePane.replace("return ", "")}) === 1`, "focus moved right");
  await press({ key: "ArrowDown", code: "ArrowDown", altKey: true });
  await s.waitFor(`return (${activePane.replace("return ", "")}) === 2`, "focus moved down");
  // Nothing further down: the key goes to the terminal, focus stays.
  await press({ key: "ArrowDown", code: "ArrowDown", altKey: true });
  await sleep(200);
  if ((await s.exec(activePane)) !== 2) throw new Error("focus moved with no pane below");
  step("Alt+arrow keys move between panes (and pass through when there is no pane that way)");

  // ------------------------------------------------------------ dragging dividers
  const narrow = await sttySize(0, "half");
  /** Centre of a divider, checking that it is what the mouse would hit there. */
  const dividerAt = async (dir) => {
    const [x, y, hit] = await s.exec(`const el = document.querySelector('.tab-pane:not(.hidden) .divider.' + arguments[0]); const d = el.getBoundingClientRect();
      const x = d.left + d.width / 2, y = d.top + d.height / 2, top = document.elementFromPoint(x, y);
      return [x, y, top === el ? 'divider' : (top?.className || top?.tagName) + ' in ' + (top?.parentElement?.className ?? '')]`, [dir]);
    if (hit !== "divider") throw new Error(`the ${dir} divider is covered by ${hit}`);
    return [x, y];
  };
  const v = await dividerAt("row");
  await s.drag(v[0], v[1], v[0] - 200, v[1]);
  await sleep(300);
  const r2 = await rects();
  if (!(Math.abs(r2[0][2] - (r[0][2] - 200)) <= 3 && Math.abs(r2[1][2] - (r[1][2] + 200)) <= 3 && r2[2][2] === r2[1][2])) {
    throw new Error("dragging the vertical divider " + JSON.stringify([r, r2]));
  }
  const dragged = await sttySize(0, "drag");
  if (!(dragged.cols < narrow.cols - 15 && narrow.cols < before.cols)) throw new Error(`server sizes ${JSON.stringify([before, narrow, dragged])}`);
  const h = await dividerAt("column");
  await s.drag(h[0], h[1], h[0], h[1] - 120);
  await sleep(300);
  const r3 = await rects();
  if (!(Math.abs(r3[1][3] - (r2[1][3] - 120)) <= 3 && Math.abs(r3[2][3] - (r2[2][3] + 120)) <= 3 && r3[0][3] === r2[0][3])) {
    throw new Error("dragging the horizontal divider " + JSON.stringify([r2, r3]));
  }
  await s.shot(`${out}/p3-dragged-dividers.png`);
  step(`dragging dividers resizes the panes on either side, and the server is told (${narrow.cols} → ${dragged.cols} columns)`);

  await s.exec(`document.querySelector('.tab-pane:not(.hidden) .divider.row').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await sleep(200);
  const r4 = await rects();
  if (Math.abs(r4[0][2] - r4[1][2]) > 2) throw new Error("double-click did not even out " + JSON.stringify(r4));
  await contextMenu(`document.querySelector('.tab.active')`, "Even out pane sizes");
  await sleep(200);
  const r5 = await rects();
  if (Math.abs(r5[1][3] - r5[2][3]) > 2) throw new Error("even out did not reset the stacked panes " + JSON.stringify(r5));
  step("double-clicking a divider, or “Even out pane sizes”, makes the panes equal again");

  // ------------------------------------------------------------ menu shortcuts, closing
  await s.exec(`document.querySelector('.tab.active').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:300,clientY:60}))`);
  const menuText = await s.exec(`return document.querySelector('.context-menu').textContent`);
  await s.exec(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await s.exec(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  if (!menuText.includes("Split rightAlt+Shift+=") || !menuText.includes("Split downAlt+Shift+-")) throw new Error("menu shortcuts: " + menuText);
  // Close the top-right pane: the bottom-right one takes the whole right side.
  await s.exec(`${PANES}[0].querySelector('.xterm-helper-textarea').focus()`);
  await press({ key: "ArrowRight", code: "ArrowRight", altKey: true });
  await s.waitFor(`return (${activePane.replace("return ", "")}) === 1`, "top-right active");
  await press({ key: "W", code: "KeyW", ctrlKey: true, shiftKey: true });
  await s.waitFor(`return ${PANES}.length === 2`, "pane closed");
  const r6 = await rects();
  if (!(r6[1][3] === r6[0][3] && Math.abs(r6[0][2] - r6[1][2]) <= 2)) throw new Error("after closing " + JSON.stringify(r6));
  if (!(await s.exec(paneText(0))).includes("first-pane-2")) throw new Error("the first pane was reconnected by closing another");
  await s.shot(`${out}/p4-after-close.png`);
  step("the tab menu shows the shortcuts; closing a pane gives its space to its neighbour");
} catch (e) {
  await s.shot(`${out}/p-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
  agent.kill();
}
