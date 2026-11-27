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

  // ---------------------------------------------------------------- terminal appearance
  const termBg = () => s.exec(`return getComputedStyle(document.querySelector('.xterm-scrollable-element')).backgroundColor`);
  const termFont = () => s.exec(`const r = getComputedStyle(document.querySelector('.xterm-rows')); return { family: r.fontFamily, size: r.fontSize }`);
  /** Sets a <select> / <input> the way a user would, so React sees the change. */
  const setField = (selector, value, event = "change") =>
    s.exec(`
      const el = document.querySelector(arguments[0]);
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, arguments[1]);
      el.dispatchEvent(new Event(arguments[2], { bubbles: true }));`, [selector, value, event]);
  const section = (name) => s.exec(`[...document.querySelectorAll('.modal .subtabs button')].find(b => b.textContent === arguments[0]).click()`, [name]);

  // The reload above closed the terminal tab: open one again behind the dialog.
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Done').click()`);
  await s.exec(`if(!document.body.textContent.includes('local sshd')) [...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('Lab')).click()`);
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('local sshd')).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await s.waitFor(`return document.querySelector('.xterm-rows')`, "terminal");
  await openSettings();
  await section("Terminal");
  const fonts = await s.waitFor(`const o = [...document.querySelectorAll('select[aria-label="Font"] option')].map(o => o.value).filter(v => v && !v.startsWith('Looking')); return o.length ? o : null`, "installed fonts");
  const font = fonts.includes("DejaVu Sans Mono") ? "DejaVu Sans Mono" : fonts[0];
  await setField('select[aria-label="Font"]', font);
  await setField('input[aria-label="Font size"]', "18", "input");
  await sleep(400);
  let f = await termFont();
  if (!f.family.includes(font) || f.size !== "18px") throw new Error(`font not applied: ${JSON.stringify(f)} (wanted ${font} 18px)`);
  step(`installed fonts are listed (${fonts.length}); font and size apply to open terminals`);

  // Different schemes for light and dark mode, switched with the app theme.
  await setField('select[aria-label="dark mode scheme"]', "dracula");
  await setField('select[aria-label="light mode scheme"]', "solarized-light");
  await section("Appearance");
  await pick("Dark");
  await sleep(300);
  if ((await termBg()) !== "rgb(40, 42, 54)") throw new Error("dark scheme not used: " + (await termBg()));
  await pick("Light");
  await sleep(300);
  if ((await termBg()) !== "rgb(253, 246, 227)") throw new Error("light scheme not used: " + (await termBg()));
  step("the terminal uses the light-mode scheme in light mode and the dark-mode one in dark mode");

  // A custom scheme based on Dracula.
  await pick("Dark");
  await section("Terminal");
  await s.shot(`${out}/t4-terminal-settings.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].filter(b => b.textContent === 'Customize…')[1].click()`);
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent === 'New colour scheme'`, "scheme editor");
  await setField('input[data-color="background"]', "#112233", "input");
  await setField('.scheme-editor .form input[type=text]', "Midnight", "input");
  await s.shot(`${out}/t5-scheme-editor.png`);
  await s.exec(`[...document.querySelectorAll('.modal button')].find(b => b.textContent.startsWith('Save')).click()`);
  await s.waitFor(`return document.querySelector('.modal-header')?.textContent === 'Settings'`, "back to settings");
  const darkSel = await s.exec(`const el = document.querySelector('select[aria-label="dark mode scheme"]'); return el.selectedOptions[0].textContent`);
  if (darkSel !== "Midnight") throw new Error("custom scheme not selected: " + darkSel);
  await sleep(300);
  if ((await termBg()) !== "rgb(17, 34, 51)") throw new Error("custom scheme not applied: " + (await termBg()));
  step("a customised copy of a built-in scheme is saved and used");

  await s.exec("location.reload()");
  await s.waitFor(`return document.querySelector('.sidebar-footer')`, "reload");
  await s.exec(`if(!document.body.textContent.includes('local sshd')) [...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('Lab')).click()`);
  await s.exec(`[...document.querySelectorAll('.tree-row')].find(e=>e.textContent.includes('local sshd')).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await s.waitFor(`return document.querySelector('.xterm-rows')`, "terminal after reload");
  await sleep(500);
  f = await termFont();
  if ((await termBg()) !== "rgb(17, 34, 51)" || !f.family.includes(font) || f.size !== "18px") {
    throw new Error("terminal settings not remembered: " + JSON.stringify({ bg: await termBg(), f }));
  }
  step("terminal settings are remembered");
} catch (e) {
  await s.shot(`${out}/zz-settings-failure.png`).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await s.close().catch(() => {});
}
