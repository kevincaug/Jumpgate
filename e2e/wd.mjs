// Minimal WebDriver client for tauri-driver (W3C protocol over HTTP).
const BASE = "http://127.0.0.1:4444";
export async function wd(method, path, body) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (j.value && j.value.error) throw new Error(`${path}: ${j.value.error}: ${j.value.message}`);
  return j.value;
}
export async function session(app) {
  const v = await wd("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application: app } } } });
  const sid = v.sessionId;
  const s = {
    exec: (script, args = []) => wd("POST", `/session/${sid}/execute/sync`, { script, args }),
    find: async (css) => Object.values(await wd("POST", `/session/${sid}/element`, { using: "css selector", value: css }))[0],
    click: (el) => wd("POST", `/session/${sid}/element/${el}/click`, {}),
    type: (el, text) => wd("POST", `/session/${sid}/element/${el}/value`, { text }),
    shot: async (file) => {
      const b64 = await wd("GET", `/session/${sid}/screenshot`);
      (await import("node:fs")).writeFileSync(file, Buffer.from(b64, "base64"));
    },
    async waitFor(script, label, timeout = 20000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const v = await s.exec(script).catch(() => null);
        if (v) return v;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error("timed out waiting for " + label);
    },
    /** Real mouse drag from (x1, y1) to (x2, y2), in viewport pixels. */
    drag: async (x1, y1, x2, y2) => {
      const moves = Array.from({ length: 8 }, (_, i) => ({
        type: "pointerMove",
        duration: 30,
        origin: "viewport",
        x: Math.round(x1 + ((x2 - x1) * (i + 1)) / 8),
        y: Math.round(y1 + ((y2 - y1) * (i + 1)) / 8),
      }));
      await wd("POST", `/session/${sid}/actions`, {
        actions: [
          {
            type: "pointer",
            id: "mouse",
            parameters: { pointerType: "mouse" },
            actions: [
              { type: "pointerMove", duration: 0, origin: "viewport", x: Math.round(x1), y: Math.round(y1) },
              { type: "pointerDown", button: 0 },
              ...moves,
              { type: "pointerUp", button: 0 },
            ],
          },
        ],
      });
      await wd("DELETE", `/session/${sid}/actions`);
    },
    close: () => wd("DELETE", `/session/${sid}`),
  };
  return s;
}
