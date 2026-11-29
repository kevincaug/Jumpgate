// SFTP file panel: folder uploads (and merging into an existing folder),
// several items downloaded at once, failures listed per file, cancelling,
// and deleting several items. Native file dialogs and confirmations can't
// be driven through WebDriver, so the test answers them by intercepting the
// app's calls to the dialog plugin.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, writeFileSync, ftruncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const step = (m) => console.log("✓", m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ local files
const work = mkdtempSync(join(tmpdir(), "ca-files-"));
const proj = join(work, "proj");
mkdirSync(join(proj, "src/deep"), { recursive: true });
mkdirSync(join(proj, "empty"));
mkdirSync(join(proj, "many"));
writeFileSync(join(proj, "README"), "hello\n");
writeFileSync(join(proj, "run.sh"), "#!/bin/sh\necho ran-$((40+2))\n");
chmodSync(join(proj, "run.sh"), 0o755);
writeFileSync(join(proj, "src/deep/big.bin"), Buffer.alloc(2_000_000, 7));
for (let i = 0; i < 20; i++) writeFileSync(join(proj, `many/f${String(i).padStart(2, "0")}.txt`), `file ${i}\n`);
const PROJ_FILES = 23;
const note = join(work, "note.txt");
writeFileSync(note, "a note\n");
// Big enough that the upload is still running when Cancel is clicked (sparse: no disk used here).
const huge = join(work, "huge.bin");
const fd = openSync(huge, "w");
ftruncateSync(fd, 1024 * 1024 * 1024);
closeSync(fd);
const dest = join(work, "downloads");
const dest2 = join(work, "downloads2");
mkdirSync(dest);
mkdirSync(dest2);

/** Relative path → sha256 of every file below `root` ("dir/" for folders). */
function tree(root) {
  const outMap = {};
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        outMap[rel + name + "/"] = "";
        walk(p, rel + name + "/");
      } else outMap[rel + name] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root, "");
  return outMap;
}

