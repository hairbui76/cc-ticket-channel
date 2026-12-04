// Renders the dashboard's PNG icons from favicon.svg with a headless Chromium (no dependencies:
// it drives the DevTools protocol over a WebSocket). Run it after changing favicon.svg and commit
// the PNGs:
//
//   bun dashboard/dev/build-icons.mjs          # or: node dashboard/dev/build-icons.mjs
//
// The browser is $CHROME, else the first of chromium, chromium-browser, google-chrome or a
// Playwright headless shell under ~/.cache/ms-playwright. favicon.svg must keep its two parts:
// <rect id="tile" .../> (the background) and <g id="mark">...</g> (the ticket and arrow).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dashboard = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(dashboard, "favicon.svg"), "utf8");
const tile = source.match(/<rect id="tile"[^>]*\/>/)?.[0];
const mark = source.match(/<g id="mark">[\s\S]*?<\/g>/)?.[0];
const fill = tile?.match(/fill="([^"]+)"/)?.[1];
if (!tile || !mark || !fill) throw new Error("favicon.svg needs <rect id=\"tile\" fill=...> and <g id=\"mark\">");

/** The mark scaled about the centre, on the rounded tile or a full-bleed square. */
function variant(background, scale) {
  const back = background === "tile" ? tile : `<rect width="32" height="32" fill="${fill}"/>`;
  const art = scale === 1 ? mark : `<g transform="translate(16 16) scale(${scale}) translate(-16 -16)">${mark}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${back}${art}</svg>`;
}

// The ticket's farthest corner is 45% of the size from the centre at scale 1. Maskable icons keep
// it inside the 40% safe circle with room to spare (34%); the "any" icons keep it inside too (38%).
export const ICONS = [
  { file: "favicon-32.png", size: 32, svg: variant("tile", 1) },
  { file: "icon-192.png", size: 192, svg: variant("tile", 0.85) },
  { file: "icon-512.png", size: 512, svg: variant("tile", 0.85) },
  { file: "icon-maskable-192.png", size: 192, svg: variant("square", 0.75) },
  { file: "icon-maskable-512.png", size: 512, svg: variant("square", 0.75) },
  // iOS rounds the corners itself and shows transparency as black: a full square.
  { file: "apple-touch-icon.png", size: 180, svg: variant("square", 0.85) },
];

function browserPath() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
    if (found) return found;
  }
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter(d => d.startsWith("chromium")).sort().reverse()) {
      for (const sub of ["chrome-linux/headless_shell", "chrome-linux/chrome"]) {
        if (existsSync(join(cache, dir, sub))) return join(cache, dir, sub);
      }
    }
  }
  throw new Error("No Chromium found: set CHROME to a Chromium or Chrome binary");
}

async function render() {
  const profile = mkdtempSync(join(tmpdir(), "build-icons-"));
  const browser = spawn(browserPath(), ["--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let text = "";
      browser.stderr.on("data", chunk => {
        text += chunk;
        const match = text.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) resolve(match[1]);
      });
      browser.on("exit", code => reject(new Error(`Chromium exited (${code}): ${text.slice(-400)}`)));
    });
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let next = 0;
    const pending = new Map();
    const waiters = [];
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
      } else if (message.method) {
        for (const waiter of waiters.splice(0)) waiter(message);
      }
    };
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const event = (method, sessionId) => new Promise(resolve => {
      const wait = message => message.method === method && message.sessionId === sessionId ? resolve(message) : waiters.push(wait);
      waiters.push(wait);
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId);
    for (const icon of ICONS) {
      await send("Emulation.setDeviceMetricsOverride", { width: icon.size, height: icon.size, deviceScaleFactor: 1, mobile: false }, sessionId);
      const html = `<!DOCTYPE html><html><body style="margin:0;background:transparent">`
        + icon.svg.replace("<svg ", `<svg width="${icon.size}" height="${icon.size}" style="display:block" `) + "</body></html>";
      const loaded = event("Page.loadEventFired", sessionId);
      await send("Page.navigate", { url: "data:text/html;base64," + Buffer.from(html).toString("base64") }, sessionId);
      await loaded;
      const { data } = await send("Page.captureScreenshot",
        { format: "png", clip: { x: 0, y: 0, width: icon.size, height: icon.size, scale: 1 } }, sessionId);
      writeFileSync(join(dashboard, icon.file), Buffer.from(data, "base64"));
      console.log(`${icon.file} ${icon.size}x${icon.size}`);
    }
    socket.close();
  } finally {
    browser.kill();
    await new Promise(resolve => browser.exitCode !== null ? resolve() : browser.on("exit", resolve));
    rmSync(profile, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await render();
