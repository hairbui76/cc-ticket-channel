// Goal 9 home: the header home links, the app icon files and manifest, the Overview token usage
// card's helpers (dashboard/home.js), and the broker serving the new files under its CSP. No
// browser and no database: the static handler is the real Dashboard class with a stub broker.
import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import type { PasswordLimiter } from "./password-limiter";
import type { Broker } from "./core";
import { Dashboard } from "./dashboard";

const dashboard = join(import.meta.dir, "..", "dashboard");
const read = (file: string) => readFileSync(join(dashboard, file), "utf8");
const index = read("index.html");
const app = read("app.js");
const homeSource = read("home.js");
const homeCss = read("home.css");
const appCss = read("app.css");
const home = await import(join(dashboard, "home.js"));
const { TOKEN_PALETTE } = await import(join(dashboard, "logic.js"));

/** Width, height and colour type from a PNG's signature and IHDR chunk. */
function png(file: string) {
  const bytes = readFileSync(join(dashboard, file));
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(bytes.subarray(12, 16).toString("latin1")).toBe("IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes[25] };
}
/** The value of a custom property in app.css's light (:root) or dark block. */
function token(name: string, theme: "light" | "dark") {
  const block = theme === "light" ? appCss.match(/:root \{([\s\S]*?)\n\}/)![1] : appCss.match(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/)![1];
  return block.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`))![1];
}

describe("home links", () => {
  test("the header title is a keyboard-focusable link to Overview with a fixed-size icon", () => {
    const link = index.match(/<a class="brand-link"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(link).toContain('href="#overview"');
    expect(link).toContain('aria-label="Ticket broker, go to Overview"');
    expect(link).not.toMatch(/tabindex="-1"/);
    // The icon is decorative (the link has its name) and has its size before it loads: no shift.
    expect(link).toMatch(/<img class="app-icon" src="favicon\.svg" width="24" height="24" alt="">/);
    expect(link).toContain('<span class="brand-name">Ticket broker</span>');
    expect(index.indexOf(link)).toBeGreaterThan(index.indexOf('<header class="topbar">'));
    expect(index.indexOf(link)).toBeLessThan(index.indexOf('<div class="topbar-actions">'));
  });

  test("the phone app bar shows the icon as a link to Overview and the section name beside it", () => {
    const bar = index.match(/<header id="mobile-bar"[\s\S]*?<\/header>/)![0];
    const link = bar.match(/<a id="mobile-home"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(link).toContain('href="#overview"');
    expect(link).toContain('aria-label="Ticket broker, Overview"');
    expect(link).toMatch(/<img class="app-icon" src="favicon\.svg" width="28" height="28" alt="">/);
    expect(bar).toContain('<span id="mobile-title" class="mobile-title">Overview</span>');
    expect(bar).not.toContain("Ticket broker ·");
    expect(app).toContain('$("mobile-title").textContent = label;');
    expect(app).not.toContain("Ticket broker · ${label}");
    // A 44 px target on phones; the icon itself is 28 px.
    expect(homeCss).toMatch(/\.mobile-home \{[^}]*inline-size: 44px; block-size: 44px/);
    expect(homeCss).toMatch(/\.mobile-home \.app-icon \{ inline-size: 28px; block-size: 28px; \}/);
    expect(homeCss).toMatch(/^\.mobile-home \{ display: none; \}/m);
  });

  test("the drawer header shows the icon and the full name", () => {
    const head = index.match(/<div class="drawer-head">[\s\S]*?<button/)![0];
    expect(head).toMatch(/<img class="app-icon" src="favicon\.svg" width="24" height="24" alt=""><strong>Ticket broker<\/strong>/);
  });
});

describe("app icon and manifest", () => {
  const manifest = JSON.parse(read("manifest.webmanifest"));

  test("favicon.svg is the original ticket mark: a tile and a mark, nothing the CSP or an image context would drop", () => {
    const svg = read("favicon.svg");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32">/);
    expect(svg).toMatch(/<rect id="tile" width="32" height="32" rx="7" fill="#1d5fc2"\/>/);
    expect(svg).toMatch(/<g id="mark">[\s\S]*<\/g>/);
    expect(svg).not.toMatch(/<style|<script|href=|url\(|<text|stroke-dasharray/);
    expect(svg).not.toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1d5fc2"/><path d="M9 11h14M9 16h14M9 21h9" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/></svg>\n');
    // The tile is the accent token, so the icon matches the header's links and buttons.
    expect(token("accent", "light")).toBe("#1d5fc2");
    // Every coordinate is an integer and every outer edge sits on an even unit, so at 16 px the
    // ticket's edges and the arrow's 2 px shaft land on whole pixels.
    const paths = [...svg.matchAll(/ d="([^"]+)"/g)].map(m => m[1]);
    expect(paths).toHaveLength(2);
    for (const d of paths) for (const n of d.match(/-?\d+(\.\d+)?/g)!) expect(Number.isInteger(Number(n))).toBe(true);
    expect(paths[0]).toMatch(/^M6 8H26.*H6.*Z$/);
    expect(paths[1]).toBe("M10 14H16V10L22 16L16 22V18H10Z");
  });

  test("the PNGs exist at their sizes; the apple and maskable icons are opaque", async () => {
    const sizes: Record<string, number> = { "favicon-32.png": 32, "apple-touch-icon.png": 180, "icon-192.png": 192,
      "icon-512.png": 512, "icon-maskable-192.png": 192, "icon-maskable-512.png": 512 };
    for (const [file, size] of Object.entries(sizes)) {
      const info = png(file);
      expect([file, info.width, info.height]).toEqual([file, size, size]);
      // 2: RGB without alpha (iOS shows transparency as black; maskable icons must fill the mask).
      if (file.startsWith("apple") || file.includes("maskable")) expect([file, info.colorType]).toEqual([file, 2]);
      else expect([file, info.colorType]).toEqual([file, 6]);
    }
    // The committed build script renders exactly these files.
    const { ICONS } = await import(join(dashboard, "dev", "build-icons.mjs"));
    expect(Object.fromEntries(ICONS.map((icon: { file: string; size: number }) => [icon.file, icon.size]))).toEqual(sizes);
    // Maskable art stays inside the 40% safe circle: the ticket's corner is 45% out at scale 1.
    for (const icon of ICONS.filter((i: { file: string }) => i.file !== "favicon-32.png")) {
      const scale = Number(icon.svg.match(/scale\(([\d.]+)\)/)?.[1] ?? 1);
      expect(Math.hypot(12, 8) / 32 * scale).toBeLessThan(0.4);
    }
  });

  test("the manifest is valid and complete", () => {
    expect(manifest).toMatchObject({ name: "Ticket broker", short_name: "Tickets", start_url: "/dashboard/#overview",
      scope: "/dashboard/", display: "standalone" });
    // Theme and background colours are the design tokens (the app bar surface and the page).
    expect(manifest.theme_color).toBe(token("surface", "light"));
    expect(manifest.background_color).toBe(token("page", "light"));
    expect(new URL(manifest.start_url, "https://broker.example/dashboard/manifest.webmanifest").pathname)
      .toStartWith(new URL(manifest.scope, "https://broker.example/dashboard/").pathname);
    for (const icon of manifest.icons) {
      expect(Object.keys(icon).sort()).toEqual(["purpose", "sizes", "src", "type"]);
      expect(["any", "maskable"]).toContain(icon.purpose);
      if (icon.type === "image/svg+xml") { expect(icon.sizes).toBe("any"); continue; }
      expect(icon.type).toBe("image/png");
      const { width, height } = png(icon.src);
      expect(icon.sizes).toBe(`${width}x${height}`);
    }
    const sizes = (purpose: string) => manifest.icons.filter((i: { purpose: string }) => i.purpose === purpose).map((i: { sizes: string }) => i.sizes);
    expect(sizes("any")).toEqual(["any", "192x192", "512x512"]);
    expect(sizes("maskable")).toEqual(["192x192", "512x512"]);
  });

  test("index.html links the icons, the manifest and a theme-color per scheme", () => {
    expect(index).toContain('<link rel="icon" href="favicon-32.png" sizes="32x32" type="image/png">');
    expect(index).toContain('<link rel="icon" href="favicon.svg" type="image/svg+xml">');
    expect(index.indexOf('href="favicon-32.png"')).toBeLessThan(index.indexOf('<link rel="icon" href="favicon.svg"'));
    expect(index).toContain('<link rel="apple-touch-icon" href="apple-touch-icon.png">');
    expect(index).toContain('<link rel="manifest" href="manifest.webmanifest">');
    expect(index).toContain('<link rel="stylesheet" href="home.css">');
    expect(index).toContain(`<meta name="theme-color" content="${token("surface", "light")}" media="(prefers-color-scheme: light)">`);
    expect(index).toContain(`<meta name="theme-color" content="${token("surface", "dark")}" media="(prefers-color-scheme: dark)">`);
    expect(home.THEME_COLORS).toEqual({ light: token("surface", "light"), dark: token("surface", "dark") });
    // Nothing the CSP blocks: no inline style or script, no remote URLs, no HTML parsing.
    expect(homeSource).not.toMatch(/https?:\/\/|innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function|setAttribute\("style"/);
    expect(homeCss).not.toMatch(/@import|url\(|https?:/);
  });
});

describe("Overview token usage card", () => {
  const stats = {
    range: "7d", group: "day", by: "actor", tz: "Europe/Berlin",
    kpi: { today: 1_240_000, d7: 9_870_000, d30: 30_000_000, spent_today: 0.4, spent_d7: 1.25, spent_d30: 4,
      api_equivalent_today: 3, api_equivalent_d7: 2.5, api_equivalent_d30: 40 },
    rows: [
      { day: "2026-11-27", key: "worker1", total: 999, spent_usd: null, api_equivalent_usd: null },
      { day: "2026-11-28", key: "worker1", total: 100, spent_usd: null, api_equivalent_usd: 1 },
      { day: "2026-12-01", key: "worker1", total: 400_000, spent_usd: null, api_equivalent_usd: 1 },
      { day: "2026-12-01", key: "worker2", total: 600_000, spent_usd: 1, api_equivalent_usd: null },
      { day: "2026-12-04", key: "master", total: 1_240_000, spent_usd: null, api_equivalent_usd: null },
    ],
  };

  test("it reads GET /api/tokens (7d by day in the browser's zone) and nothing else", () => {
    const url = new URL(home.usagePath("Europe/Berlin"), "http://x");
    expect(url.pathname).toBe("/api/tokens");
    expect(Object.fromEntries(url.searchParams)).toEqual({ range: "7d", group: "day", by: "actor", tz: "Europe/Berlin" });
    const paths = new Set([...homeSource.matchAll(/[`"](\/api\/[a-z/-]*)/g)].map(m => m[1]));
    expect([...paths]).toEqual(["/api/tokens"]);
    expect(homeSource).toContain("await api(usagePath(zone))");
  });

  test("days are the last seven calendar days in the zone, missing days are zero", () => {
    expect(home.dayKey(new Date("2026-12-03T23:30:00Z"), "Europe/Berlin")).toBe("2026-12-04");
    expect(home.dayKey(new Date("2026-12-03T23:30:00Z"), "UTC")).toBe("2026-12-03");
    expect(home.lastDays("2026-03-02")).toEqual(["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    const summary = home.usageSummary(stats, "2026-12-04");
    expect(summary.days.map((d: { day: string; total: number }) => [d.day, d.total])).toEqual([
      ["2026-11-28", 100], ["2026-11-29", 0], ["2026-11-30", 0], ["2026-12-01", 1_000_000], ["2026-12-02", 0], ["2026-12-03", 0], ["2026-12-04", 1_240_000]]);
    expect(summary).toMatchObject({ today: 1_240_000, week: 9_870_000, spent: 1.25, apiEquivalent: 2.5 });
  });

  test("Spent (API key) and API-equivalent (estimate) are separate figures, never added", () => {
    const figures = home.usageFigures(home.usageSummary(stats, "2026-12-04"));
    expect(figures.map((f: { label: string; text: string; note: string | null }) => [f.label, f.text, f.note])).toEqual([
      ["Tokens today", "1.2M", null], ["Tokens · 7 days", "9.9M", null],
      ["Spent (API key)", "$1.25", "7 days"], ["API-equivalent (estimate)", "$2.50", "7 days"]]);
    expect(figures.map((f: { text: string }) => f.text)).not.toContain("$3.75");
    const missing = home.usageFigures(home.usageSummary({ ...stats, kpi: { ...stats.kpi, spent_d7: null } }, "2026-12-04"));
    expect(missing[2]).toMatchObject({ text: "—", missing: home.USAGE_NO_PRICE });
    expect(missing[3]).toMatchObject({ text: "$2.50", missing: null });
    // No arithmetic on the money anywhere in the card's code.
    expect(homeSource).not.toMatch(/(spent|apiEquivalent|spent_d7|api_equivalent_d7)\s*[-+*/]|[-+*/]\s*(summary\.)?(spent|apiEquivalent)\b/);
  });

  test("the mini columns: one series, at most 24 px, rounded top and square foot, hit targets larger than the marks", () => {
    expect(home.niceCeiling(0)).toBe(1);
    expect(home.niceCeiling(1_240_000)).toBe(2_000_000);
    expect(home.niceCeiling(2_100)).toBe(2_500);
    expect(home.niceCeiling(50)).toBe(50);
    expect([0, 950, 2_500, 2_000_000, 1_500_000_000].map(home.axisLabel)).toEqual(["0", "950", "2.5K", "2M", "1.5B"]);
    const summary = home.usageSummary(stats, "2026-12-04");
    for (const width of [160, 300, 360, 1000]) {
      const { bars, plot, ceiling } = home.usageBars(summary.days, width);
      expect(ceiling).toBe(2_000_000);
      expect(bars).toHaveLength(7);
      for (const bar of bars) {
        expect(bar.width).toBeLessThanOrEqual(24);
        expect(bar.hit.width).toBeGreaterThan(bar.width);
        expect(bar.hit.height).toBeGreaterThan(bar.height);
        expect(bar.hit.x).toBeLessThanOrEqual(bar.x);
        expect(bar.hit.x + bar.hit.width).toBeGreaterThanOrEqual(bar.x + bar.width);
        if (!bar.total) { expect(bar.path).toBeNull(); continue; }
        // Starts and ends on the baseline (a square foot); the corners are 4 px quadratic curves at the top.
        expect(bar.path).toStartWith(`M${bar.x},${plot.bottom}V`);
        expect(bar.path).toEndWith(`V${plot.bottom}Z`);
        expect(bar.path.match(/Q/g)).toHaveLength(2);
        expect(bar.height).toBeGreaterThanOrEqual(2);
      }
      expect(bars[6].height).toBeCloseTo((plot.bottom - plot.top) * 0.62, 5);
    }
    // One series colour: the validated palette's first slot, its own step in each theme; text never wears it.
    expect(homeCss).toContain(`--home-usage-series: ${TOKEN_PALETTE.light[0]};`);
    expect(homeCss).toContain(`:root[data-theme="dark"] { --home-usage-series: ${TOKEN_PALETTE.dark[0]}; }`);
    expect(homeCss).toMatch(/\.home-usage-bar \{ fill: var\(--home-usage-series\)/);
    expect(homeCss).toMatch(/\.home-usage-tick \{ fill: var\(--ink-2\)/);
    expect(homeCss).toMatch(/\.home-usage-grid \{ stroke: var\(--grid\); stroke-width: 1;/);
    expect(homeCss).toMatch(/\.home-usage-baseline \{ stroke: var\(--axis\); stroke-width: 1;/);
    const series = [...homeCss.matchAll(/([^{}]+)\{[^{}]*var\(--home-usage-series\)[^{}]*\}/g)].map(m => m[1].trim());
    expect(series).toEqual([".home-usage-bar", ".tooltip .key.home-usage-key"]);
    expect(homeCss).not.toMatch(/color:\s*var\(--home-usage-series\)/);
  });

  test("the card is wired: a View usage link, accessible chart and table, live and Accounts refresh hooks", () => {
    const card = index.match(/<section id="overview-usage"[\s\S]*?<\/section>/)![0];
    expect(card).toContain('<a class="home-usage-link" href="#usage">View usage <span aria-hidden="true">→</span></a>');
    expect(card).toContain('aria-labelledby="h-overview-usage"');
    for (const id of ["overview-usage-body", "overview-usage-error", "tooltip"]) expect(index).toContain(`id="${id}"`);
    expect(index.indexOf('id="overview-usage"')).toBeLessThan(index.indexOf('id="h-accounts"'));
    expect(index.indexOf('id="overview-usage"')).toBeGreaterThan(index.indexOf('id="view-overview"'));
    expect(homeSource).toContain('"aria-label": "Tokens per day, last 7 days.');
    expect(homeSource).toContain('role: "img", "aria-label": label');
    expect(homeSource).toContain('h("summary", { text: "Show as table" })');
    for (const event of ["pointerenter", "pointerleave", "focus", "blur", "keydown"]) expect(homeSource).toContain(`hit.addEventListener("${event}"`);
    // Hooks in app.js (all marked g9 home).
    expect(app).toContain('import { createHomeUI } from "./home.js"; // g9 home');
    expect(app).toContain('stream.addEventListener("tokens", homeUI.refreshSoon); // g9 home');
    expect(app).toMatch(/async function refreshAll\(\) \{\n  homeUI\.invalidate\(\); \/\/ g9 home/);
    expect(app).toMatch(/renderAccounts\(\);\n  homeUI\.show\(\); \/\/ g9 home/);
    expect(app).toContain("Promise.allSettled([loadAccounts(), loadOverview(), homeUI.invalidate()]); // g9 home");
  });
});

// ------------------------------------------------------------------ the card in a fake DOM
// Just enough DOM for createHomeUI: elements with attributes, children, events, focus and the three
// selector forms home.js uses (.class, tag, [data-day="…"]). Counters show what a render touched.

type Listener = (event: { type: string; key?: string; preventDefault(): void }) => void;
const fakeDocument = { activeElement: null as FakeElement | null, documentElement: { dataset: {} as Record<string, string> },
  querySelectorAll: () => [] as FakeElement[] };
const counts = { created: 0, replaced: 0 };
/** The focused element (a function, so TypeScript does not narrow it after a reset). */
const focusedElement = () => fakeDocument.activeElement;

class FakeElement {
  attributes = new Map<string, string>();
  children: (FakeElement | string)[] = [];
  parent: FakeElement | null = null;
  dataset: Record<string, string> = {};
  listeners = new Map<string, Listener[]>();
  style: Record<string, string> = {};
  className = "";
  hidden = false;
  clientWidth = 0;
  constructor(public tagName: string) { counts.created++; }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
    if (key.startsWith("data-")) this.dataset[key.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
    if (key === "class") this.className = value;
  }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  get textContent(): string { return this.children.map(c => (typeof c === "string" ? c : c.textContent)).join(""); }
  set textContent(value: string) { this.replaceChildren(value); counts.replaced--; }
  get childElementCount() { return this.children.filter(c => typeof c !== "string").length; }
  append(...nodes: (FakeElement | string)[]) {
    for (const node of nodes) {
      if (typeof node !== "string") { node.parent?.children.splice(node.parent.children.indexOf(node), 1); node.parent = this; }
      this.children.push(node);
    }
  }
  replaceChildren(...nodes: (FakeElement | string)[]) {
    counts.replaced++;
    for (const child of this.children) if (typeof child !== "string") child.parent = null;
    if (fakeDocument.activeElement && this.contains(fakeDocument.activeElement) && fakeDocument.activeElement !== this) {
      const lost = fakeDocument.activeElement;
      fakeDocument.activeElement = null;
      lost.dispatch("blur");
    }
    this.children = [];
    this.append(...nodes);
  }
  contains(node: FakeElement | null): boolean {
    for (let at = node; at; at = at.parent) if (at === this) return true;
    return false;
  }
  *descendants(): Generator<FakeElement> {
    for (const child of this.children) if (typeof child !== "string") { yield child; yield* child.descendants(); }
  }
  matches(selector: string) {
    const data = selector.match(/^\[data-(\w+)="([^"]*)"\]$/);
    if (data) return this.dataset[data[1]] === data[2];
    if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
    return this.tagName === selector;
  }
  querySelector(selector: string) {
    for (const node of this.descendants()) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector: string) { return [...this.descendants()].filter(node => node.matches(selector)); }
  addEventListener(type: string, listener: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  dispatch(type: string, key?: string) { for (const listener of this.listeners.get(type) ?? []) listener({ type, key, preventDefault() {} }); }
  focus() { fakeDocument.activeElement = this; this.dispatch("focus"); }
  getBoundingClientRect() { return { left: 0, top: 100, width: 40, height: 20 }; }
  /** Every attribute value and text in the subtree. */
  allText(): string {
    return [...this.attributes.values(), ...this.children.map(c => (typeof c === "string" ? c : c.allText()))].join(" ");
  }
}

function fakeH(tag: string, props: Record<string, unknown> = {}, ...children: unknown[]) {
  const element = new FakeElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") element.className = String(value);
    else if (key === "text") element.textContent = String(value);
    else if (key === "dataset") Object.assign(element.dataset, value);
    else element.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) element.append(child instanceof FakeElement ? child : String(child));
  return element;
}
function fakeSvg(tag: string, attributes: Record<string, unknown> = {}) {
  const element = new FakeElement(tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

/** A card wired to a scripted api: each call takes the next answer (a stats object, an Error, or a promise). */
function mountCard(answers: unknown[]) {
  const ids: Record<string, FakeElement> = { "overview-usage-body": new FakeElement("div"), "overview-usage-error": new FakeElement("p"), tooltip: new FakeElement("div") };
  ids.tooltip.hidden = true;
  const calls: string[] = [];
  const api = (path: string) => {
    calls.push(path);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  const ui = home.createHomeUI({ h: fakeH, svg: fakeSvg, $: (id: string) => ids[id], api,
    hideTooltip: () => { ids.tooltip.hidden = true; }, visible: () => true });
  const body = ids["overview-usage-body"];
  return { ui, calls, body, note: ids["overview-usage-error"], tooltip: ids.tooltip, hit: (day: string) => body.querySelector(`[data-day="${day}"]`)! };
}
/** Let the settled api promise and the card's continuation run. */
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe("the usage card's live behaviour", () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const today = () => home.dayKey(new Date(), zone);
  const saved: Record<string, unknown> = {};
  beforeAll(() => {
    for (const key of ["document", "ResizeObserver", "MutationObserver", "innerWidth", "location"]) saved[key] = (globalThis as Record<string, unknown>)[key];
    Object.assign(globalThis, { document: fakeDocument, innerWidth: 1440, location: { hash: "#overview" },
      ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} } });
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else (globalThis as Record<string, unknown>)[key] = value;
    }
    jest.useRealTimers();
  });

  test("a failed load retries after 5, 15, 30, then every 60 s, one request at a time; renders never add requests; a success resets", async () => {
    expect(home.USAGE_RETRY_DELAYS).toEqual([5_000, 15_000, 30_000, 60_000]);
    expect([1, 2, 3, 4, 5, 9].map(home.usageRetryDelay)).toEqual([5_000, 15_000, 30_000, 60_000, 60_000, 60_000]);
    jest.useFakeTimers();
    try {
      const failure = Object.assign(new Error("Bad gateway"), { status: 502 });
      const stats = { kpi: { today: 5, d7: 5 }, rows: [{ day: today(), key: "worker1", total: 5 }] };
      const answers: unknown[] = [failure];
      const card = mountCard(answers);
      // Overview renders on every SSE and presence event: show() starts the first load only.
      card.ui.show();
      card.ui.show();
      expect(card.calls).toHaveLength(1);
      await settle();
      expect(card.note.hidden).toBe(false);
      expect(card.note.textContent).toBe("Token usage could not be loaded. Bad gateway");
      const step = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
      // Retries at +5 s, +15 s, +30 s, then every 60 s; nothing in between, however often Overview renders.
      for (const delay of [5_000, 15_000, 30_000, 60_000, 60_000, 60_000]) {
        const before = card.calls.length;
        for (let i = 0; i < 5; i++) card.ui.show();
        await step(delay - 1);
        expect(card.calls.length).toBe(before);
        await step(1);
        expect(card.calls.length).toBe(before + 1);
      }
      // A live "tokens" event waits for the pending retry instead of jumping the backoff.
      const before = card.calls.length;
      card.ui.refreshSoon();
      await step(500);
      expect(card.calls.length).toBe(before);
      // The next retry succeeds: the error clears and renders stop loading.
      answers.splice(0, answers.length, stats);
      await step(60_000);
      expect(card.calls.length).toBe(before + 1);
      expect(card.note.hidden).toBe(true);
      for (let i = 0; i < 5; i++) card.ui.show();
      await step(120_000);
      expect(card.calls.length).toBe(before + 1);
      // Fail again: the schedule starts over at 5 s.
      answers.splice(0, answers.length, failure);
      await card.ui.invalidate();
      await settle();
      expect(card.calls.length).toBe(before + 2);
      await step(4_999);
      expect(card.calls.length).toBe(before + 2);
      await step(1);
      expect(card.calls.length).toBe(before + 3);
      // An explicit Refresh ends the wait and loads now.
      card.ui.invalidate();
      expect(card.calls.length).toBe(before + 4);
    } finally {
      jest.useRealTimers();
    }
  });

  test("at most one request is in flight; a load asked for meanwhile follows it once", async () => {
    let release!: (value: unknown) => void;
    const slow = new Promise(resolve => { release = resolve; });
    const stats = { kpi: { today: 1, d7: 1 }, rows: [] };
    const card = mountCard([slow, stats]);
    const first = card.ui.load();
    card.ui.invalidate();
    card.ui.show();
    card.ui.load();
    expect(card.calls).toHaveLength(1);
    release(stats);
    await first;
    await settle();
    expect(card.calls).toHaveLength(2);
    card.ui.show();
    expect(card.calls).toHaveLength(2);
  });

  test("a row without a finite total counts as 0: no NaN in the bars, the tooltip or the table", async () => {
    const days = home.lastDays(today());
    const stats = { kpi: { today: Number.NaN, d7: undefined, spent_d7: Number.NaN, api_equivalent_d7: 2 },
      rows: [
        { day: days[6], key: "a", total: 300 }, { day: days[6], key: "b" }, { day: days[6], key: "c", total: null },
        { day: days[5], key: "a", total: Number.NaN }, { day: days[4], key: "a", total: "x" }, { day: days[3], key: "a", total: Infinity },
        { day: days[2], key: "a", total: 40 },
      ] };
    const summary = home.usageSummary(stats, today());
    expect(summary.days.map((d: { total: number }) => d.total)).toEqual([0, 0, 40, 0, 0, 0, 300]);
    expect(summary).toMatchObject({ today: null, week: null, spent: null, apiEquivalent: 2 });
    for (const bar of home.usageBars(summary.days, 300).bars) {
      for (const value of [bar.x, bar.y, bar.height, bar.center]) expect(Number.isFinite(value)).toBe(true);
      expect(String(bar.path)).not.toContain("NaN");
    }
    // Every figure, bar, label, row and tooltip the card draws.
    const card = mountCard([stats]);
    await card.ui.load();
    expect(card.body.allText()).not.toContain("NaN");
    expect(card.body.querySelector("tbody")!.textContent).not.toContain("NaN");
    for (const day of days) {
      card.hit(day).dispatch("pointerenter");
      expect(card.tooltip.hidden).toBe(false);
      expect(card.tooltip.allText()).not.toContain("NaN");
    }
    expect(card.hit(days[6]).getAttribute("aria-label")).toContain(": 300 tokens");
    expect(card.hit(days[5]).getAttribute("aria-label")).toContain(": 0 tokens");
  });

  test("an unchanged card is not rebuilt: the bars, the open tooltip and the focus stay; new data updates in place", async () => {
    const days = home.lastDays(today());
    const stats = { kpi: { today: 1_000, d7: 5_000, spent_d7: 1, api_equivalent_d7: 2 }, rows: [{ day: days[6], key: "a", total: 1_000 }] };
    const answers: unknown[] = [stats];
    const card = mountCard(answers);
    await card.ui.load();
    const figures = card.body.querySelector(".home-usage-figures")!;
    const svgRoot = card.body.querySelector("svg")!;
    const hit = card.hit(days[6]);
    hit.dispatch("pointerenter");
    expect(card.tooltip.hidden).toBe(false);
    const tip = card.tooltip.children[0];
    // Overview re-renders on every SSE or presence event: nothing in the card is created or replaced.
    counts.created = 0;
    counts.replaced = 0;
    for (let i = 0; i < 20; i++) card.ui.show();
    expect([counts.created, counts.replaced]).toEqual([0, 0]);
    expect(card.body.contains(hit)).toBe(true);
    expect(card.tooltip.hidden).toBe(false);
    expect(card.tooltip.children[0]).toBe(tip);
    // A reload with the same answer changes nothing either.
    await card.ui.invalidate();
    expect([counts.created, counts.replaced]).toEqual([0, 0]);
    expect(card.body.querySelector("svg")).toBe(svgRoot);
    // Keyboard focus survives too.
    hit.focus();
    for (let i = 0; i < 5; i++) card.ui.show();
    expect(focusedElement()).toBe(hit);
    hit.dispatch("blur");
    fakeDocument.activeElement = null;
    // New data: the card's frame stays, the figures and bars change, and the hovered bar's tooltip
    // stays open with the new figure.
    hit.dispatch("pointerenter");
    answers.splice(0, answers.length, { ...stats, kpi: { ...stats.kpi, today: 2_000 }, rows: [{ day: days[6], key: "a", total: 2_000 }] });
    await card.ui.invalidate();
    expect(card.body.querySelector(".home-usage-figures")).toBe(figures);
    expect(card.body.querySelector("svg")).not.toBe(svgRoot);
    expect(card.body.querySelector("tbody")!.textContent).toContain("2,000");
    expect(card.tooltip.hidden).toBe(false);
    expect(card.tooltip.textContent).toContain("2,000");
    // And a focused bar is focused again on the new chart.
    card.hit(days[6]).focus();
    answers.splice(0, answers.length, { ...stats, rows: [{ day: days[6], key: "a", total: 3_000 }] });
    await card.ui.invalidate();
    expect(focusedElement()).toBe(card.hit(days[6]));
    expect(focusedElement()?.getAttribute("aria-label")).toContain("3,000");
    expect(card.tooltip.hidden).toBe(false);
  });
});

describe("the broker serves the new files", () => {
  // The static handler never touches the broker, the limiter or the server.
  const ui = new Dashboard({} as Broker, {} as PasswordLimiter, false);
  const get = (file: string) => {
    const url = new URL(`http://127.0.0.1/dashboard/${file}`);
    return ui.handle(new Request(url), url, {} as Server<unknown>);
  };

  test("with the right content types and the CSP", async () => {
    const types: Record<string, string> = {
      "manifest.webmanifest": "application/manifest+json", "favicon.svg": "image/svg+xml", "favicon-32.png": "image/png",
      "apple-touch-icon.png": "image/png", "icon-192.png": "image/png", "icon-512.png": "image/png",
      "icon-maskable-192.png": "image/png", "icon-maskable-512.png": "image/png", "home.js": "text/javascript", "home.css": "text/css",
    };
    for (const [file, type] of Object.entries(types)) {
      const response = (await get(file))!;
      expect([file, response.status]).toEqual([file, 200]);
      expect(response.headers.get("content-type")).toStartWith(type);
      expect(response.headers.get("content-security-policy")).toBe("default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(dashboard, file)))).toBe(true);
    }
    expect((await get("dev/build-icons.mjs"))!.status).toBe(404);
  });
});
