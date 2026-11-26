// Theme switch: System / Light / Dark.
import { session } from "./wd.mjs";
const [app, out] = process.argv.slice(2);
const s = await session(app);
const step = (m) => console.log("✓", m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LIGHT_BG = "rgb(246, 247, 249)";
const DARK_BG = "rgb(15, 20, 25)";
const state = () =>
  s.exec(`return {
    attr: document.documentElement.dataset.theme ?? null,
    bg: getComputedStyle(document.body).backgroundColor,
    // The terminal's drawing surface carries the palette's background colour.
    term: (() => { const v = document.querySelector('.xterm-scrollable-element'); return v ? getComputedStyle(v).backgroundColor : null; })(),
    systemDark: matchMedia('(prefers-color-scheme: dark)').matches,
  }`);
const pick = (label) => s.exec(`[...document.querySelectorAll('.segmented button')].find(b => b.textContent.trim() === arguments[0]).click()`, [label]);
const openSettings = async () => {
  await s.exec(`document.querySelector('button[aria-label="Settings"]').click()`);
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent === 'Settings'`, "settings dialog");
};

try {
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "app");
  // A terminal tab, to check that it follows the theme too (it does not need to connect).
  await s.exec(`if(!document.body.textContent.includes('local sshd')) [...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('Lab')).click()`);
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('local sshd')).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await s.waitFor(`return document.querySelector('.xterm')`, "terminal");

  await openSettings();
  let st = await state();
  const active = await s.exec(`return document.querySelector('.segmented button.active')?.textContent.trim()`);
  if (active !== "System" || st.attr !== null) throw new Error(`default should be System, got ${active} / ${st.attr}`);
  if (st.bg !== (st.systemDark ? DARK_BG : LIGHT_BG)) throw new Error(`System mode does not follow the system: ${JSON.stringify(st)}`);
  step(`defaults to System (system is ${st.systemDark ? "dark" : "light"})`);

  await pick("Light");
  await sleep(300);
  st = await state();
  if (st.attr !== "light" || st.bg !== LIGHT_BG || st.term !== "rgb(250, 250, 250)") throw new Error("Light: " + JSON.stringify(st));
  await s.shot(`${out}/t1-light.png`);
  step("Light applies to the app and the terminal at once");

  await pick("Dark");
  await sleep(300);
  st = await state();
  if (st.attr !== "dark" || st.bg !== DARK_BG || st.term !== "rgb(11, 14, 18)") throw new Error("Dark: " + JSON.stringify(st));
  await s.shot(`${out}/t2-dark.png`);
  step("Dark applies to the app and the terminal at once");

  // Survives a restart of the UI.
  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await sleep(500);
  st = await state();
  const saved = await s.exec(`return window.__TAURI_INTERNALS__.invoke('settings_get').then(r => r.theme)`);
  if (st.attr !== "dark" || st.bg !== DARK_BG || saved !== "dark") throw new Error("not remembered: " + JSON.stringify({ st, saved }));
  step("the choice is remembered");

  await openSettings();
  await pick("System");
  await sleep(300);
  st = await state();
  if (st.attr !== null || st.bg !== (st.systemDark ? DARK_BG : LIGHT_BG)) throw new Error("System: " + JSON.stringify(st));
  await s.shot(`${out}/t3-settings.png`);
  step("System follows the computer again");
} catch (e) {
  await s.shot(`${out}/zz-settings-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