const s = await session(app);
const inv = (cmd, args = {}) =>
  s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r ?? null), e => 'ERR:' + e)`, [cmd, args]);
const docNow = async () => JSON.parse(await inv("doc_load"));
const modalText = `return document.querySelector('.modal')?.textContent ?? ''`;
const clickButton = (scope, text) =>
  s.exec(`const b=[...document.querySelectorAll(arguments[0] + ' button')].find(b=>(b.textContent.trim()===arguments[1] || (b.firstChild?.textContent ?? '').trim()===arguments[1])); if(!b) throw new Error('no button '+arguments[1]); b.click()`, [scope, text]);
const rowOf = (label) => `[...document.querySelectorAll('.sidebar .tree-row')].find(e=>e.querySelector('.label')?.textContent===${JSON.stringify(label)})`;
const fileRow = (name) => `[...document.querySelectorAll('.sftp-list tr.entry')].find(r => r.title === ${JSON.stringify(name)})`;
const transferRows = (name) => `[...document.querySelectorAll('.transfer')].filter(t => t.dataset.transfer === ${JSON.stringify(name)})`;
const clickRow = (name, mods = {}) =>
  s.exec(`(${fileRow(name)}).dispatchEvent(new MouseEvent('click', Object.assign({ bubbles: true }, arguments[0])))`, [mods]);
/** Queues answers for the next dialogs (file pickers: paths; confirmations: true/false). */
const answerDialogs = (...answers) => s.exec(`window.__dialogAnswers.push(...arguments[0])`, [answers]);
const lastDialog = () => s.exec(`return JSON.stringify(window.__dialogLog[window.__dialogLog.length - 1] ?? null)`).then(JSON.parse);
let sessionId;
const typeIn = (text) => inv("ssh_input", { sessionId, data: text.replace(/\n/g, "\r") });
const termText = `return document.querySelector('.tab-pane:not(.hidden) .xterm-rows')?.textContent ?? ''`;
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
  const doc = await docNow();
  const keyCred = doc.credentials.find((c) => c.kind === "privateKey");
  doc.connections.push({
    id: crypto.randomUUID(), name: "lab key", parentId: doc.folders[0].id, sort: 0, protocol: "ssh", host: "127.0.0.1", port: 2222,
    username: null, credentialId: keyCred.id, gatewayId: null, notes: "", ssh: {}, rdp: {},
  });
  await inv("doc_save", { doc });
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await s.exec(`if(!document.body.textContent.includes('lab key')) ${rowOf("Lab")}.click()`);
  await s.waitFor(`return !!${rowOf("lab key")}`, "row");
  await s.exec(`(${rowOf("lab key")}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await until(`return !!document.querySelector('.tab-pane:not(.hidden) .status-dot.connected')`, "connected");
  sessionId = await s.exec(`return document.querySelector('.tab-pane:not(.hidden) .pane').dataset.session`);

  // Answer native dialogs from the queue (see src/lib/dialogs.ts).
  await s.exec(`
    window.__dialogAnswers = []; window.__dialogLog = [];
    window.__jumpgateDialogs = (kind, arg) => {
      window.__dialogLog.push({ kind, arg });
      const a = window.__dialogAnswers.shift();
      return Promise.resolve(kind === 'confirm' ? a === true : (a ?? null));
    };`);

  await typeIn("rm -rf ~/e2e-files && mkdir ~/e2e-files && echo made-$((1+1))\n");
  await s.waitFor(termText.replace("return ", "return (") + ").includes('made-2')", "remote work folder");
  await clickButton(".tab-pane:not(.hidden) .session-toolbar", "Files");
  await s.waitFor(`return document.querySelector('.sftp-bar input')?.value.startsWith('/')`, "file panel");
  await s.exec(`const i = document.querySelector('.sftp-bar input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '/home/tester/e2e-files'); i.dispatchEvent(new Event('input', { bubbles: true })); i.form ? i.form.requestSubmit() : i.closest('form').requestSubmit()`);
  await s.waitFor(`return document.querySelector('.sftp-bar input').value === '/home/tester/e2e-files' && document.querySelector('.sftp-bar .hint').textContent === '0 items'`, "empty work folder");
  if (!(await s.exec(`return [...document.querySelectorAll('.sftp-bar button')].find(b => b.textContent.startsWith('Download')).disabled`))) {
    throw new Error("Download is enabled with nothing selected");
  }

  // ------------------------------------------------------------ folder upload
  await answerDialogs([proj]);
  await clickButton(".sftp-bar", "Upload folder…");
  await s.waitFor(`return ${transferRows("proj")}.some(t => t.classList.contains('done'))`, "folder upload", 30000);
  const upText = await s.exec(`return ${transferRows("proj")}[0].textContent`);
  if (!upText.includes(`${PROJ_FILES} files`) || !upText.includes("📁")) throw new Error("upload row: " + upText);
  await s.waitFor(`return !!(${fileRow("proj")})`, "uploaded folder listed");
  await typeIn("ls ~/e2e-files/proj/empty && ~/e2e-files/proj/run.sh && ls ~/e2e-files/proj/many | wc -l\n");
  await s.waitFor(termText.replace("return ", "return (") + ").includes('ran-42')", "uploaded script runs on the server");
  step(`a folder uploads with its subfolders (also empty ones) and permissions (${await s.exec(`return ${transferRows("proj")}[0].querySelector('.status').textContent`)})`);

  // Uploading it again asks first; "Cancel" uploads nothing, "Replace" merges.
  await answerDialogs([proj], false);
  await clickButton(".sftp-bar", "Upload folder…");
  await s.waitFor(`return window.__dialogLog.length === 3`, "replace question");
  const question = await lastDialog();
  if (!(question.kind === "confirm" && question.arg.message.includes("“proj” already exists"))) throw new Error(JSON.stringify(question));
  await sleep(500);
  if ((await s.exec(`return ${transferRows("proj")}.length`)) !== 1) throw new Error("uploaded although Cancel was chosen");
  await answerDialogs([proj], true);
  await clickButton(".sftp-bar", "Upload folder…");
  await s.waitFor(`return ${transferRows("proj")}.filter(t => t.classList.contains('done')).length === 2`, "merge upload", 30000);
  step("uploading onto an existing folder asks first: Cancel uploads nothing, Replace merges");

  // ------------------------------------------------------------ several items down
  await answerDialogs([note]);
  await clickButton(".sftp-bar", "Upload files…");
  await s.waitFor(`return ${transferRows("note.txt")}.some(t => t.classList.contains('done')) && !!(${fileRow("note.txt")})`, "file upload");
  await clickRow("proj");
  await clickRow("note.txt", { ctrlKey: true });
  await s.waitFor(`return document.querySelector('.sftp-bar .hint').textContent === '2 selected'`, "two selected");
  await s.exec(`(${fileRow("note.txt")}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 900, clientY: 200 }))`);
  await answerDialogs(dest);
  await clickButton(".context-menu", "Download 2 items…");
  await s.waitFor(`return ${transferRows("proj")}.filter(t => t.classList.contains('done')).length === 3 && ${transferRows("note.txt")}.filter(t => t.classList.contains('done')).length === 2`, "downloads", 30000);
  const expected = tree(proj);
  const got = tree(join(dest, "proj"));
  if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error("downloaded tree differs");
  if (readFileSync(join(dest, "note.txt"), "utf8") !== "a note\n") throw new Error("note.txt");
  if (!(statSync(join(dest, "proj/run.sh")).mode & 0o100)) throw new Error("run.sh lost its executable bit");
  await s.shot(`${out}/f1-transfers.png`);
  step("a folder and a file selected together download into a chosen folder; identical contents, permissions kept");

  // Downloading into a folder that has them already asks first.
  // A single file uses a save dialog (the OS asks about replacing there);
  // no answer = the dialog was closed.
  await clickRow("note.txt");
  await clickButton(".sftp-bar", "Download…");
  await sleep(300);
  const saveCall = await lastDialog();
  if (saveCall.kind !== "save" || saveCall.arg.defaultPath !== "note.txt") throw new Error("single file: " + JSON.stringify(saveCall));
  await clickRow("proj");
  await answerDialogs(dest, false);
  await clickButton(".sftp-bar", "Download…");
  await s.waitFor(`return window.__dialogLog.some(d => d.kind === 'confirm' && d.arg.message.includes('“proj” already exists in ' + ${JSON.stringify(dest)}))`, "replace question for download");
  step("a single file is saved through a save dialog; a folder that is already there is only replaced after asking");

  // ------------------------------------------------------------ failures are listed
  await typeIn("chmod 000 ~/e2e-files/proj/many/f05.txt && echo locked-$((2+3))\n");
  await s.waitFor(termText.replace("return ", "return (") + ").includes('locked-5')", "chmod");
  await answerDialogs(dest2);
  await clickButton(".sftp-bar", "Download…");
  await s.waitFor(`return ${transferRows("proj")}.filter(t => t.classList.contains('done')).length === 4`, "download with a failure", 30000);
  const failText = await s.exec(`return ${transferRows("proj")}[0].querySelector('.status').textContent`);
  if (!new RegExp(`^${PROJ_FILES - 1} files, [\\d.]+ MB · 1 failed$`).test(failText)) throw new Error("status: " + failText);
  await s.exec(`${transferRows("proj")}[0].querySelector('button').click()`);
  await s.waitFor(`return ${transferRows("proj")}[0].querySelector('.transfer-details')?.textContent.includes('proj/many/f05.txt')`, "details");
  const detail = await s.exec(`return ${transferRows("proj")}[0].querySelector('.transfer-details').textContent`);
  if (!/permission denied/i.test(detail)) throw new Error("details: " + detail);
  await s.shot(`${out}/f2-failure-details.png`);
  try {
    statSync(join(dest2, "proj/many/f05.txt"));
    throw new Error("an unreadable file left an empty copy");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  step(`a file the server won't let us read is listed under Details (${failText}); everything else is copied`);

  // ------------------------------------------------------------ cancel
  await answerDialogs([huge]);
  await clickButton(".sftp-bar", "Upload files…");
  await s.waitFor(`return ${transferRows("huge.bin")}[0]?.querySelector('.status')?.textContent.endsWith('%')`, "huge upload running");
  await s.exec(`document.querySelector('button[aria-label="Cancel huge.bin"]').click()`);
  await s.waitFor(`return ${transferRows("huge.bin")}[0].classList.contains('cancelled')`, "cancelled", 15000);
  const listing = JSON.parse(await inv("sftp_list", { sessionId, path: "/home/tester/e2e-files" }));
  if (listing.some((e) => e.name === "huge.bin")) throw new Error("the cancelled upload left a partial file");
  step("Cancel stops a running upload and removes the partial file");

  // ------------------------------------------------------------ delete several
  await typeIn("chmod 644 ~/e2e-files/proj/many/f05.txt\n");
  await clickButton(".transfers-head", "Clear finished");
  await s.waitFor(`return !document.querySelector('.transfer')`, "cleared");
  await clickRow("proj");
  await clickRow("note.txt", { shiftKey: true });
  await s.exec(`(${fileRow("proj")}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 900, clientY: 200 }))`);
  await answerDialogs(true);
  await clickButton(".context-menu", "Delete 2 items…");
  await s.waitFor(`return document.querySelector('.sftp-bar .hint').textContent === '0 items'`, "deleted");
  step("several selected items are deleted together after confirming");
  await typeIn("rm -rf ~/e2e-files\n");
} catch (e) {
  await s.shot(`${out}/f-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
