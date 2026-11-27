// Colour tags, favourites/recents, snippets, session logs, split panes with
// typing into all, the search palette and quick connect.
import { readdirSync, readFileSync } from "node:fs";
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const LOGDIR = process.env.E2E_LOGDIR;
const s = await session(app);
const step = (m) => console.log("✓", m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
const docNow = async () => JSON.parse(await inv("doc_load"));
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickButton = (scope, text) =>
  s.exec(`const b=[...document.querySelectorAll(arguments[0] + ' button')].find(b=>(b.textContent.trim()===arguments[1] || (b.firstChild?.textContent ?? '').trim()===arguments[1])); if(!b) throw new Error('no button '+arguments[1]); b.click()`, [scope, text]);
const rowOf = (label, scope = ".sidebar") =>
  `[...document.querySelectorAll('${scope} .tree-row')].find(e=>e.querySelector('.label')?.textContent===${JSON.stringify(label)})`;
const contextMenu = async (selectorExpr, item) => {
  await s.exec(`const r=${selectorExpr}; r.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:120,clientY:150}))`);
  await clickButton(".context-menu", item);
};
const dbl = (expr) => s.exec(`(${expr}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
const setField = (selector, value, event = "input") =>
  s.exec(`
    const el = document.querySelector(arguments[0]);
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, arguments[1]);
    el.dispatchEvent(new Event(arguments[2], { bubbles: true }));`, [selector, value, event]);
const openPalette = async () => {
  await s.exec(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', ctrlKey: true, shiftKey: true, bubbles: true }))`);
  await s.waitFor(`return document.querySelector('.palette input')`, "palette");
};
const paneText = (n) => `return document.querySelectorAll('.tab-pane:not(.hidden) .pane')[${n}]?.querySelector('.xterm-rows')?.textContent ?? ''`;
const connectedPanes = `return document.querySelectorAll('.tab-pane:not(.hidden) .pane .status-dot.connected').length`;
/** Waits for a condition, trusting host-key prompts that come up meanwhile (fresh data folder). */
async function until(cond, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await s.exec(cond).catch(() => false)) return;
    const t = await s.exec(modalText);
    if (t.includes("Unknown host")) await clickButton(".modal", "Trust and connect");
    await sleep(200);
  }
  throw new Error("timed out waiting for " + label);
}

