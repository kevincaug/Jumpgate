import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const s = await session(app);
const step = (m) => console.log("✓", m);
const inv = (cmd, args) => s.exec(`return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(r => JSON.stringify(r), e => 'ERR:' + e)`, [cmd, args]);
try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  await s.exec(`[...document.querySelectorAll('.sidebar-footer button')].find(b=>b.textContent==='Import').click()`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Import connections')`, "import dialog");
  await s.shot(`${out}/i1-dialog.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent==='Cancel').click()`);
  step("import dialog opens");

  const prev = JSON.parse(await inv("import_preview", { kind: "mRemoteNg", paths: [process.env.E2E_SAMPLE], password: null }));
  if (prev.status !== "ok" || prev.ssh !== 1 || prev.rdp !== 1 || prev.passwords !== 1) throw new Error("bad preview " + JSON.stringify(prev));
  step("mRemoteNG preview: 1 SSH, 1 RDP, 1 password");
  const r = await inv("import_apply", { kind: "mRemoteNg", paths: [process.env.E2E_SAMPLE], password: null, folderName: "From mRemoteNG", importPasswords: false });
  if (r.startsWith("ERR")) throw new Error(r);
  await s.exec("location.reload()");
  await s.waitFor(`return document.body.textContent.includes('From mRemoteNG')`, "imported folder in tree");
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('From mRemoteNG')).click()`);
  await s.exec(`const r=[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('Lab servers')); r && r.click()`);
  await s.waitFor(`return document.body.textContent.includes('lab xrdp')`, "imported connections visible");
  await s.shot(`${out}/i2-tree.png`);
  step("imported folder and connections appear in the tree");

  const royal = process.env.E2E_SAMPLE.replace(/confCons\.xml$/, "hosting.rtsz");
  const rp = JSON.parse(await inv("import_preview", { kind: "royalTs", paths: [royal], password: null }));
  if (rp.status !== "ok" || rp.ssh !== 3 || rp.rdp !== 2 || rp.credentials !== 3 || rp.suggestedName !== "Hosting") {
    throw new Error("bad Royal TS preview " + JSON.stringify(rp));
  }
  step("Royal TS preview: 3 SSH, 2 RDP, 3 credentials, named after the document");
  const rr = await inv("import_apply", { kind: "royalTs", paths: [royal], password: null, folderName: rp.suggestedName, importPasswords: false });
  if (rr.startsWith("ERR")) throw new Error(rr);
  await s.exec("location.reload()");
  await s.waitFor(`return document.body.textContent.includes('Hosting')`, "Royal TS folder in tree");
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.querySelector('.label')?.textContent==='Hosting')?.click()`);
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.querySelector('.label')?.textContent==='VPS')?.click()`);
  await s.waitFor(`return document.body.textContent.includes('web (prod)')`, "Royal TS connections visible");
  const credNames = await s.exec(`return window.__TAURI_INTERNALS__.invoke('doc_load').then(d => d.credentials.map(c => c.name + ':' + c.username).sort().join(','))`);
  for (const want of ["Deploy:deploy", "Domain admin:EXAMPLE\\admin", "Hosting root:root"]) {
    if (!credNames.split(",").includes(want)) throw new Error(`credential ${want} missing: ${credNames}`);
  }
  await s.shot(`${out}/i3-royal.png`);
  step("Royal TS import lands with folders and linked credentials");
} catch (e) {
  await s.shot(`${out}/zz-import-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
