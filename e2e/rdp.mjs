import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const s = await session(app);
const step = (m) => console.log("✓", m);
const clickModal = (text) => s.exec(`[...document.querySelectorAll('.modal button')].find(b=>b.textContent.includes(${JSON.stringify(text)})).click()`);
const canvasStats = `const c=document.querySelector('.tab-pane:not(.hidden) canvas.rdp-canvas'); if(!c||!c.width) return null;
  const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data; const set=new Set();
  for(let i=0;i<d.length;i+=4*97) set.add(d[i]<<16|d[i+1]<<8|d[i+2]); return {w:c.width,h:c.height,colors:set.size};`;
try {
  await s.waitFor(`return document.querySelectorAll('.tree-row').length > 0`, "tree");
  await s.exec(`if(!document.body.textContent.includes('xrdp desktop')) [...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('Lab')).click();`);
  await s.waitFor(`return document.body.textContent.includes('xrdp desktop')`, "rdp row");
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('xrdp desktop')).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);

  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Log in to xrdp desktop')`, "password prompt");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickModal("Continue");
  step("password prompt");
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Unverified server certificate')`, "certificate prompt");
  await s.shot(`${out}/r1-cert.png`);
  await clickModal("Trust and connect");
  step("certificate prompt shown and accepted");

  await s.waitFor(`return document.querySelector('.tab .status-dot.connected')`, "connected", 30000);
  const st = await s.waitFor(`const r=(()=>{${canvasStats}})(); return r && r.colors > 3 ? r : null`, "desktop drawn", 20000);
  step(`remote desktop drawn (${st.w}x${st.h}, ${st.colors} colours)`);
  await s.shot(`${out}/r2-desktop.png`);

  // Click into the xterm and type.
  const canvas = await s.find(".tab-pane:not(.hidden) canvas.rdp-canvas");
  await s.exec(`const c=document.querySelector('.tab-pane:not(.hidden) canvas.rdp-canvas'); const r=c.getBoundingClientRect();
    for (const t of ['mousemove','mousedown','mouseup']) c.dispatchEvent(new MouseEvent(t,{bubbles:true,clientX:r.left+150,clientY:r.top+60,button:0}));`);
  const before = await s.exec(`return document.querySelector('.tab-pane:not(.hidden) canvas.rdp-canvas').toDataURL().length`);
  await s.type(canvas, "echo typed-in-rdp");
  await new Promise((r) => setTimeout(r, 1500));
  const after = await s.exec(`return document.querySelector('.tab-pane:not(.hidden) canvas.rdp-canvas').toDataURL().length`);
  if (before === after) throw new Error("typing did not change the remote screen");
  await s.shot(`${out}/r3-typed.png`);
  step("keyboard input reaches the remote desktop");

  const viaConnected = `return [...document.querySelectorAll('.tab')].some(t => t.textContent.includes('xrdp via ssh') && t.querySelector('.status-dot.connected'))`;
  // Clipboard sharing. Keys are sent as synthetic events with explicit codes
  // (US layout) so shifted characters are deterministic.
  const typeCodes = (text) => s.exec(`
    const c = document.querySelector('.tab-pane:not(.hidden) canvas.rdp-canvas');
    const map = {'|':['Backslash',1],'>':['Period',1],'_':['Minus',1],'-':['Minus',0],'.':['Period',0],'/':['Slash',0],' ':['Space',0],'\\n':['Enter',0]};
    const send = (type, code, shift) => c.dispatchEvent(new KeyboardEvent(type, {code, key: '', shiftKey: shift, bubbles: true, cancelable: true}));
    for (const ch of arguments[0]) {
      let [code, shift] = map[ch] ?? (/[a-z]/.test(ch) ? ['Key' + ch.toUpperCase(), 0] : /[0-9]/.test(ch) ? ['Digit' + ch, 0] : [null, 0]);
      if (!code) throw new Error('no code for ' + ch);
      if (shift) send('keydown', 'ShiftLeft', true);
      send('keydown', code, !!shift); send('keyup', code, !!shift);
      if (shift) send('keyup', 'ShiftLeft', false);
    }`, [text]);
  const readLocal = () => s.exec(`return window.__TAURI_INTERNALS__.invoke('plugin:clipboard-manager|read_text').catch(() => null)`);
  await typeCodes("echo -n from-remote-9 | xclip -selection clipboard\n");
  await s.waitFor(`return window.__TAURI_INTERNALS__.invoke('plugin:clipboard-manager|read_text').then(t => t === 'from-remote-9', () => false)`, "remote copy on the local clipboard", 15000);
  step("text copied on the server lands on the local clipboard");

  const clipFile = `/tmp/ca-e2e-clip-${process.pid}.txt`;
  await s.exec(`return window.__TAURI_INTERNALS__.invoke('plugin:clipboard-manager|write_text', { text: 'from-local-5' })`);
  if ((await readLocal()) !== "from-local-5") throw new Error("could not set the local clipboard");
  // Refocusing the session is what offers the local clipboard to the server.
  await s.exec(`const c=document.querySelector('.tab-pane:not(.hidden) canvas.rdp-canvas'); c.blur(); c.focus();`);
  await new Promise((r) => setTimeout(r, 800));
  await typeCodes(`xclip -o -selection clipboard > ${clipFile}\n`);
  const fs = await import("node:fs");
  let pasted = "";
  for (let i = 0; i < 50 && !pasted; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { pasted = fs.readFileSync(clipFile, "utf8"); } catch {}
  }
  try { fs.unlinkSync(clipFile); } catch {}
  if (pasted !== "from-local-5") throw new Error(`server pasted ${JSON.stringify(pasted)}`);
  step("text on the local clipboard pastes on the server");

  // RDP through an SSH jump host chain (gateway 'via jump', which itself goes through 'local sshd').
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('xrdp via ssh')).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await s.waitFor(`return document.querySelector('.modal')?.textContent.includes('Log in to xrdp via ssh')`, "rdp password prompt (gateway)");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickModal("Continue");
  // Fresh data folder: the SSH host keys are new, so trust them as they come up.
  const answer = async (needle, label) => {
    for (;;) {
      const t = await s.waitFor(`return document.querySelector('.modal')?.textContent`, label);
      if (t.includes('Unknown host')) { await clickModal('Trust and connect'); await new Promise(r => setTimeout(r, 300)); continue; }
      if (t.includes(needle)) return;
      await new Promise(r => setTimeout(r, 200));
    }
  };
  await answer('Log in to local sshd', "jump password prompt");
  await s.type(await s.find(".modal input[type=password]"), "testpass123");
  await clickModal("Continue");
  for (let i = 0; i < 50; i++) {
    const t = await s.exec(`return document.querySelector('.modal')?.textContent ?? ''`);
    if (t.includes('Unknown host') || t.includes('Unverified server certificate')) await clickModal('Trust');
    if (await s.exec(viaConnected)) break;
    await new Promise(r => setTimeout(r, 300));
  }
  // (xrdp gives the user's one session to the newest connection, so the first tab may drop.)
  await s.waitFor(viaConnected, "gateway rdp connected", 30000);
  await s.waitFor(`const r=(()=>{${canvasStats}})(); return r && r.colors > 3 ? r : null`, "desktop via ssh drawn", 20000);
  await s.shot(`${out}/r4-via-ssh.png`);
  step("RDP through a two-hop SSH gateway works");
} catch (e) {
  await s.shot(`${out}/zz-rdp-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