try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  // A key-based connection that logs in without prompts.
  const doc = await docNow();
  const keyCred = doc.credentials.find((c) => c.kind === "privateKey");
  const lab = doc.folders[0];
  doc.connections.push({
    id: crypto.randomUUID(), name: "lab key", parentId: lab.id, sort: 0, protocol: "ssh", host: "127.0.0.1", port: 2222,
    username: null, credentialId: keyCred.id, gatewayId: null, notes: "", ssh: {}, rdp: {},
  });
  await inv("doc_save", { doc });
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await s.exec(`if(!document.body.textContent.includes('lab key')) ${rowOf("Lab")}.click()`);
  await s.waitFor(`return !!${rowOf("lab key")}`, "lab key row");

  // ---------------------------------------------------------- colour tags
  await contextMenu(rowOf("Lab"), "Edit folder…");
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent === 'Edit folder'`, "folder dialog");
  await s.exec(`document.querySelector('.modal button[aria-label="Red"]').click()`);
  await clickButton(".modal-footer", "Save");
  await sleep(300);
  const folderColor = await s.exec(`return getComputedStyle(${rowOf("Lab")}.querySelector('.icon-folder')).color`);
  const inherited = await s.exec(`return ${rowOf("lab key")}.querySelector('.tag-dot')?.style.background`);
  if (folderColor !== "rgb(229, 72, 77)" || inherited !== "rgb(229, 72, 77)") throw new Error(`folder colour: ${folderColor} / ${inherited}`);
  step("a folder colour shows on the folder and is inherited by its connections");

  await contextMenu(rowOf("lab key"), "Edit…");
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent.includes('Edit SSH connection')`, "editor");
  await s.exec(`document.querySelector('.modal button[aria-label="Green"]').click()`);
  await s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b=>b.textContent==='Terminal').click()`);
  await s.exec(`const sel=[...document.querySelectorAll('.modal select')].find(x=>[...x.options].some(o=>o.value==='dracula')); const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; set.call(sel,'dracula'); sel.dispatchEvent(new Event('change',{bubbles:true}))`);
  await clickButton(".modal-footer", "Save");
  await sleep(300);
  if ((await s.exec(`return ${rowOf("lab key")}.querySelector('.tag-dot')?.style.background`)) !== "rgb(48, 164, 108)") throw new Error("own colour not shown");
  step("a connection's own colour overrides the folder's");

  // ---------------------------------------------------------- favourites + recents
  await contextMenu(rowOf("lab key"), "Add to favourites");
  await s.waitFor(`return !!${rowOf("lab key", '[data-section="Favourites"]')}`, "favourites section");
  await dbl(rowOf("lab key", '[data-section="Favourites"]'));
  await until(connectedPanes.replace("return ", "return ") + " >= 1", "lab key connected");
  const tabTag = await s.exec(`return document.querySelector('.tab.active').dataset.tag`);
  const termBg = await s.exec(`return getComputedStyle(document.querySelector('.tab-pane:not(.hidden) .xterm-scrollable-element')).backgroundColor`);
  if (tabTag !== "#30a46c" || termBg !== "rgb(40, 42, 54)") throw new Error(`tab tag ${tabTag}, terminal ${termBg}`);
  await s.waitFor(`return !!${rowOf("lab key", '[data-section="Recent"]')}`, "recent section");
  await s.shot(`${out}/x1-tags-favourites.png`);
  step("favourites and recent sections work; the tab carries the colour and the connection's own colour scheme");

  // ---------------------------------------------------------- snippets
  await openPalette();
  await s.type(await s.find(".palette input"), "Snippets");
  await s.type(await s.find(".palette input"), "");
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent === 'Snippets'`, "snippets dialog");
  await clickButton(".modal", "+ New snippet");
  await setField('.modal input[aria-label="Snippet name"]', "say hi");
  await setField('.modal textarea[aria-label="Snippet text"]', "echo snippet-$((40+2))");
  await clickButton(".modal-footer", "Save");
  await clickButton(".tab-pane:not(.hidden) .session-toolbar", "Snippets");
  await s.exec(`[...document.querySelectorAll('.snippet-item')].find(b=>b.textContent.includes('say hi')).click()`);
  await s.waitFor(paneText(0).replace("?? ''", "?? ''").replace("return ", "return (") + ").includes('snippet-42')", "snippet output");
  step("a saved snippet is sent from the terminal toolbar");

  // ---------------------------------------------------------- split + type into all
  await contextMenu(`document.querySelector('.tab.active')`, "Split right");
  await until(connectedPanes + " === 2", "two panes connected");
  await contextMenu(`document.querySelector('.tab.active')`, "Type into all panes");
  await s.waitFor(`return !!document.querySelector('.tab.active .broadcast-dot')`, "broadcast on");
  await s.type(await s.find(".tab-pane:not(.hidden) .pane:nth-child(1) .xterm-helper-textarea"), "echo bcast-$((3+4))");
  await s.waitFor(`return [0,1].every(i => (document.querySelectorAll('.tab-pane:not(.hidden) .pane')[i].querySelector('.xterm-rows')?.textContent ?? '').includes('bcast-7'))`, "both panes got the command");
  await s.shot(`${out}/x2-split-broadcast.png`);
  await contextMenu(`document.querySelector('.tab.active')`, "Stop typing into all panes");
  await s.type(await s.find(".tab-pane:not(.hidden) .pane:nth-child(1) .xterm-helper-textarea"), "echo solo-$((5+6))");
  await s.waitFor(paneText(0).replace("return ", "return (") + ").includes('solo-11')", "solo command");
  await sleep(500);
  if ((await s.exec(paneText(1))).includes("solo-11")) throw new Error("typing reached the other pane after turning it off");
  await s.exec(`document.querySelectorAll('.tab-pane:not(.hidden) .pane')[1].querySelector('button[aria-label="Close pane"]').click()`);
  await s.waitFor(`return document.querySelectorAll('.tab-pane:not(.hidden) .pane').length === 1`, "pane closed");
  step("split right, typing into all panes, and back to one pane");

  // ---------------------------------------------------------- session log (folder from settings)
  await s.exec(`document.querySelector('button[aria-label="Settings"]').click()`);
  await s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b=>b.textContent==='Terminal').click()`);
  await setField('input[aria-label="Session log folder"]', LOGDIR);
  await clickButton(".modal-footer", "Done");
  await openPalette();
  await s.type(await s.find(".palette input"), "lab key");
  await s.type(await s.find(".palette input"), "");
  await until(`return document.querySelectorAll('.tab').length === 2 && !!document.querySelector('.tab.active .status-dot.connected')`, "second tab via search");
  await s.waitFor(`return [...document.querySelectorAll('.tab-pane:not(.hidden) .session-toolbar button')].some(b => b.textContent.includes('Stop recording'))`, "recording started");
  await s.type(await s.find(".tab-pane:not(.hidden) .xterm-helper-textarea"), "printf '\\033[31mlogged-%s\\033[0m\\n' $((1+1))");
  await s.waitFor(paneText(0).replace("return ", "return (") + ").includes('logged-2')", "logged command output");
  await clickButton(".tab-pane:not(.hidden) .session-toolbar", "■ Stop recording");
  await sleep(300);
  const logs = readdirSync(LOGDIR).filter((f) => f.startsWith("lab_key-") && f.endsWith(".log"));
  if (logs.length !== 1) throw new Error("log files: " + logs);
  const log = readFileSync(`${LOGDIR}/${logs[0]}`, "utf8");
  if (!log.startsWith("# lab key") || !/^logged-2$/m.test(log) || log.includes("\x1b") || log.includes("\r")) {
    throw new Error("log content: " + JSON.stringify(log.slice(0, 400)));
  }
  step("sessions are recorded to the log folder as plain text (colours stripped)");

  // ---------------------------------------------------------- quick connect + save
  await openPalette();
  await s.type(await s.find(".palette input"), "tester@127.0.0.1:2222");
  const first = await s.exec(`return document.querySelector('.palette-item.selected')?.textContent`);
  if (!first.includes("Quick connect to tester@127.0.0.1:2222")) throw new Error("first item: " + first);
  await s.type(await s.find(".palette input"), "");
  for (let i = 0; i < 100; i++) {
    const t = await s.exec(modalText);
    if (t.includes("Unknown host")) await clickButton(".modal", "Trust and connect");
    if (t.includes("Log in to tester@127.0.0.1:2222")) break;
    await sleep(200);
  }
  if ((await s.exec(modalText)).includes("Save to")) throw new Error("quick connect offered to save a password");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickButton(".modal", "Continue");
  await s.waitFor(`return document.querySelectorAll('.tab').length === 3 && !!document.querySelector('.tab.active .status-dot.connected')`, "quick connect tab", 20000);
  const title = await s.exec(`return document.querySelector('.tab.active .title').textContent`);
  if (title !== "tester@127.0.0.1:2222") throw new Error("tab title " + title);
  const before = (await docNow()).connections.length;
  await contextMenu(`document.querySelector('.tab.active')`, "Save as connection…");
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent.includes('New SSH connection')`, "save editor");
  await clickButton(".modal-footer", "Save");
  await sleep(400);
  const saved = (await docNow()).connections;
  const qc = saved.find((c) => c.name === "tester@127.0.0.1:2222");
  if (saved.length !== before + 1 || !qc || qc.host !== "127.0.0.1" || qc.port !== 2222 || qc.username !== "tester") {
    throw new Error("saved: " + JSON.stringify(qc));
  }
  step("quick connect to user@host:port without saving, then 'Save as connection'");

  // ---------------------------------------------------------- remembered after restart
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await s.waitFor(`return !!${rowOf("lab key", '[data-section="Favourites"]')} && !!${rowOf("lab key", '[data-section="Recent"]')}`, "sections after reload");
  const d2 = await docNow();
  if (!d2.snippets?.some((x) => x.name === "say hi")) throw new Error("snippet not saved");
  step("favourites, recents and snippets are remembered");
} catch (e) {
  await s.shot(`${out}/zz-extras-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
