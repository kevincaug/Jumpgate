import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const s = await session(app);
const step = (m) => console.log("✓", m);
try {
  await s.waitFor(`return document.querySelectorAll('.tree-row').length > 0`, "tree");
  // Expand the "Lab" folder if collapsed.
  await s.exec(`const f=[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('Lab')); if(!document.body.textContent.includes('local sshd')) f.click();`);
  await s.waitFor(`return document.body.textContent.includes('local sshd')`, "connection row");
  await s.shot(`${out}/01-tree.png`);
  step("tree shows folder and connections");

  await s.exec(`const el=[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('local sshd')); el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Unknown host')`, "host key prompt");
  await s.shot(`${out}/02-hostkey.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes('Trust')).click()`);
  step("host key prompt shown and accepted");

  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Password')`, "password prompt");
  const pw = await s.find(".modal input[type=password]");
  await s.type(pw, "testpass123");
  await s.shot(`${out}/03-password.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes('Continue')).click()`);
  step("password prompt answered");

  await s.waitFor(`return document.querySelector('.tab .status-dot.connected')`, "connected tab");
  const ta = await s.find(".tab-pane:not(.hidden) .xterm-helper-textarea");
  await s.type(ta, "echo e2e-$((6*7)) && whoami\n");
  await s.waitFor(`return document.querySelector('.tab-pane:not(.hidden) .xterm-rows')?.textContent.includes('e2e-42')`, "terminal output");
  step("terminal round-trip works (typed command, saw output)");

  await s.exec(`[...document.querySelectorAll('.session-toolbar button')].find(b=>b.textContent.startsWith('Tunnels')).click()`);
  await s.waitFor(`return document.querySelector('.popover')?.textContent.includes('15432')`, "tunnel list");
  const tunnelActive = await s.exec(`return document.querySelector('.popover input[type=checkbox]').checked`);
  if (!tunnelActive) throw new Error("auto-start tunnel is not active");
  await s.shot(`${out}/04-terminal-tunnels.png`);
  step("auto-start tunnel is active");

  await s.exec(`[...document.querySelectorAll('.session-toolbar button')].find(b=>b.textContent==='Files').click()`);
  await s.waitFor(`return document.querySelectorAll('.sftp-list tr.entry').length > 0 || document.querySelector('.sftp-list')?.textContent.includes('.bashrc')`, "sftp listing");
  await s.shot(`${out}/05-sftp.png`);
  step("SFTP panel lists the home directory");

  // Jump-host connection with a key credential (no prompts expected besides host key for 'localhost').
  await s.exec(`const el=[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('via jump')); el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));`);
  // The gateway has no saved credential, so its password is asked first.
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Log in to local sshd')`, "gateway password prompt");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes('Continue')).click()`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Unknown host')`, "host key prompt (jump target)");
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes('Trust')).click()`);
  await s.waitFor(`return document.querySelectorAll('.tab .status-dot.connected').length === 2`, "second tab connected");
  const ta2 = await s.find(".tab-pane:not(.hidden) .xterm-helper-textarea");
  await s.type(ta2, "echo jump-$((40+2))\n");
  await s.waitFor(`return document.querySelector('.tab-pane:not(.hidden) .xterm-rows')?.textContent.includes('jump-42')`, "jump terminal output");
  await s.shot(`${out}/06-jump.png`);
  step("jump-host connection with key credential works");

  // Editor dialog opens with tunnels section.
  await s.exec(`const el=[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('local sshd')); el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:120}));`);
  await s.exec(`[...document.querySelectorAll('.context-menu button')].find(b=>b.textContent.startsWith('Edit')).click()`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Edit SSH connection')`, "editor");
  await s.shot(`${out}/07-editor.png`);
  await s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b=>b.textContent.startsWith('Tunnels')).click()`);
  await s.shot(`${out}/08-editor-tunnels.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent==='Cancel').click()`);
  step("connection editor opens");

  // Create a vault and a password credential.
  await s.exec(`[...document.querySelectorAll('.sidebar-footer button')].find(b=>b.textContent.includes('Credentials')).click()`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Create vault')`, "credentials dialog");
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes('Create vault')).click()`);
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent.includes('Create your credential vault')`, "vault dialog");
  const inputs = await s.exec(`return document.querySelectorAll('.modal input[type=password]').length`);
  if (inputs !== 2) throw new Error("expected 2 password fields");
  const p1 = await s.find(".modal input[type=password]:nth-of-type(1)");
  await s.type(p1, "master-pw");
  await s.exec(`const i=document.querySelectorAll('.modal input[type=password]'); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(i[1],'master-pw'); i[1].dispatchEvent(new Event('input',{bubbles:true}));`);
  await s.shot(`${out}/09-vault-create.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent==='Create vault').click()`);
  await s.waitFor(`return document.querySelector('.sidebar-footer')?.textContent.includes('🔓')`, "vault unlocked");
  step("vault created");
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent.includes('Credentials')`, "back in credentials dialog");
  await s.shot(`${out}/10-credentials.png`);
  step("credentials dialog after vault creation");
} catch (e) {
  await s.shot(`${out}/zz-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
