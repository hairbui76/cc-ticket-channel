// Checks the dashboard against its development mock server (dashboard/dev/mock-server.mjs):
// the static files load under the CSP, and every API endpoint the UI calls answers with the
// shapes from the spec (section 4 and section 7).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "./testing";

const root = join(import.meta.dir, "..");
const dashboard = join(root, "dashboard");
// The mock's admin (identities: sign-in is an admin's ID and password).
const ADMIN = "owner";
const PASSWORD = "test-owner-password";
let base = "";
let cookie = "";
let server: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  server = Bun.spawn(["bun", "dashboard/dev/mock-server.mjs", "--port", "0", "--admin", ADMIN, "--password", PASSWORD, "--no-simulate"],
    { cwd: root, env: { ...process.env, MOCK_COORDINATOR: "master", TICKET_COORDINATOR_LABEL: "", MOCK_TELEGRAM_FILE: "" }, stdout: "pipe", stderr: "inherit" });
  const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Mock server exited");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const match = text.match(/Listening on (http:\/\/[^/]+)\//);
  if (!match) throw new Error(`Unexpected output: ${text}`);
  base = match[1];
});

afterAll(async () => {
  server?.kill();
  await server?.exited;
});

type Json = any;
async function call(path: string, options: { method?: string; body?: unknown; csrf?: boolean; auth?: boolean } = {}) {
  const { method = "GET", body, csrf = method !== "GET", auth = true } = options;
  const headers: Record<string, string> = {};
  if (auth && cookie) headers.cookie = cookie;
  if (csrf) headers["X-Ticket-Dashboard"] = "1";
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(base + path, { method, headers, redirect: "manual",
    body: body === undefined ? undefined : JSON.stringify(body) });
  const data: Json = response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text();
  return { status: response.status, data, headers: response.headers };
}

async function signIn() {
  const response = await call("/api/session", { method: "POST", body: { id: ADMIN, password: PASSWORD }, auth: false });
  expect(response.status).toBe(200);
  cookie = response.headers.get("set-cookie")!.split(";")[0];
  return response;
}

const availabilityKeys = ["available", "reason", "kind", "until", "since", "warnings"];
const iso = (value: unknown) => value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value)));
function expectAvailability(entry: Json) {
  expect(typeof entry.available).toBe("boolean");
  expect(entry.reason === null || typeof entry.reason === "string").toBe(true);
  expect(["ok", "offline", "credits", "billing", "quota", "rate_limit"]).toContain(entry.kind);
  expect(iso(entry.until) && iso(entry.since)).toBe(true);
  expect(Array.isArray(entry.warnings) && entry.warnings.every((warning: unknown) => typeof warning === "string")).toBe(true);
}
function expectTicket(ticket: Json) {
  // paths: the ticket's file lease globs or null; the detail also carries lease (docs/leases.md).
  // g11 tiers: tier, and the effective model, effort and model_source (set at claim; null before).
  // g15: continue_of, agent_session, continued and continue_note (null unless the ticket continues another).
  const keys = ["acked_at", "acknowledged", "agent_session", "body", "claimed_at", "continue_note", "continue_of", "continued", "created_at",
    "effort", "eta", "finished_at", "goal", "goal_derived", "id", "model", "model_source", "paths",
    "result", "seq", "size", "status", "tier", "tokens", "worker"];
  // lease only in the detail; depends_on only on a ticket with dependencies (as the broker, ts/core.ts withDependsOn).
  const optional = ["lease", "depends_on"].filter(key => key in ticket);
  expect(Object.keys(ticket).sort()).toEqual([...keys, ...optional].sort());
  expect(ticket.paths === null || (Array.isArray(ticket.paths) && ticket.paths.every((p: unknown) => typeof p === "string"))).toBe(true);
  expect([0, 1]).toContain(ticket.acknowledged);
  for (const key of ["created_at", "claimed_at", "finished_at", "acked_at"]) expect(iso(ticket[key])).toBe(true);
  expect([null, "S", "M", "L"]).toContain(ticket.tier);
  expect([null, "explicit", "tier", "default"]).toContain(ticket.model_source);
  for (const key of ["model", "effort"]) expect(ticket[key] === null || typeof ticket[key] === "string").toBe(true);
  if (ticket.claimed_at === null) expect([ticket.model, ticket.effort, ticket.model_source]).toEqual([null, null, null]);
}
function expectMessage(message: Json) {
  expect(Object.keys(message).sort()).toEqual(["at", "body", "delivered_at", "id", "kind", "peer", "sender", "ticket_id"]);
  expect(["chat", "note"]).toContain(message.kind);
}
function expectEvent(event: Json) {
  expect(Object.keys(event).sort()).toEqual(["actor", "at", "data", "id", "kind", "ticket_id"]);
  expect(iso(event.at)).toBe(true);
}
function expectUsage(usage: Json) {
  expect(Object.keys(usage).sort()).toEqual(["observed_at", "plan", "received_at", "source", "spend", "tokens", "windows"]);
  expect(["claude-statusline", "codex-app-server", "gemini"]).toContain(usage.source);
  for (const w of usage.windows) {
    expect(Object.keys(w).sort()).toEqual(["id", "label", ...(w.limiting === undefined ? [] : ["limiting"]), "resets_at", "used_percent", "window_minutes"]);
    if (w.limiting !== undefined) expect(typeof w.limiting).toBe("boolean");
    expect(w.used_percent >= 0 && w.used_percent <= 100).toBe(true);
  }
  expect(iso(usage.observed_at) && iso(usage.received_at)).toBe(true);
}
function expectSession(session: Json) {
  expect(Object.keys(session).sort()).toEqual(["account", "actor", "kind", "last_seen_at", "online", "pinned_at", "session_id_short", "usage"]);
  if (session.usage) expectUsage(session.usage);
  expect(session.account === null || typeof session.account === "string").toBe(true);
  expect(["channel", "codex", "gemini", "mcp"]).toContain(session.kind);
}

describe("static UI", () => {
  const index = readFileSync(join(dashboard, "index.html"), "utf8");
  const app = readFileSync(join(dashboard, "app.js"), "utf8");

  test("/dashboard redirects and index.html is served with the CSP", async () => {
    const redirect = await call("/dashboard", { auth: false });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/dashboard/");
    const page = await call("/dashboard/", { auth: false });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toBe("default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    expect(page.data).toBe(index);
  });

  test("index.html loads its assets from the same origin", async () => {
    const assets = [...index.matchAll(/(?:src|href)="([^"#][^"]*)"/g)].map(match => match[1]).filter(ref => ref !== "https://t.me/BotFather");
    expect([...new Set(assets)].sort()).toEqual(["app.css", "app.js", "apple-touch-icon.png", "board.css", "eta.css", "favicon-32.png", "favicon.svg", "home.css", "identities.css", "leases.css",
      "manifest.webmanifest", "questions.css", "theme.js", "tickets-admin.css", "tiers.css"]); // g12 questions: questions.css
    const types: Record<string, string> = { "app.css": "text/css", "app.js": "text/javascript", "eta.css": "text/css", "favicon.svg": "image/svg+xml",
      "leases.css": "text/css", "theme.js": "text/javascript", "home.css": "text/css", "favicon-32.png": "image/png",
      "apple-touch-icon.png": "image/png", "manifest.webmanifest": "application/manifest+json", "tickets-admin.css": "text/css",
      "tiers.css": "text/css", "questions.css": "text/css", "identities.css": "text/css", "board.css": "text/css" }; // g11 tiers, g12 questions, identities
    for (const asset of assets) {
      const response = await call(`/dashboard/${asset}`, { auth: false });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain(types[asset]);
    }
    // Modules app.js imports are served from the same origin too.
    const imports = [...app.matchAll(/^import [^;]* from "\.\/([^"]+)";/gm)].map(match => match[1]);
    expect(imports).toEqual(["logic.js", "leases.js", "home.js", "tickets-admin.js", "tiers.js", "questions.js", "identities.js", "board.js", "board-model.js", "eta.js"]); // g11 tiers, g12 questions, identities
    for (const module of imports) {
      const response = await call(`/dashboard/${module}`, { auth: false });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/javascript");
    }
    expect((await call("/dashboard/dev/mock-server.mjs", { auth: false })).status).toBe(404);
    expect((await call("/dashboard/../package.json", { auth: false })).status).toBe(404);
  });

  test("nothing the CSP would block, and no remote resources", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    const logic = readFileSync(join(dashboard, "logic.js"), "utf8");
    const theme = readFileSync(join(dashboard, "theme.js"), "utf8");
    for (const text of [logic, theme]) expect(text).not.toMatch(/https?:\/\/|innerHTML|eval\(|new Function/);
    expect(index).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(index).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
    for (const text of [index.replace('href="https://t.me/BotFather"', ""), app, css]) expect(text).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
    expect(css).not.toMatch(/@import|url\(/);
    expect(app).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|setAttribute\("style"/);
  });

  test("app.js parses and every element it looks up exists in index.html", () => {
    new Bun.Transpiler({ loader: "js" }).transformSync(app);
    const ids = new Set([...index.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
    const used = new Set([...app.matchAll(/\$\("([^"]+)"\)/g)].map(match => match[1]));
    const created = new Set(["detail-message", "detail-title"]);
    for (const id of used) if (!created.has(id)) expect(ids.has(id) ? id : `missing #${id}`).toBe(id);
    for (const tab of ["overview", "tickets", "workers", "chat", "history", "usage", "settings"]) expect(ids.has(`view-${tab}`)).toBe(true);
  });

  // No browser here: these pin the CSS and UI rules that a real-browser check found missing.
  test("layout keeps content inside the viewport on desktop and phones", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)([^{}]*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^{}]*)\\{([^}]*)\\}`, "m"));
    // Single-column grids use a shrinkable track instead of an implicit "auto" one.
    const shrink = rule(".view, .list");
    expect(shrink?.[2]).toContain("grid-template-columns: minmax(0, 1fr)");
    for (const name of [".view", ".list", ".detail", ".thread", ".bubbles", ".composer"]) expect(shrink?.[1]).toContain(name);
    // List rows shrink and their secondary text is clamped instead of overflowing on one line.
    expect(rule(".row-button > .row-main")?.[2]).toContain("min-width: 0");
    const sub = rule(".row-sub")?.[2] ?? "";
    expect(sub).toContain("-webkit-line-clamp: 2");
    expect(sub).toContain("overflow-wrap: anywhere");
    expect(sub).not.toContain("nowrap");
    // Phones: tickets become cards below 640 px and the tabs wrap instead of scrolling.
    const phone = css.slice(css.indexOf("@media (max-width: 640px)"));
    expect(phone).toContain(".ticket-table tr");
    expect(phone).toContain("grid-template-columns: minmax(0, 1fr) auto");
    expect(rule(".tabs")?.[2]).toContain("flex-wrap: wrap");
    expect(index).toContain('class="table ticket-table"');
    for (const cell of ["cell-ticket", "cell-worker", "cell-status", "cell-assigned", "cell-duration", "ticket-meta narrow-only"]) {
      expect(app).toContain(cell);
    }
  });

  test("no scrollbar on the header or tabs: they wrap and never scroll", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // Every rule (in any media block) whose selector names a header or tab bar element.
    const header = /\.(tabs|topbar|topbar-actions|brand|brand-name|live|actor-chip|theme-control|theme-toggle)\b/;
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => header.test(m[1]));
    expect(rules.length).toBeGreaterThan(5);
    for (const [, selector, body] of rules) {
      expect(`${selector.trim()} { ${body.trim()} }`).not.toMatch(/overflow(-y|-x)?\s*:\s*(auto|scroll)/);
      expect(`${selector.trim()} { ${body.trim()} }`).not.toMatch(/max-height\s*:/);
    }
    // The bars themselves have no fixed height to overflow.
    for (const container of [".tabs", ".topbar", ".topbar-actions", ".brand", ".theme-control"]) {
      for (const m of rules.filter(r => r[1].trim() === container)) expect(m[2]).not.toMatch(/(^|[^-])height\s*:/);
    }
    const tabs = rules.find(m => m[1].trim() === ".tabs")![2];
    expect(tabs).toContain("overflow: visible");
    expect(tabs).toContain("flex-wrap: wrap");
    expect(rules.find(m => m[1].trim() === ".topbar")![2]).toContain("flex-wrap: wrap");
    const actions = rules.find(m => m[1].trim() === ".topbar-actions")![2];
    expect(actions).toContain("flex-wrap: wrap");
    expect(actions).toContain("justify-content: flex-end");
    expect(actions).toContain("margin-inline-start: auto");
    expect(css).toMatch(/\.theme-control \{[^}]*position: relative/);
    expect(css).toMatch(/\.theme-toggle \{[^}]*inline-size: 36px[^}]*min-block-size: 36px/);
    expect(css).toMatch(/\.radio-menu \{[^}]*position: absolute[^}]*inset-inline-end: 0[^}]*inline-size: min\(/);
    expect(css).toMatch(/:focus-visible \{[^}]*outline: 2px solid var\(--focus\)/);
    expect(css).not.toMatch(/\.theme-switch|\.theme-option/);
    // Other containers scroll only on the axis they mean to: tables sideways, never vertically.
    expect(css).toMatch(/\.table-wrap \{[^}]*overflow-x: auto; overflow-y: hidden/);
    // identities.css: the Identities list scrolls inside its card (a long table never lengthens the page).
    const identitiesCss = readFileSync(join(dashboard, "identities.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const vertical = [...(css + identitiesCss).matchAll(/([^{}]+)\{([^{}]*overflow(?:-y)?\s*:\s*auto[^{}]*)\}/g)].map(m => m[1].trim());
    expect(vertical.sort()).toEqual(["#mobile-drawer[open]", ".attention-card > .list", ".box", ".detail", ".identities-list", ".radio-menu", ".scroll-card > .list", ".thread-scroll"]);
  });

  test("theme button controls one menu with three radio items and a visible check mark", () => {
    const header = index.match(/<header class="topbar">([\s\S]*?)<\/header>/)?.[1] ?? "";
    const trigger = header.match(/<button[^>]*id="theme-toggle"[^>]*>/)?.[0] ?? "";
    expect(trigger).toContain('type="button"');
    expect(trigger).toContain('aria-label="Theme: Light"');
    expect(trigger).toContain('title="Theme: Light"');
    expect(trigger).toContain('aria-haspopup="menu"');
    expect(trigger).toContain('aria-expanded="false"');
    expect(trigger).toContain('aria-controls="theme-menu"');
    expect(header.indexOf('id="theme-toggle"')).toBeGreaterThan(header.indexOf('id="new-ticket"'));
    expect(header).not.toContain("theme-switch");
    expect(header).not.toMatch(/\son[a-z]+=/i);
    const menu = header.match(/<div id="theme-menu"[^>]* role="menu" aria-label="Theme" hidden>([\s\S]*?)<\/div>/)?.[1] ?? "";
    const items = [...menu.matchAll(/<button[^>]*role="menuitemradio" data-theme-choice="(\w+)" aria-checked="(true|false)" tabindex="-1">([\s\S]*?)<\/button>/g)];
    expect(items.map(item => [item[1], item[2]])).toEqual([["light", "true"], ["dark", "false"], ["system", "false"]]);
    for (const [, choice, , markup] of items) {
      expect(markup).toMatch(/<svg aria-hidden="true"[^>]*>/);
      expect(markup).toContain(`<span class="theme-label">${choice[0].toUpperCase() + choice.slice(1)}</span>`);
      expect(markup).toContain('<span class="menu-check" aria-hidden="true">✓</span>');
    }
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(css).toMatch(/\.menu-check \{[^}]*visibility: hidden/);
    expect(css).toMatch(/\.radio-menu-item\[aria-checked="true"\] \.menu-check \{[^}]*visibility: visible/);
    expect(app).toContain('toggle.setAttribute("aria-expanded", "true")');
    expect(app).toContain('toggle.setAttribute("aria-expanded", "false")');
    expect(app).toContain('item.setAttribute("aria-checked", String(item.dataset.themeChoice === theme))');
  });

  test("theme choice persists, applies before paint, and has sufficient contrast in both themes", async () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    const theme = readFileSync(join(dashboard, "theme.js"), "utf8");
    expect(index).toContain('<html lang="en" data-theme="light">');
    expect(index).toMatch(/<script src="theme\.js"><\/script>[\s\S]*<\/head>/);
    expect(app).toContain('const THEME_KEY = "tc-theme";');
    expect(app).toContain('window.addEventListener("storage"');
    // Persisted in localStorage behind try/catch; System follows prefers-color-scheme live.
    expect(app).toMatch(/try \{ return themeChoice\(localStorage\.getItem\(THEME_KEY\)\); \} catch/);
    expect(app).toMatch(/try \{ localStorage\.setItem\(THEME_KEY, theme\); \} catch/);
    expect(app).toContain('prefersDark.addEventListener("change"');
    expect(app).toContain("document.documentElement.dataset.theme = resolveTheme(theme, prefersDark.matches)");
    expect(theme).toContain('localStorage.getItem("tc-theme")');
    expect(theme).toMatch(/try \{/);
    // Dark colours apply only through data-theme, never by the media query alone.
    expect(css).not.toContain("prefers-color-scheme");
    expect(css).toContain(':root[data-theme="dark"] {');
    // theme.js resolves exactly like logic.js.
    const logic = await import(join(dashboard, "logic.js"));
    for (const stored of [null, "", "light", "dark", "system", "blue"]) {
      for (const prefersDark of [false, true]) {
        const store = new Map(stored === null ? [] : [["tc-theme", stored]]);
        const documentElement = { dataset: {} as Record<string, string> };
        new Function("localStorage", "window", "document", theme)(
          { getItem: (key: string) => store.get(key) ?? null }, { matchMedia: () => ({ matches: prefersDark }) }, { documentElement });
        expect(documentElement.dataset.theme).toBe(logic.resolveTheme(logic.themeChoice(stored), prefersDark));
      }
    }
    // Blocked storage falls back to light.
    const blocked = { dataset: {} as Record<string, string> };
    new Function("localStorage", "window", "document", theme)(
      { getItem: () => { throw new Error("blocked"); } }, { matchMedia: () => ({ matches: true }) }, { documentElement: blocked });
    expect(blocked.dataset.theme).toBe("light");
    // WCAG contrast of every text colour on the backgrounds it is used on.
    const block = (selector: string) => {
      const start = css.indexOf(selector + " {");
      const body = css.slice(start, css.indexOf("\n}", start));
      return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
    };
    const light = block(":root");
    const dark = { ...light, ...block(':root[data-theme="dark"]') };
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    expect(logic.TOKEN_PALETTE).toEqual({
      light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647", "#8a8a8a"],
      dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263", "#6f6f6f"],
    });
    expect(Math.min(...logic.TOKEN_PALETTE.dark.map((color: string) => ratio(color, dark.surface)))).toBeGreaterThanOrEqual(3);
    // The legend and table provide the colour-independent view when a light fill is below 3:1.
    expect(logic.TOKEN_PALETTE.light.filter((color: string) => ratio(color, light.surface) < 3))
      .toEqual(["#f47230", "#00b894", "#f2a600", "#ee7fac"]);
    expect(index).toContain('id="token-legend"');
    expect(index).toMatch(/id="token-chart-details">\s*<summary>Show as table<\/summary>/);
    const pairs = [["ink", "page"], ["ink", "surface"], ["ink", "surface-2"], ["ink", "accent-soft"], ["ink-2", "page"],
      ["ink-2", "surface"], ["ink-2", "surface-2"], ["ink-2", "accent-soft"], ["accent", "surface"], ["accent", "page"],
      ["accent-ink", "accent"], ["danger", "surface"], ["danger", "danger-soft"], ["danger-ink", "danger"], ["ok", "ok-soft"],
      ["info", "info-soft"], ["warn", "warn-soft"], ["idle", "idle-soft"], ["bubble-op-ink", "bubble-op"], ["surface", "ink"],
      ["tag-claude", "tag-claude-soft"], ["tag-codex", "tag-codex-soft"], ["tag-gemini", "tag-gemini-soft"],
      ["tag-claude", "surface"], ["tag-codex", "surface"], ["tag-gemini", "surface"]];
    for (const [name, palette] of [["light", light], ["dark", dark]] as const) {
      for (const [fg, bg] of pairs) {
        expect(palette[fg] && palette[bg] ? `${name} --${fg} on --${bg}` : `missing ${fg}/${bg}`).toBe(`${name} --${fg} on --${bg}`);
        expect({ pair: `${name} --${fg} on --${bg}`, ok: ratio(palette[fg], palette[bg]) >= 4.5 })
          .toEqual({ pair: `${name} --${fg} on --${bg}`, ok: true });
      }
    }
    expect(css).toContain('.toast[data-tone="error"] { background: var(--danger); color: var(--danger-ink); }');
    // Usage rings are graphics: each fill keeps 3:1 against its track and the card surface.
    const rings = [["accent", "ring-track"], ["warn", "ring-track-warn"], ["danger", "ring-track-danger"], ["ink-2", "ring-track-idle"]];
    for (const [name, palette] of [["light", light], ["dark", dark]] as const) {
      for (const [fill, track] of rings) {
        for (const bg of [track, "surface"]) {
          expect({ pair: `${name} --${fill} on --${bg}`, ok: !!palette[fill] && !!palette[bg] && ratio(palette[fill], palette[bg]) >= 3 })
            .toEqual({ pair: `${name} --${fill} on --${bg}`, ok: true });
        }
      }
      // Tracks are a step of their ramp, not one gray: all four differ.
      expect(new Set(rings.map(([, track]) => palette[track])).size).toBe(4);
    }
  });

  test("the coordinator is shown by its label everywhere in the UI", () => {
    expect(app).toContain("const name = id => displayName(id, state.me.actor, state.me.label);");
    // The header chip names the signed-in admin (the coordinator only for a broker without /api/me's admin).
    expect(app).toContain("const who = state.admin ?? name(me.actor);");
    for (const use of ['$("actor").textContent = who', "name(conversation.peer)", "`${name(peer)} (coordinator)`",
      'h("span", { class: "worker-name", text: name(id) })', 'h("td", { text: name(event.actor), title: name(event.actor) })', "by ${name(event.actor)}", "Note to ${name(state.me.actor)}",
      "name(message.sender)", "text: name(a)", "${name(state.me.actor)} also gets a note", "Talk to coordinator ${name(state.me.actor)}",
      "setCoordinator(info?.coordinator)"]) {
      expect(app.includes(use) ? use : `missing: ${use}`).toBe(use);
    }
    // The sign-in names no coordinator: an admin signs in with an ID and password.
    expect(app).toContain('body: { id, password }');
    // No user-facing text names "A" literally any more.
    expect(app).not.toMatch(/"[^"]*\bA (also|got|gets)\b[^"]*"|coordinator A\b|A token|\(A\) token|"A \(coordinator\)"/);
  });

  test("app.js and logic.js never compare an actor to the default coordinator literal", () => {
    const comparison = /[!=]={1,2}\s*["'`]A["'`]|["'`]A["'`]\s*[!=]={1,2}/;
    for (const file of ["app.js", "logic.js"]) {
      expect(readFileSync(join(dashboard, file), "utf8")).not.toMatch(comparison);
    }
  });

  test("worker cards: same size, same sections in the same order, aligned pin box and actions", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    // Grid: auto-fill tracks of 340 px or a third of the row (at most 3 columns; the last row keeps
    // the same width), every row as tall as the tallest card, cards stretched. The subgrid rows are
    // checked in dashboard-cards.test.ts.
    expect(rule(".cards")).toContain("grid-template-columns: repeat(auto-fill, minmax(min(100%, max(340px, (100% - 2 * 14px) / 3)), 1fr))");
    expect(rule(".cards")).toContain("grid-auto-rows: 1fr");
    expect(rule(".cards")).toContain("align-items: stretch");
    expect(rule(".worker-card")).toContain("display: flex; flex-direction: column");
    expect(rule(".worker-card > .actions")).toContain("margin-top: auto");
    // The pin box: id and kind on line 1, pinned/seen on line 2, Reset session at the top right.
    expect(rule(".pin")).toContain(`grid-template-areas: "id reset" "seen seen"`);
    expect(rule(".pin-reset")).toContain("grid-area: reset");
    expect(rule(".pin-id")).toContain("min-height: 30px"); // as tall as the button, so empty boxes match
    for (const one of [".account", ".pin-seen", ".worker-name, .worker-kind"]) expect(rule(one)).toContain("text-overflow: ellipsis");
    expect(rule(".facts dd")).toContain("white-space: nowrap");
    expect(rule(".counts")).toContain("grid-template-columns: repeat(4, minmax(0, 1fr))");
    expect(rule(".counts.two li")).toContain("grid-column: span 2");
    // Overview tiles line up the same way.
    expect(rule(".kpis")).toContain("grid-auto-rows: 1fr");
    // Every card, the coordinator's included, builds the same sections in this order.
    const card = app.slice(app.indexOf("function workerCard("), app.indexOf("async function resetSession("));
    const order = ['class: "worker-head"', "accountLine(", 'h("dt", { text: "Status" })', 'h("dt", { text: "Current" })',
      'h("ul", { class: `counts', 'class: session ? "pin" : "pin empty"', 'class: "pin-id"', "pin-reset", 'class: "pin-seen', 'h("div", { class: "actions"'];
    const positions = order.map(part => card.indexOf(part));
    expect(positions.every(p => p > 0) ? positions : order.filter((_, i) => positions[i] < 0)).toEqual([...positions].sort((a, b) => a - b));
    expect(card).toContain('"awaiting ack"');
    expect(card).toContain('"assigned today"');
    expect(card).toContain('"No session pinned"');
    // No section is left out for the coordinator (only the Assign button is).
    expect(card).not.toMatch(/coordinator \? null : h\("(dt|dd|div|ul)"/);
    // The account line: "—" when unknown, the full value in the title; also in the thread header.
    expect(app).toContain('title: account ?? "No account reported"');
    expect(app).toContain('account ?? "—"');
    expect(index).toContain('<p id="thread-account" class="account" hidden></p>');
    expect(app).toContain('accountElement.title = account ?? "No account reported"');
  });

  test("usage rings: geometry, severity with icon and word, text ink, aria, tooltip, stale and empty states", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    expect(app).toContain("const RING = { size: 64, stroke: 6 };");
    expect(app).toContain("transform: `rotate(-90 ${size / 2} ${size / 2})`"); // starts at 12 o'clock, clockwise
    expect(rule(".ring-fill")).toContain("stroke-linecap: round");
    expect(rule(".ring-track")).toContain("stroke: var(--ring-track)");
    expect(rule('.meter[data-severity="high"] .ring-fill')).toContain("stroke: var(--warn)");
    expect(rule('.meter[data-severity="critical"] .ring-fill')).toContain("stroke: var(--danger)");
    expect(rule(".ring-value")).toContain("color: var(--ink)");
    // Warning and critical always add an icon and a word.
    expect(app).toMatch(/SEVERITY_WORDS\[level\]/);
    expect(app).toContain("SEVERITY_ICONS[level]");
    expect(app).toContain('role: "img", tabindex: 0, "aria-label": label');
    expect(app).toContain("showUsageTooltip(event, element, meter, usage, inactive)");
    expect(app).toContain('h("p", { class: "usage-empty", text: "No usage reported yet" })');
    expect(app).toContain("`stale · updated ${relative(observedAt)}`");
    expect(rule(".stale .ring-fill")).toContain("stroke: var(--ink-2)");
    // The usage area keeps its height on every card, empty or not, and sits after the counts.
    expect(rule(".usage-body")).toContain("min-height: 128px");
    const card = app.slice(app.indexOf("function workerCard("), app.indexOf("// ------------------------------------------------------------------ usage"));
    expect(card.indexOf("usageSection(worker?.usage ?? null, 3)")).toBeGreaterThan(card.indexOf('h("ul", { class: `counts'));
    // Up to three meters (5 hours, 7 days, Fable · 7 days) stay on one row in a card, so its height holds.
    expect(rule(".worker-card .meters")).toContain("flex-wrap: nowrap");
    expect(rule(".worker-card .meter")).toContain("min-width: 64px");
    expect(rule(".worker-card .meter-label")).toContain("-webkit-line-clamp: 2");
    expect(card.indexOf("usageSection(")).toBeLessThan(card.indexOf('class: session ? "pin" : "pin empty"'));
    // Overview: an Accounts card with a table view.
    expect(index).toContain('<div id="accounts" class="accounts-card"></div>');
    expect(app).toContain('h("summary", { text: "Show as table" })');
    expect(app).toContain('stream.addEventListener("usage"');
  });

  test("availability badges keep a visible icon and label, and the form posts force only when checked", () => {
    expect(app).toMatch(/class: "pill availability-badge"[^\n]*[\s\S]*?"aria-hidden": "true", text: badge.icon[\s\S]*?text: badge.label/);
    expect(index).toMatch(/<input id="ticket-force" type="checkbox" aria-describedby="ticket-availability-reason"> Send anyway/);
    expect(app).toContain('const force = $("ticket-force").checked;');
    // The leases UI adds the optional paths after force (dashboard/leases.js), then the tier, model and effort (dashboard/tiers.js).
    expect(app).toMatch(/api\("\/api\/tickets", \{ method: "POST", body: \{ id, worker, body, \.\.\.\(force \? \{ force: true \} : \{\}\), \.\.\.\(paths \? \{ paths \} : \{\}\),\s*\.\.\.tiersUI\.assignBody\(worker\) \} \}\)/);
  });

  test("logic.js: availability labels use the local reset time and include a date after midnight", async () => {
    const { availabilityBadge } = await import(join(dashboard, "logic.js"));
    const now = new Date(2026, 11, 4, 21).getTime();
    for (const kind of ["credits", "billing"]) {
      expect(availabilityBadge({ available: false, kind }, now))
        .toMatchObject({ status: "critical", label: "Unavailable: out of credits" });
    }
    const today = new Date(2026, 11, 4, 23, 7);
    expect(availabilityBadge({ available: false, kind: "quota", until: today.toISOString() }, now)?.label)
      .toBe("Quota reached until 23:07");
    const tomorrow = new Date(2026, 11, 5, 1, 15);
    const date = tomorrow.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(availabilityBadge({ available: false, kind: "rate_limit", until: tomorrow.toISOString() }, now)?.label)
      .toBe(`Quota reached until ${date}, 01:15`);
    expect(availabilityBadge({ available: false, kind: "quota", until: null }, now)?.label).toBe("Quota reached");
    expect(availabilityBadge({ available: false, kind: "offline" }, now)).toBeNull();
    expect(availabilityBadge({ available: true, kind: "ok", warnings: ["Fable quota reached"] }, now)).toBeNull();
    expect(availabilityBadge(undefined, now)).toBeNull();
  });

  test("logic.js: assignment requires explicit force for unavailable workers", async () => {
    const { canAssign } = await import(join(dashboard, "logic.js"));
    expect(canAssign({ available: true, warnings: ["Fable quota reached"] }, false)).toBe(true);
    expect(canAssign({ available: false, kind: "offline" }, false)).toBe(false);
    expect(canAssign({ available: false, kind: "quota" }, true)).toBe(true);
    expect(canAssign({ available: false }, "true")).toBe(false);
    expect(canAssign({}, false)).toBe(true); // Older broker responses still work.
    expect(canAssign(null, true)).toBe(false);
  });

  test("logic.js: usage meters, stat figures, severity and wording", async () => {
    const logic = await import(join(dashboard, "logic.js"));
    expect([0, 69.9, 70, 89.9, 90, 100].map(logic.severity)).toEqual(["normal", "normal", "high", "high", "critical", "critical"]);
    expect(logic.SEVERITY_WORDS).toEqual({ normal: "", high: "High", critical: "Near limit" });
    expect([logic.money(12.4), logic.money(50, { whole: true }), logic.money(49.5, { whole: true }), logic.money(3.419)]).toEqual(["$12.40", "$50", "$49.50", "$3.42"]);
    expect([812, 1200, 950_000, 1_200_000, 3_400_000_000].map(logic.compact)).toEqual(["812", "1.2K", "950K", "1.2M", "3.4B"]);
    const windows = [{ id: "five_hour", label: "5 hours", used_percent: 42, resets_at: "2026-12-04T14:20:00.000Z", window_minutes: 300 },
      { id: "seven_day", label: "7 days", used_percent: 93, resets_at: null, window_minutes: 10080 }];
    const spend = { used_usd: 12.4, limit_usd: 50, period: "month" };
    const meters = logic.usageMeters({ windows, spend, tokens: null }, 4, Date.parse("2026-12-04T12:00:00Z"));
    expect(meters.map((m: Json) => [m.key, m.kind, m.label, m.percent, m.caption, m.period])).toEqual([
      ["five_hour", "window", "5 hours", 42, null, null], ["seven_day", "window", "7 days", 93, null, null],
      ["spend", "spend", "API spend", 24.8, "$12.40 of $50", "this month"]]);
    // A window past its reset time starts again at 0, whatever the old report said.
    const past = logic.usageMeters({ windows, spend: null }, 4, Date.parse("2026-12-04T14:30:00Z"));
    expect(past.map((m: Json) => m.percent)).toEqual([0, 93]);
    expect(logic.usageMeters({ windows, spend }, 2)).toHaveLength(2);
    // The Fable window from the watcher's probe: a third ring, labelled "Fable · 7 days".
    const fable = { id: "seven_day_fable", label: "7 days · Fable", used_percent: 1, resets_at: null, window_minutes: 10080 };
    const three = logic.usageMeters({ windows: [...windows, fable], spend: null }, 3);
    expect(three.map((m: Json) => m.label)).toEqual(["5 hours", "7 days", "Fable · 7 days"]);
    expect(three.map(logic.limitName)).toEqual(["5-hour limit", "7-day limit", "7-day Fable limit"]);
    expect(logic.meterLabel(three[2], () => "14:20", () => "Mon")).toBe("7-day Fable limit, 1% used");
    expect(logic.limitName({ kind: "window", label: "1d_newmodel" })).toBe("1d_newmodel limit");
    expect(logic.usageMeters({ windows: [], spend: { used_usd: 80, limit_usd: 50, period: null } })[0].percent).toBe(100);
    expect(logic.usageMeters(null)).toEqual([]);
    expect(logic.usageStat({ windows: [], spend: { used_usd: 3.42, limit_usd: null, period: "session" }, tokens: null }))
      .toEqual({ value: "$3.42", unit: "this session" });
    expect(logic.usageStat({ windows: [], spend: null, tokens: { input: null, output: null, total: 1_200_000, period: "day" } }))
      .toEqual({ value: "1.2M", unit: "tokens today" });
    expect(logic.usageStat({ windows, spend: null, tokens: null })).toBeNull();
    expect(logic.usageStat({ windows: [], spend: null, tokens: null })).toBeNull();
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect(logic.isStale("2026-12-04T11:31:00Z", now)).toBe(false);
    expect(logic.isStale("2026-12-04T11:29:00Z", now)).toBe(true);
    const time = (d: Date) => d.toISOString().slice(11, 16);
    const day = (d: Date) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
    expect(logic.resetText("2026-12-04T14:20:00Z", now, time, day)).toBe("resets 14:20");
    expect(logic.resetText("2026-12-07T09:00:00Z", now, time, day)).toBe("resets Mon");
    expect(logic.resetText(null, now, time, day)).toBe("");
    expect(logic.resetText("2026-12-04T11:00:00Z", now, time, day)).toBe("has reset");
    expect(logic.meterLabel(meters[0], time, day, now)).toBe("5-hour limit, 42% used, resets at 14:20");
    expect(logic.meterLabel(meters[1], time, day, now)).toBe("7-day limit, 93% used, near limit");
    expect(logic.meterLabel({ ...meters[0], percent: 75, resets_at: "2026-12-07T09:00:00Z" }, time, day, now))
      .toBe("5-hour limit, 75% used, resets Mon at 09:00, high");
    expect(logic.meterLabel(meters[2], time, day, now)).toBe("API spend, 25% used, $12.40 of $50 this month");
    expect(logic.limitName({ kind: "window", label: "90 minutes" })).toBe("90-minute limit");
    expect(logic.limitName({ kind: "window", label: "Weekly Opus" })).toBe("Weekly Opus limit");
  });

  test("logic.js: worker tags, quota, filter and sort", async () => {
    const logic = await import(join(dashboard, "logic.js"));
    // Tag: live or last client, else the pin's kind, else inferred from the id.
    expect(logic.actorTag("B", { client: "codex-worker" }, null)).toEqual({ tag: "codex", inferred: false });
    expect(logic.actorTag("C", { client: "claude-channel" }, null)).toEqual({ tag: "claude", inferred: false });
    expect(logic.actorTag("master", { client: "mcp" }, null)).toEqual({ tag: "mcp", inferred: false });
    expect(logic.actorTag("x", { client: null }, { kind: "codex" })).toEqual({ tag: "codex", inferred: false });
    expect(logic.actorTag("x", { client: "unknown", session: { kind: "mcp" } }, null)).toEqual({ tag: "mcp", inferred: false });
    expect(logic.actorTag("x", { client: null }, { kind: "channel" })).toEqual({ tag: "claude", inferred: false });
    expect(logic.actorTag("master-codex", { client: null }, null)).toEqual({ tag: "codex", inferred: true });
    expect(logic.actorTag("Review-CODEX-2", undefined, null)).toEqual({ tag: "codex", inferred: true });
    expect(logic.actorTag("docs-3", undefined, null)).toEqual({ tag: "claude", inferred: true });
    // Quota: highest window, else spend against its limit, else null.
    const w = (used_percent: number) => ({ id: String(used_percent), label: "x", used_percent, resets_at: null, window_minutes: null });
    expect(logic.quotaOf({ windows: [w(42), w(71)], spend: null })).toBe(71);
    expect(logic.quotaOf({ windows: [], spend: { used_usd: 12.5, limit_usd: 50 } })).toBe(25);
    expect(logic.quotaOf({ windows: [], spend: { used_usd: 80, limit_usd: 50 } })).toBe(100);
    expect(logic.quotaOf({ windows: [], spend: { used_usd: 3, limit_usd: null } })).toBeNull();
    expect(logic.quotaOf(null)).toBeNull();
    const e = (id: string, tag: string, quota: number | null) => ({ id, name: id, tag, quota });
    const entries = [e("master-codex", "codex", null), e("zeta", "claude", null), e("B", "codex", 42), e("C", "claude", 93),
      e("docs-3", "claude", 12), e("master", "mcp", 10), e("mx", "mcp", 50), e("alpha", "claude", 12)];
    const ids = (filter: string, sort: string) => logic.arrangeWorkers(entries, "master", filter, sort).map((x: any) => x.id);
    // Tag: Claude, Codex, then MCP; by quota (no data last) and then name; the coordinator first.
    expect(ids("all", "tag")).toEqual(["master", "C", "alpha", "docs-3", "zeta", "B", "master-codex", "mx"]);
    expect(ids("all", "quota-desc")).toEqual(["master", "C", "mx", "B", "alpha", "docs-3", "master-codex", "zeta"]);
    expect(ids("all", "quota-asc")).toEqual(["master", "alpha", "docs-3", "B", "mx", "C", "master-codex", "zeta"]);
    expect(ids("all", "name")).toEqual(["master", "alpha", "B", "C", "docs-3", "master-codex", "mx", "zeta"]);
    // A filter that excludes the coordinator's tag hides it; MCP actors show only under All.
    expect(ids("claude", "tag")).toEqual(["C", "alpha", "docs-3", "zeta"]);
    expect(ids("codex", "name")).toEqual(["B", "master-codex"]);
    expect(ids("codex", "bogus")).toEqual(["B", "master-codex"]);
    const claudeCoordinator = entries.map(x => x.id === "master" ? { ...x, tag: "claude" } : x);
    expect(logic.arrangeWorkers(claudeCoordinator, "master", "claude", "quota-asc").map((x: any) => x.id)).toEqual(["master", "alpha", "docs-3", "C", "zeta"]);
    expect(logic.tagCounts(entries)).toEqual({ all: 8, claude: 4, codex: 2, gemini: 0 });
    expect([null, "claude", "codex", "mcp", "all"].map(logic.workerFilter)).toEqual(["all", "claude", "codex", "all", "all"]);
    expect([null, "tag", "quota-desc", "quota-asc", "name", "x"].map(logic.workerSort)).toEqual(["tag", "tag", "quota-desc", "quota-asc", "name", "tag"]);
    // Accounts without tags: one group, quota descending, rows without usage last, unknown after named.
    const row = (account: string | null, actor: string, usage: any) => ({ account, actors: [actor], usage, observed_at: null });
    const sorted = logic.sortAccounts([row("b@x", "B", { windows: [w(42)] }), row(null, "A", { windows: [], spend: { used_usd: 3, limit_usd: null } }),
      row("c@x", "C", { windows: [w(93), w(35)] }), row("m@x", "M", { windows: [], spend: { used_usd: 12.4, limit_usd: 50 } }), row("a@x", "R", null)]);
    expect(sorted.map((r: any) => r.account)).toEqual(["c@x", "b@x", "m@x", "a@x", null]);
  });

  test("logic.js: accounts sort by tag group, API-key and unknown accounts last in theirs, then quota", async () => {
    const { sortAccounts, compareAccounts, isKeyOrUnknownAccount } = await import(join(dashboard, "logic.js"));
    const w = (used_percent: number) => ({ id: String(used_percent), label: "x", used_percent, resets_at: null, window_minutes: null });
    const usage = (quota: number | null) => (quota === null ? null : { windows: [w(quota)] });
    const row = (account: string | null, actor: string, quota: number | null, tags: string[]) => ({ account, actors: [actor], usage: usage(quota), observed_at: null, tags });
    const tagsOf = (r: any) => r.tags;
    const ids = (rows: any[]) => sortAccounts(rows, tagsOf).map((r: any) => r.actors[0]);
    // Tag order: Claude, Codex, Gemini, whatever the quota; an account with several tags joins its first group.
    expect(ids([row("g@x", "g", 99, ["gemini"]), row("x@x", "x", 10, ["codex"]), row("c@x", "c", 5, ["claude"]),
      row("both@x", "both", 1, ["codex", "gemini"])])).toEqual(["c", "x", "both", "g"]);
    // API-key and unknown accounts close their own group; with no Claude/Codex/Gemini tag they go last.
    expect(["API key", "api-key", " API_KEY ", null, undefined, "owner@example.com", "keyless@x"].map(isKeyOrUnknownAccount))
      .toEqual([true, true, true, true, true, false, false]);
    expect(ids([
      row(null, "mcp-unknown", 90, ["mcp"]), row("API key", "claude-key", 95, ["claude"]), row("m@x", "mcp-named", 10, ["mcp"]),
      row("API key", "gemini-key", 80, ["gemini"]), row(null, "codex-unknown", 99, ["codex"]), row("c@x", "claude-a", 20, ["claude"]),
      row("x@x", "codex-a", 1, ["codex"]), row(null, "untagged", 50, []), row("g@x", "gemini-a", null, ["gemini"]),
    ])).toEqual(["claude-a", "claude-key", "codex-a", "codex-unknown", "gemini-a", "gemini-key", "mcp-named", "mcp-unknown", "untagged"]);
    // Inside a group: quota highest first, no data last (in both the signed-in and the API-key part).
    expect(ids([row("a@x", "a", 40, ["claude"]), row("b@x", "b", null, ["claude"]), row("c@x", "c", 93, ["claude"]),
      row("d@x", "d", 0, ["claude"]), row(null, "k1", null, ["claude"]), row("API key", "k2", 12, ["claude"])])).toEqual(["c", "a", "d", "b", "k2", "k1"]);
    // Spend against a limit counts as quota; spend without a limit is no data.
    expect(sortAccounts([{ account: "s@x", actors: ["s"], usage: { windows: [], spend: { used_usd: 3, limit_usd: null } }, tags: ["codex"] },
      { account: "m@x", actors: ["m"], usage: { windows: [], spend: { used_usd: 30, limit_usd: 50 } }, tags: ["codex"] }], tagsOf)
      .map((r: any) => r.account)).toEqual(["m@x", "s@x"]);
    // Ties: equal group and quota fall back to the name (then actor), whatever the input order...
    const tied = [row("b@x", "b", 50, ["codex"]), row("A@x", "a", 50, ["codex"]), row(null, "z", 50, ["codex"]), row(null, "y", 50, ["codex"])];
    const expected = ["a", "b", "y", "z"];
    expect(ids(tied)).toEqual(expected);
    expect(ids([...tied].reverse())).toEqual(expected);
    // ...and entries that tie on every key keep their input order; the input is not mutated.
    const twins = [{ ...row("t@x", "t", 7, ["gemini"]), n: 1 }, { ...row("t@x", "t", 7, ["gemini"]), n: 2 }];
    expect(sortAccounts(twins, tagsOf).map((r: any) => r.n)).toEqual([1, 2]);
    expect(sortAccounts([...twins].reverse(), tagsOf).map((r: any) => r.n)).toEqual([2, 1]);
    const input = [...tied];
    sortAccounts(input, tagsOf);
    expect(input).toEqual(tied);
    const key = { account: "t@x", tags: ["gemini"], quota: 7, name: "t@x", id: "t" };
    expect(compareAccounts(key, { ...key })).toBe(0);
    // Without a tagsOf every account is in one group (the old quota order).
    expect(sortAccounts([row("a@x", "a", null, ["claude"]), row("b@x", "b", 5, ["gemini"])]).map((r: any) => r.actors[0])).toEqual(["b", "a"]);
  });

  test("logic.js: Gemini client and session identities, filter matching and counts", async () => {
    const { actorTag, clientLabel, workerFilter, workerMatchesFilter, arrangeWorkers, accountTags, tagCounts, isAutonomous } =
      await import(join(dashboard, "logic.js"));
    expect(clientLabel("gemini-worker")).toBe("Gemini worker");
    // Both autonomous clients take stop and chat during a ticket; the others do not.
    expect(["codex-worker", "gemini-worker", "claude-channel", "mcp", null].map(isAutonomous)).toEqual([true, true, false, false, false]);
    expect(actorTag("worker-1", { client: "gemini-worker" }, null)).toEqual({ tag: "gemini", inferred: false });
    // The broker sends client "gemini-worker" and the pin's session kind "gemini".
    expect(actorTag("worker-1", null, { kind: "gemini" })).toEqual({ tag: "gemini", inferred: false });
    expect(actorTag("worker-1", { session: { kind: "gemini" } }, null)).toEqual({ tag: "gemini", inferred: false });
    expect(actorTag("worker-1", { client: null }, { kind: "gemini" })).toEqual({ tag: "gemini", inferred: false });
    expect(actorTag("worker1-gemini", null, null)).toEqual({ tag: "gemini", inferred: true });
    const gemini = { id: "worker1-gemini", name: "Gemini", tag: "gemini", quota: null };
    const codex = { id: "B", name: "B", tag: "codex", quota: null };
    expect(workerFilter("gemini")).toBe("gemini");
    expect(workerMatchesFilter(gemini, "gemini")).toBe(true);
    expect(workerMatchesFilter(codex, "gemini")).toBe(false);
    expect(workerMatchesFilter(gemini, "all")).toBe(true);
    expect(arrangeWorkers([codex, gemini], "master", "gemini")).toEqual([gemini]);
    expect(tagCounts([codex, gemini])).toEqual({ all: 2, claude: 0, codex: 1, gemini: 1 });
    expect(accountTags(["gemini", "codex", "gemini"])).toEqual(["codex", "gemini"]);
  });

  test("logic.js: model settings pick desired values, keep explicit defaults, and constrain effort", async () => {
    const { modelConfigSelection, modelConfigOptions, modelConfigChange } = await import(join(dashboard, "logic.js"));
    const entry = {
      desired: null,
      reported: { current: { model: "large", effort: "high" }, models: [
        { id: "large", label: "Large", efforts: ["medium", "high"], default_effort: "medium" },
        { id: "small", label: "Small", efforts: [], default_effort: null },
        { id: "other", label: "Other", efforts: ["high"], default_effort: "high" },
      ] },
    };
    expect(modelConfigSelection(entry)).toEqual({ model: "large", effort: "high" });
    expect(modelConfigSelection({ ...entry, desired: { model: "small", effort: null } })).toEqual({ model: "small", effort: null });
    expect(modelConfigSelection({ ...entry, desired: { model: null, effort: null } })).toEqual({ model: null, effort: null });
    expect(modelConfigOptions(entry)).toEqual({
      models: [{ value: "", label: "Default (client setting)" }, { value: "large", label: "Large" },
        { value: "small", label: "Small" }, { value: "other", label: "Other" }],
      efforts: [{ value: "", label: "Default" }, { value: "medium", label: "medium" }, { value: "high", label: "high" }],
    });
    expect(modelConfigOptions({ ...entry, desired: { model: "small", effort: null } }).efforts).toEqual([{ value: "", label: "Default" }]);
    expect(modelConfigOptions({ ...entry, desired: { model: null, effort: null } }).efforts).toEqual([{ value: "", label: "Default" }]);
    expect(modelConfigChange(entry, "effort", "medium")).toEqual({ model: "large", effort: "medium" });
    expect(modelConfigChange(entry, "model", "other")).toEqual({ model: "other", effort: null });
    const override = { ...entry, desired: { model: "large", effort: "high" } };
    expect(modelConfigChange(override, "model", "other")).toEqual({ model: "other", effort: "high" });
    expect(modelConfigChange(override, "model", "small")).toEqual({ model: "small", effort: null });
    expect(modelConfigChange(override, "model", null)).toEqual({ model: null, effort: null });
  });

  test("logic.js: model status uses the reported current model and broker status", async () => {
    const { modelConfigStatus } = await import(join(dashboard, "logic.js"));
    const reported = { current: { model: "large", effort: "high" }, models: [{ id: "large", label: "Large" }] };
    expect(modelConfigStatus({ status: "in_sync", reported })).toBe("Model: Large · effort high");
    expect(modelConfigStatus({ status: "pending", reported })).toBe("Applying… (was Large · effort high)");
    expect(modelConfigStatus({ status: "restart", reported })).toBe("Saved · applies when the session restarts");
    expect(modelConfigStatus({ status: "unsupported" })).toBe("Update this worker's plugin to change its model");
    expect(modelConfigStatus({ status: "offline", reported })).toBe("Applies when the worker reconnects");
    expect(modelConfigStatus({ status: "in_sync", reported: null })).toBe("Waiting for this worker to report its models");
  });

  test("logic.js: Goal 7 Claude worker client, next_turn note and read-only subagents", async () => {
    const { actorTag, clientLabel, isAutonomous, modelConfigStatus, subagentsText } = await import(join(dashboard, "logic.js"));
    expect(clientLabel("claude-worker")).toBe("Claude worker");
    expect(isAutonomous("claude-worker")).toBe(true);
    expect(actorTag("worker1-cw", { client: "claude-worker" }, null)).toEqual({ tag: "claude", inferred: false });
    expect(actorTag("worker1-cw", { client: null }, { kind: "claude" })).toEqual({ tag: "claude", inferred: false });
    const reported = { current: { model: "large", effort: "high" }, models: [{ id: "large", label: "Large" }], applies: "next_turn" };
    expect(modelConfigStatus({ status: "in_sync", reported })).toBe("Model: Large · effort high · from the next ticket or chat");
    expect(subagentsText([{ role: "hard", model: "opus", effort: "high" }, { role: "bulk", model: "sonnet", effort: "high" }]))
      .toBe("Subagents: hard (opus, high) · bulk (sonnet, high)");
    expect(subagentsText([{ role: "sol", model: "gpt-6.2-sol", effort: null }])).toBe("Subagents: sol (gpt-6.2-sol)");
    expect([undefined, null, [], "x"].map(subagentsText)).toEqual(["", "", "", ""]);
  });

  test("app.js: subagents line, session_released history and the idle chat hint", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(app).toContain('h("p", { class: "model-config-subagents", hidden: true })');
    expect(app).toContain("subagentsText(entry?.reported?.subagents)");
    expect(app).toContain('case "session_released": return adminUI.releasedText(event); // g10 admin');
    expect(app).toContain("A message starts a fresh chat-only session");
    expect(app).not.toContain("is an idle Codex worker");
    expect(css).toMatch(/@media \(width < 720px\) \{\n  \.model-config-subagents \{ overflow: hidden; white-space: nowrap; text-overflow: ellipsis;/);
  });

  test("worker cards wire labelled selects and send model changes as PUTs", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(app).toContain('api("/api/model-config")');
    expect(app).toContain('api(`/api/workers/${encodeURIComponent(id)}/model-config`, { method: "PUT", body: change })');
    expect(app).toMatch(/modelConfigField\(id, "model", "Model"\)/);
    expect(app).toMatch(/modelConfigField\(id, "effort", "Effort"\)/);
    expect(app).toContain('onChange: event => saveModelConfig');
    expect(app).toContain('modelConfigControls(id),');
    expect(app).not.toMatch(/innerHTML/);
    expect(css).toMatch(/\.tag-chip\[data-tag="gemini"\] \{ background: var\(--tag-gemini-soft\); color: var\(--tag-gemini\);/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)[\s\S]*?\.model-config-status\[data-state="pending"\]/);
  });

  test("workers toolbar and tag chips are wired up", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(index).toMatch(/<div class="workers-toolbar">\s*<div id="worker-filter" class="chips" role="group" aria-label="Show workers"><\/div>/);
    const options = [...index.matchAll(/<option value="(tag|quota-desc|quota-asc|name)">([^<]+)<\/option>/g)].map(m => [m[1], m[2]]);
    expect(options).toEqual([["tag", "Tag"], ["quota-desc", "Quota (highest first)"], ["quota-asc", "Quota (lowest first)"], ["name", "Name"]]);
    expect(index.indexOf('id="worker-filter"')).toBeLessThan(index.indexOf('id="worker-cards"'));
    // Persisted with try/catch; the arrangement comes from logic.js.
    expect(app).toContain('function readSetting(key) { try { return localStorage.getItem(key); } catch { return null; } }');
    expect(app).toContain("try { localStorage.setItem(key, value); } catch");
    expect(app).toContain("arrangeWorkers(entries, state.me.actor, workersView.filter, workersView.sort)");
    expect(app).toContain('"aria-pressed": String(workersView.filter === value)');
    // Live re-renders keep the scroll position and refocus the same control of the same card.
    expect(app).toContain("keepPlace($(\"worker-cards\"),");
    expect(app).toContain("window.scrollTo(window.scrollX, top)");
    expect(app).toContain("focus({ preventScroll: true })");
    for (const key of ['focusKey: "assign"', 'focusKey: "chat"', 'focusKey: "reset"', 'focusKey: "current"', "focusKey: `meter-${meter.key}`"]) {
      expect(app).toContain(key);
    }
    expect(app).toContain("dataset: { actor: id, ...(adminUI.stoppedText(worker) ? { state: \"stopped\" } : {}) }");
    // Tag chips: next to the name, a word in each, inferred ones say so; the coordinator adds a role chip.
    expect(app).toContain("tagChip(entry)");
    expect(app).toContain("(inferred from the actor ID: no client seen yet)");
    expect(app).toContain('h("span", { class: "tag-chip role", title: `Coordinator (actor ${id})`, text: "Coordinator" })');
    expect(css).toContain('.tag-chip[data-tag="claude"] { background: var(--tag-claude-soft); color: var(--tag-claude); }');
    expect(css).toContain('.tag-chip[data-tag="codex"] { background: var(--tag-codex-soft); color: var(--tag-codex); }');
    expect(css).toMatch(/\.workers-toolbar \{[^}]*flex-wrap: wrap/);
    // The Accounts card sorts by tag (both views share the rows), then quota.
    expect(app).toContain("const rows = sortAccounts(state.accounts, accountRowTags);");
    expect(app).toContain("const tags = accountRowTags(row);");
  });

  test("accounts: card grid by default, a Cards | Table toggle kept in localStorage, three rings fit", async () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    expect(index).toMatch(/<div class="segmented" role="group" aria-label="Accounts view">\s*<button type="button" class="segmented-option" data-accounts-view="cards" aria-pressed="true">Cards<\/button>\s*<button type="button" class="segmented-option" data-accounts-view="table" aria-pressed="false">Table<\/button>/);
    expect(app).toContain("let accountsView = accountsViewChoice(readSetting(ACCOUNTS_VIEW_KEY));");
    expect(app).toContain("writeSetting(ACCOUNTS_VIEW_KEY, accountsView);");
    expect(app).toContain('container.replaceChildren(accountsView === "cards" ? cards : list,');
    expect(app).toContain("usageBody(row.usage, Infinity, true)");
    // Auto-fill columns of 280 px or more, equal rows, a two-line head, compact meters sharing the width.
    expect(rule(".account-cards")).toContain("grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr))");
    expect(rule(".account-cards")).toContain("grid-auto-flow: dense");
    expect(css).toMatch(/@container \(min-width: 572px\) \{\s*\.account-cards \{ grid-auto-rows: 1fr; \}\s*\.account-card-wide \{ grid-column: span 2/);
    expect(css).toContain(".account-card-wide .meters.compact { grid-template-columns: repeat(2, minmax(0, 1fr)); }");
    expect(rule(".account-chips")).toContain("flex-wrap: nowrap");
    expect(rule(".meters.compact")).toContain("grid-template-columns: repeat(auto-fit, minmax(76px, 1fr))");
    expect(rule(".account-card > .usage-updated")).toContain("margin: auto 0 0");
    const logic = await import(join(dashboard, "logic.js"));
    expect([null, "", "cards", "table", "grid"].map(logic.accountsViewChoice)).toEqual(["cards", "cards", "cards", "table", "cards"]);
    expect(logic.accountTags(["codex", "claude", "codex"])).toEqual(["claude", "codex"]);
    expect(logic.accountTags(["mcp"])).toEqual(["mcp"]);
  });

  test("History names forced assignments and can filter them", () => {
    expect(index).toContain("<option>assign_forced</option>");
    expect(app).toContain('case "assign_forced": return `Forced onto ${name(d.worker)} by ${name(d.by)}: ${d.reason}`;');
  });

  test("wording and navigation fixes in the UI", () => {
    expect(index).toContain("Last 12 hours");
    expect(index).not.toContain("full hours");
    // A system note in A's thread previews as a note, not as the operator's own message.
    expect(app).toMatch(/last\.kind === "note" \? "Note: " : last\.sender === "operator" \? "You: "/);
    // History shows an actor's reply as going to the operator.
    expect(app).toContain("→ operator (reply)");
    expect(app).not.toContain("→ ${d.peer} (message");
    // Narrow screens: the opened ticket is scrolled into view with a way back; desktop chat opens a thread.
    expect(app).toContain('panel.scrollIntoView');
    expect(app).toContain('$("detail-title").focus');
    expect(app).toContain("Back to list");
    expect(app).toContain("defaultPeer(state.conversations, state.chat.unread)");
    // Reset session warns that running tickets fail and lists the ones that did.
    expect(app).toContain("is running is marked failed");
    expect(app).toContain("result?.failed_tickets");
    // Phones: a 360 px search box shows its whole placeholder; the label stays descriptive.
    expect(index).toContain('placeholder="Search"');
    expect(index).toContain('<span class="sr-only">Search tickets by ID or text</span>');
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(css.slice(css.indexOf("@media (max-width: 640px)"))).toContain(".ticket-table td.result-cell.no-result { display: none; }");
  });

  test("logic.js: default conversation and phone card text", async () => {
    // A non-literal path keeps TypeScript from resolving the untyped browser module.
    const logic = await import(join(dashboard, "logic.js"));
    const conversation = (peer: string, id?: number) => ({ peer, last: id ? { id } : null });
    const list = [conversation("A", 3), conversation("worker1", 7), conversation("worker2", 9), conversation("idle")];
    // The most recent conversation WITH unread messages wins over a more recent read one.
    expect(logic.defaultPeer(list, { worker1: 1 })).toBe("worker1");
    expect(logic.defaultPeer(list, { A: 2, worker1: 1 })).toBe("worker1");
    expect(logic.defaultPeer(list, { worker2: 0 })).toBe("worker2");
    expect(logic.defaultPeer(list, {})).toBe("worker2");
    expect(logic.defaultPeer([conversation("A"), conversation("B")], {})).toBe("A");
    expect(logic.defaultPeer([], {})).toBeNull();

    const now = Date.parse("2026-12-04T12:00:00Z");
    const relative = () => "12 min ago";
    const base = { worker: "worker2", created_at: "2026-12-04T11:48:00Z", claimed_at: null, finished_at: null };
    expect(logic.cardMeta({ ...base, status: "queued" }, relative, now)).toBe("worker2 · assigned 12 min ago");
    expect(logic.cardMeta({ ...base, status: "running", claimed_at: "2026-12-04T11:50:00Z" }, relative, now))
      .toBe("worker2 · assigned 12 min ago · 10 min");
    expect(logic.cardMeta({ ...base, created_at: null, status: "done", claimed_at: "2026-12-04T10:00:00Z",
      finished_at: "2026-12-04T11:30:00Z" }, relative, now)).toBe("worker2 · legacy ticket · 1 h 30 min");
    expect(["queued", "running"].map(status => logic.hasResult({ status }))).toEqual([false, false]);
    expect(["done", "failed"].map(status => logic.hasResult({ status }))).toEqual([true, true]);
  });

  test("logic.js: theme menu navigation wraps and supports Home and End", async () => {
    const { radioMenuTarget } = await import(join(dashboard, "logic.js"));
    const choices = ["light", "dark", "system"];
    expect(choices.map(choice => radioMenuTarget(choices, choice, "ArrowDown"))).toEqual(["dark", "system", "light"]);
    expect(choices.map(choice => radioMenuTarget(choices, choice, "ArrowUp"))).toEqual(["system", "light", "dark"]);
    expect(choices.map(choice => radioMenuTarget(choices, choice, "Home"))).toEqual(["light", "light", "light"]);
    expect(choices.map(choice => radioMenuTarget(choices, choice, "End"))).toEqual(["system", "system", "system"]);
    expect(radioMenuTarget(choices, "dark", "Tab")).toBeNull();
  });

  test("logic.js: display names, presence text and theme choice", async () => {
    const logic = await import(join(dashboard, "logic.js"));
    expect(logic.displayName("master", "master", "Coordinator label")).toBe("Coordinator label");
    expect(logic.displayName("master-codex", "master", "Coordinator label")).toBe("master-codex");
    expect(logic.displayName("A", "master", "Coordinator label")).toBe("A");
    expect(logic.displayName("master", "master", "")).toBe("master");
    expect(logic.displayName("A", "A", "Coordinator label")).toBe("Coordinator label");
    const relative = (value: string) => `rel(${value})`;
    expect(logic.presenceText({ online: true, client: "mcp", last_seen: "t1" }, relative)).toBe("Active via MCP · seen rel(t1)");
    expect(logic.presenceText({ online: true, client: "codex-worker", last_seen: "t1" }, relative)).toBe("Online via Codex worker");
    expect(logic.presenceText({ online: false, client: "mcp", last_seen: "t2" }, relative)).toBe("Offline · last seen rel(t2)");
    expect(logic.presenceText({ online: false, client: null, last_seen: null }, relative)).toBe("Offline");
    expect(logic.presenceText(undefined, relative)).toBe("Offline");
    expect(logic.clientLabel("mcp")).toBe("MCP");
    expect(logic.clientLabel(null)).toBe("Not connected yet");
    expect([null, "", "light", "dark", "system", "auto"].map(logic.themeChoice)).toEqual(["light", "light", "light", "dark", "system", "light"]);
    expect([["light", true], ["dark", false], ["system", true], ["system", false]].map(([c, d]) => logic.resolveTheme(c, d)))
      .toEqual(["light", "dark", "dark", "light"]);
  });

  test("notification settings submit the secret in the request only and open Telegram safely", () => {
    expect(index).toMatch(/data-tab="history">History<\/a>\s*<a href="#usage" data-tab="usage">Usage<\/a>\s*<a href="#settings" data-tab="settings">Settings<\/a>/);
    expect(index).toMatch(/<input id="telegram-token" type="password" autocomplete="off" spellcheck="false" required>/);
    expect(index).toMatch(/href="https:\/\/t.me\/BotFather"[^>]*rel="noopener noreferrer"/);
    expect(app).toMatch(/const token = input.value.trim\(\);\s*input.value = "";/);
    for (const id of ["telegram-open", "telegram-group"]) {
      expect(index).toMatch(new RegExp(`id="${id}"[^>]*rel="noopener noreferrer"`));
    }
    expect(app).toMatch(/api\("\/api\/notifications\/token", \{ method: "PUT", body: \{ token \} \}\)/);
    expect(app).toMatch(/api\("\/api\/notifications\/token", \{ method: "DELETE" \}\)/);
    expect(app).toMatch(/api\("\/api\/notifications\/settings", \{ method: "PUT", body: \{ settings \} \}\)/);
    expect(app).toMatch(/api\("\/api\/notifications\/pairing", \{ method: "POST" \}\)/);
    expect(app).not.toMatch(/innerHTML|console\./);
  });

  test("logic.js: Telegram countdown, recipient labels and safe pairing links", async () => {
    const { telegramCountdown, telegramChatType, telegramRecipientLabel, telegramPairingHref, telegramErrorText, telegramFailureText } =
      await import(join(dashboard, "logic.js"));
    const now = Date.parse("2026-12-04T11:00:00Z");
    expect(telegramCountdown("2026-12-04T11:10:00Z", now)).toBe("10:00");
    expect(telegramCountdown("2026-12-04T11:00:09.200Z", now)).toBe("0:10");
    expect(telegramCountdown("2026-12-04T11:00:00Z", now)).toBeNull();
    expect(telegramCountdown("invalid", now)).toBeNull();
    expect(telegramRecipientLabel({ title: "Ops", chat_type: "supergroup" })).toBe("Ops");
    expect(telegramRecipientLabel({ title: "", chat_type: "private" })).toBe("Private chat");
    expect(telegramChatType("supergroup")).toBe("Group");
    expect(telegramPairingHref("https://t.me/test_bot?start=code", "start")).toBe("https://t.me/test_bot?start=code");
    for (const url of ["javascript:alert(1)", "https://t.me.invalid/test_bot?start=code", "https://x@t.me/test_bot?start=code",
      "http://t.me/test_bot?start=code", "https://t.me/test_bot?startgroup=code", "https://t.me/test_bot?start="]) {
      expect(telegramPairingHref(url, "start")).toBeNull();
    }
    expect(telegramErrorText("Invalid abc, retry abc", "abc")).toBe("Invalid [redacted], retry [redacted]");
    expect(telegramErrorText("Request failed for 123456:TEST")).toBe("Request failed for [redacted]");
    // PUT token answers 502 when the broker cannot reach Telegram: a clear message, not the raw error.
    expect(telegramFailureText(502, "Could not check the token with Telegram: getMe: timed out"))
      .toBe("Telegram could not be reached from the broker. Check the broker’s internet access and try again.");
    expect(telegramFailureText(400, "Telegram rejected 123456:SECRET", "123456:SECRET")).toBe("Telegram rejected [redacted]");
  });

  test("app.js: file settings are read-only by settings_source; a broker still polling keeps the page reloading", () => {
    const app = readFileSync(join(dashboard, "app.js"), "utf8");
    expect(app).toContain(`const settingsFromFile = data.settings_source === "file";`);
    expect(app).toContain(`$("notification-fields").disabled = settingsFromFile;`);
    expect(app).not.toMatch(/fields\.disabled = .*telegram\.source/);
    expect(app).toContain("if (!counting && !notifications.data?.telegram.polling) return;");
    expect(readFileSync(join(dashboard, "index.html"), "utf8")).toContain(`id="telegram-resumed"`);
  });

  test("index.html: Cooldown, Max/min and Save settings sit in the Notification events header row, inside the form", () => {
    const index = readFileSync(join(dashboard, "index.html"), "utf8");
    const section = index.slice(index.indexOf(`<section class="card notifications-stack" aria-labelledby="h-events">`));
    const events = section.slice(0, section.indexOf("</section>"));
    const head = events.match(/<div class="notification-events-head">([\s\S]*?)<\/div>\s*<\/div>/)?.[1] ?? "";
    // Title first, then the limits, then the submit button, all in the one header row.
    const order = [`<h4 id="h-events">Notification events</h4>`, `<div id="notification-limits" class="notification-limits"></div>`,
      `<button id="notification-settings-save" class="button primary" type="submit">Save settings</button>`].map(part => head.indexOf(part));
    expect(order.every(at => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The header row is inside the form and the fieldset that disables while saving or when file-configured.
    const at = (text: string) => events.indexOf(text);
    expect(at(`<form id="notification-settings-form" novalidate>`)).toBeLessThan(at(`notification-events-head`));
    expect(at(`<fieldset id="notification-fields" class="notifications-stack" aria-labelledby="h-events">`)).toBeLessThan(at(`notification-events-head`));
    // The severities and the event list follow, unchanged; the old bottom actions row is gone.
    expect(at(`notification-events-head`)).toBeLessThan(at(`<legend>Severities</legend>`));
    expect(at(`<legend>Severities</legend>`)).toBeLessThan(at(`<div id="notification-events"></div>`));
    expect(events).toContain(`<div id="notification-severities" class="notification-severity-switches"></div>`);
    expect(at(`<div id="notification-events"></div>`)).toBeLessThan(at(`<p id="notification-settings-error" class="form-error" role="alert"></p>`));
    expect(events).not.toContain(`<div class="actions">`);
    for (const id of ["h-events", "notification-settings-form", "notification-fields", "notification-limits", "notification-settings-save",
      "notification-settings-file", "notification-settings-error", "notification-severities", "notification-events"]) {
      expect(index.match(new RegExp(`id="${id}"`, "g"))).toHaveLength(1);
    }
  });

  test("app.js: the header-row limits keep their names, with short visible captions contained in their accessible names", async () => {
    const app = readFileSync(join(dashboard, "app.js"), "utf8");
    const { NOTIFICATION_LIMITS } = await import(join(dashboard, "logic.js"));
    const block = (start: string, end: string) => { const from = app.indexOf(start); return app.slice(from, app.indexOf(end, from) + end.length); };
    const source = [block("function notificationNumber(", "\n}\n"), block("const NOTIFICATION_LIMIT_CAPTIONS", ";\n"),
      block("function notificationLimitField(", "\n}\n")];
    type Node = { tag: string; attrs: Record<string, unknown>; children: Node[]; title?: string };
    const h = (tag: string, attrs: Record<string, unknown>, ...children: Node[]): Node => ({ tag, attrs, children });
    const build = new Function("h", `${source.join("\n")}\nreturn notificationLimitField;`)(h) as (limit: unknown) => Node;
    const fields: Node[] = NOTIFICATION_LIMITS.map(build);
    expect(fields.map(field => [field.tag, field.children[0].attrs.text, field.title])).toEqual([
      ["label", "Cooldown", "Cooldown (minutes)"], ["label", "Max/min", "Maximum per minute"]]);
    // The input is inside its label; its accessible name contains the visible caption (WCAG 2.5.3, label in name).
    // Name, range and required are as before; the tooltip keeps the full label.
    const names = ["Cooldown (minutes)", "Max/min (maximum notifications per minute)"];
    expect(fields.map(field => field.children[1].attrs)).toEqual(NOTIFICATION_LIMITS.map((limit: any, index: number) => ({
      type: "number", name: limit.id, min: limit.min, max: limit.max, step: 1, required: true, "aria-label": names[index] })));
    for (const field of fields) {
      expect((field.children[1].attrs["aria-label"] as string).startsWith(field.children[0].attrs.text as string)).toBe(true);
    }
    expect(NOTIFICATION_LIMITS.map((limit: any) => [limit.id, limit.label]))
      .toEqual([["cooldown_minutes", "Cooldown (minutes)"], ["max_per_minute", "Maximum per minute"]]);
    expect(app).toContain(`$("notification-limits").replaceChildren(...NOTIFICATION_LIMITS.map(notificationLimitField));`);
  });

  test("app.js: the notification settings save handler is unchanged", () => {
    const app = readFileSync(join(dashboard, "app.js"), "utf8");
    const from = app.indexOf(`notificationForm.addEventListener("submit", async event => {`);
    const handler = app.slice(from, app.indexOf("\n});\n", from));
    for (const line of [
      "event.preventDefault();",
      `const fields = $("notification-fields");`,
      "if (fields.disabled || notifications.busy) return;",
      "settings = notificationSettingsFromForm({",
      "has: name => notificationField(name).checked,",
      "get: name => notificationField(name).value,",
      `notificationError("notification-settings-error", error.message);`,
      `notificationForm.querySelector("input:invalid")?.focus();`,
      "fields.disabled = true;",
      `const button = $("notification-settings-save");`,
      `const saved = await changeNotifications(button, "notification-settings-error", async () => {`,
      `const normalized = await api("/api/notifications/settings", { method: "PUT", body: { settings } });`,
      "notifications.draft = false;",
      "notifications.data.settings = normalized;",
      "setNotificationFields(normalized);",
      `if (saved && settingsVisible()) toast("Notification settings saved");`,
      `fields.disabled = notifications.data?.settings_source === "file";`,
      "if (settingsVisible()) button.focus();",
    ]) expect(handler).toContain(line);
    expect(app).toContain(`const notificationForm = $("notification-settings-form");`);
    expect(app).toContain("const notificationField = name => notificationForm.elements.namedItem(name);");
  });

  test("app.js: an invalid save focuses the first invalid input, not a fieldset around it", () => {
    const app = readFileSync(join(dashboard, "app.js"), "utf8");
    const from = app.indexOf(`notificationForm.addEventListener("submit", async event => {`);
    const handler = app.slice(from, app.indexOf("\n});\n", from));
    const failed = handler.slice(handler.indexOf("} catch (error) {"), handler.indexOf("fields.disabled = true;"));
    expect(failed).toContain(`notificationForm.querySelector("input:invalid")?.focus();`);
    expect(failed).not.toMatch(/querySelector\(":invalid"\)/);
    // Why the element type matters: the form's fields sit inside fieldsets, which match :invalid whenever an input
    // inside them does, come first in document order, and cannot take focus.
    const index = readFileSync(join(dashboard, "index.html"), "utf8");
    const form = index.slice(index.indexOf(`<form id="notification-settings-form" novalidate>`), index.indexOf("</form>",
      index.indexOf(`<form id="notification-settings-form"`)));
    expect(form.indexOf(`<fieldset id="notification-fields"`)).toBeGreaterThan(0);
    expect(form.indexOf(`<fieldset id="notification-fields"`)).toBeLessThan(form.indexOf(`<div id="notification-limits"`));
  });

  test("app.css: the header row is right-aligned on wide screens and wraps under the title as one row below 720 px", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(css).toContain(".notification-events-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;");
    expect(css).toMatch(/\.notification-events-controls \{[^}]*margin-inline-start: auto;/);
    expect(css).toContain(".notification-events-head .notification-limits { flex-direction: row; flex-wrap: nowrap;");
    expect(css).toContain(".notification-events-head .notification-number input { inline-size: 80px; }");
    const phone = css.slice(css.indexOf("@media (width < 720px) {\n  .notification-events-head"));
    const block = phone.slice(0, phone.indexOf("\n}\n"));
    expect(block).toContain(".notification-events-head { flex-direction: column; align-items: stretch; }");
    expect(block).toContain(".notification-events-controls { flex-wrap: nowrap; align-items: end; margin-inline-start: 0; }");
    expect(block).toContain("#view-settings .notification-events-head .notification-number { flex-direction: column;");
    expect(block).toContain(".notification-events-head .notification-number input { inline-size: 76px; }");
  });

  test("logic.js: notification settings form serializes all events and enforces integer ranges", async () => {
    const { notificationSettingsFromForm, normalizeNotificationSettings } = await import(join(dashboard, "logic.js"));
    const fields = new URLSearchParams({ ticket_failed: "on", worker_offline: "on", long_running_minutes: "10080",
      unacked_result_minutes: "1", worker_offline_minutes: "5", cooldown_minutes: "1440", max_per_minute: "60", severity_error: "on" });
    expect(notificationSettingsFromForm(fields)).toEqual({
      events: {
        ticket_failed: { enabled: true }, operator_message: { enabled: false }, worker_availability: { enabled: false },
        assign_forced: { enabled: false }, long_running: { enabled: false, minutes: 10080 },
        unacked_result: { enabled: false, minutes: 1 }, worker_offline: { enabled: true, minutes: 5 },
        worker_model_set: { enabled: false }, sandbox_off: { enabled: false }, worker_question: { enabled: false },
      }, severities: { error: true, warning: false, info: false }, cooldown_minutes: 1440, max_per_minute: 60,
    });
    for (const [key, badValue] of [["long_running_minutes", "10081"], ["unacked_result_minutes", "0"], ["worker_offline_minutes", "1.5"],
      ["cooldown_minutes", "1441"], ["max_per_minute", "61"], ["max_per_minute", ""]]) {
      const invalid = new URLSearchParams(fields);
      invalid.set(key, badValue);
      expect(() => notificationSettingsFromForm(invalid)).toThrow(/whole number/);
    }
    expect(normalizeNotificationSettings({ events: { long_running: { enabled: false } } }))
      .toMatchObject({ events: { long_running: { enabled: false, minutes: 60 }, worker_offline: { enabled: true, minutes: 5 } },
        cooldown_minutes: 30, max_per_minute: 20 });
    expect(() => normalizeNotificationSettings({ max_per_minute: "2" })).toThrow(/whole number/);
  });

  test("g12: the notification rules and severities match the broker's (ts/notify.ts), worker_model_set and sandbox_off included", async () => {
    const { EVENT_SEVERITIES, NOTIFICATION_EVENTS, normalizeNotificationSettings } = await import(join(dashboard, "logic.js"));
    const notify = await import(join(root, "ts", "notify.ts"));
    expect(NOTIFICATION_EVENTS.map((event: Json) => event.id)).toEqual([...notify.NOTIFY_EVENTS]);
    expect(EVENT_SEVERITIES).toEqual(notify.EVENT_SEVERITIES);
    expect(EVENT_SEVERITIES.worker_model_set).toEqual(["info"]);
    expect(EVENT_SEVERITIES.sandbox_off).toEqual(["warning"]);
    const defaults = normalizeNotificationSettings({});
    expect(defaults.events).toEqual(notify.DEFAULT_NOTIFY_SETTINGS.events);
    for (const id of ["worker_model_set", "sandbox_off"]) {
      const rule = NOTIFICATION_EVENTS.find((event: Json) => event.id === id);
      expect(rule.minutes).toBeUndefined();
      expect(rule.label.length > 0 && rule.description.length > 0).toBe(true);
    }
  });

  test("g12: sandboxBadge warns when model_config.sandbox is off, naming the switch", async () => {
    const { sandboxBadge } = await import(join(dashboard, "logic.js"));
    expect(sandboxBadge(null)).toBeNull();
    expect(sandboxBadge({})).toBeNull();
    expect(sandboxBadge({ model_config: { sandbox: "on", sandbox_by: null } })).toBeNull();
    expect(sandboxBadge({ model_config: { sandbox: null } })).toBeNull();
    const flag = sandboxBadge({ model_config: { sandbox: "off", sandbox_by: "flag" } });
    expect(flag).toMatchObject({ status: "sandbox_off", label: "Sandbox off" });
    expect(flag.title).toContain("(--no-sandbox)");
    expect(sandboxBadge({ model_config: { sandbox: "off", sandbox_by: "env" } }).title).toContain("(TICKET_CLAUDE_SANDBOX=off)");
    expect(sandboxBadge({ model_config: { sandbox: "off" } }).title).toMatch(/^Sandbox off: /);
    expect(app).toContain("availabilityStatus(worker, false, sandboxBadge(worker))");
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(css).toContain('.pill[data-status="sandbox_off"] { background: var(--warn-soft); color: var(--warn);');
    expect(css).toContain("#worker-cards .availability-line:not(:has(.availability-badge, .sandbox-badge)) { display: none; }");
  });

  test("notification severity muting and minimum mapping are explicit", async () => {
    const { EVENT_SEVERITIES, NOTIFICATION_MINIMUMS, notificationEventMuted, acceptsNotificationSeverity } =
      await import(join(dashboard, "logic.js"));
    const switches = { info: false, warning: true, error: false };
    expect(notificationEventMuted(EVENT_SEVERITIES.operator_message, switches)).toBe(true);
    expect(notificationEventMuted(EVENT_SEVERITIES.worker_offline, switches)).toBe(true);
    expect(notificationEventMuted(EVENT_SEVERITIES.worker_availability, switches)).toBe(false);
    expect(notificationEventMuted([], switches)).toBe(false);
    expect(NOTIFICATION_MINIMUMS).toEqual({ info: "All", warning: "Warning and above", error: "Errors only" });
    expect(acceptsNotificationSeverity("warning", "info")).toBe(false);
    expect(acceptsNotificationSeverity("warning", "error")).toBe(true);
    expect(acceptsNotificationSeverity("error", "warning")).toBe(false);
    expect(acceptsNotificationSeverity("error", "error")).toBe(true);
    expect(app).toContain('field.setAttribute("aria-disabled", "true")');
    expect(app).toContain("has: name => notificationField(name).checked");
    expect(app).toContain('api("/api/notifications/test", { method: "POST", body: { severity } })');
    expect(app).not.toMatch(/innerHTML/);
  });

  test("logic.js: sections, mobile drawer actions, and focus wrapping", async () => {
    const { dashboardSection, mobileDrawerState, drawerFocusTarget, drawerSwipe } = await import(join(dashboard, "logic.js"));
    expect(dashboardSection("#tickets/ticket-1")).toEqual({ id: "tickets", label: "Tickets" });
    expect(dashboardSection("#chat/master").label).toBe("Chat");
    expect(dashboardSection("#nope").id).toBe("overview");
    expect(dashboardSection("").label).toBe("Overview");
    expect(mobileDrawerState(false, "open", true)).toBe(true);
    expect(mobileDrawerState(false, "toggle", true)).toBe(true);
    for (const action of ["toggle", "close", "escape", "nav"]) expect(mobileDrawerState(true, action, true)).toBe(false);
    expect(mobileDrawerState(true, "open", false)).toBe(false);
    expect(drawerFocusTarget(4, 5, false)).toBe(0);
    expect(drawerFocusTarget(0, 5, true)).toBe(4);
    expect(drawerFocusTarget(2, 5, false)).toBeNull();
    expect(drawerFocusTarget(-1, 5, true)).toBe(4);
    expect(drawerSwipe(false, 70, 10)).toBe("open");
    expect(drawerSwipe(true, -70, 10)).toBe("close");
    expect(drawerSwipe(true, -70, 80)).toBeNull();
    expect(drawerSwipe(false, -70, 10)).toBeNull();
  });

  test("mobile uses the original navigation in a modal drawer at widths below 720 px", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(index).toMatch(/id="drawer-toggle"[^>]*aria-expanded="false" aria-controls="mobile-drawer"/);
    expect(index).toMatch(/<dialog id="mobile-drawer"[^>]*role="dialog" aria-modal="true" aria-label="Dashboard menu"/);
    expect(app).toContain('matchMedia("(width < 720px)")');
    expect(app).toContain('drawer.showModal()');
    expect(app).toContain('$("drawer-navigation").append(tabs)');
    expect(app).toContain('drawerFocusTarget(');
    expect(app).toContain('window.visualViewport?.addEventListener("resize", syncMobileViewport)');
    expect(css).toMatch(/@media \(width < 720px\)[\s\S]*?\.mobile-bar \{[^}]*position: sticky[^}]*block-size: 56px/);
    expect(css).toMatch(/@media \(width < 720px\) and \(prefers-reduced-motion: no-preference\)[\s\S]*?animation: drawer-slide/);
    expect(css).toContain("env(safe-area-inset-bottom)");
    expect(css).toContain("100dvh");
    expect(app).not.toMatch(/innerHTML/);
  });

  test("phone chat header: two compact rows, text columns that shrink with an ellipsis, never letter by letter", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const phone = css.slice(css.indexOf("@media (width < 720px) {"), css.indexOf("@media (width < 720px) and (prefers-reduced-motion"));
    const rules = (selector: RegExp) => [...phone.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(m => selector.test(m[1])).map(m => m[2]).join(";");
    // Row 1: back, name, account; row 2: status and Stop. The header text column has min-width: 0.
    expect(rules(/#view-chat \.thread-head \{?\s*$/)).toMatch(/display: grid[\s\S]*grid-template-columns: 44px minmax\(0, 1fr\) auto[\s\S]*"back title account" "sub sub stop"[\s\S]*position: sticky/);
    expect(rules(/#thread-title, #thread-sub, #thread-account/)).toMatch(/min-width: 0[\s\S]*white-space: nowrap[\s\S]*text-overflow: ellipsis[\s\S]*overflow-wrap: normal/);
    expect(rules(/#view-chat #thread-back/)).toMatch(/inline-size: 44px/);
    expect(rules(/#view-chat #thread-stop \{?\s*$/)).toMatch(/min-width: 0[\s\S]*min-block-size: 44px[\s\S]*white-space: nowrap/);
    // No arbitrary breaking anywhere in the thread header, at any width.
    const head = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(m => /thread-head|#thread-(title|sub|account|stop|back)/.test(m[1]));
    for (const [, selector, body] of head) {
      expect({ selector: selector.trim(), body }).not.toMatchObject({ body: expect.stringMatching(/word-break: break-all|overflow-wrap: anywhere|line-break: anywhere/) });
    }
    expect(index).toMatch(/<button id="thread-back"[^>]*aria-label="Back to conversations"/);
    expect(app).toContain('stop.setAttribute("aria-label", stopWord + ticketPart)');
    expect(app).toContain('$("thread-title").title = titleText');
    expect(app).toContain('$("thread-sub").title = subText');
  });

  test("phone ticket chips in bubbles and History are small inline pills (no min-height, no block display)", () => {
    const css = readFileSync(join(dashboard, "app.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const phone = css.slice(css.indexOf("@media (width < 720px) {"), css.indexOf("@media (width < 720px) and (prefers-reduced-motion"));
    const chip = phone.match(/#app :is\(\.bubble, \.history-table\) \.tag \{([^}]*)\}/)?.[1] ?? "";
    expect(chip).toContain("padding: 2px 8px");
    expect(chip).toContain("line-height: 1.4");
    expect(chip).toContain("block-size: auto");
    expect(chip).toContain("min-block-size: 0");
    expect(chip).toContain("align-self: flex-start");
    expect(chip).not.toMatch(/display: (block|flex|grid)\b/);
    expect(chip).not.toMatch(/min-(block-size|height): [1-9]/);
    // The 44 px target is an overlay, not the pill's height.
    expect(phone).toMatch(/#app :is\(\.bubble, \.history-table\) \.tag::after \{[^}]*position: absolute; inset: -12px -4px/);
    // Audit fixes: History's actor ellipsis beside the ticket pill, the detail title wraps balanced.
    expect(phone).toMatch(/\.history-table td:nth-child\(3\) \{[^}]*white-space: nowrap; overflow: hidden; text-overflow: ellipsis/);
    expect(phone).toMatch(/\.detail-head h3 \{[^}]*overflow-wrap: break-word; text-wrap: balance/);
  });

  test("the ticket detail never renders a literal null (DOM replaceChildren stringifies null)", () => {
    const detail = app.slice(app.indexOf("const timeline = timelineItems(detail);"), app.indexOf("if (t.reveal) {"));
    expect(detail).toContain("panel.replaceChildren(...[");
    expect(detail).toContain("].filter(Boolean));");
  });

  test("tab status places the timestamp beside the connection live region", () => {
    const nav = index.match(/<nav class="tabs"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
    expect(nav.indexOf('class="tabs-status"')).toBeGreaterThan(nav.indexOf('data-tab="settings"'));
    expect(nav).toMatch(/<span id="live" class="live" role="status" aria-live="polite">[\s\S]*?<\/span>\s*<span id="updated" class="muted" hidden>Updated <time id="updated-time"><\/time>/);
    expect(index.match(/<header[\s\S]*?<\/header>/)?.[0]).not.toMatch(/id="(?:live|updated)"/);
    const css = readFileSync(join(dashboard, "app.css"), "utf8");
    expect(css).toMatch(/\.tabs-status \{[^}]*align-items: baseline[^}]*margin-inline-start: auto[^}]*font-variant-numeric: tabular-nums/);
    expect(css).toMatch(/@media \(max-width: 720px\)[\s\S]*?\.tabs-status \{[^}]*flex-basis: 100%/);
  });

  test("Accounts refresh uses the authenticated POST, rereads data and exposes the interval menu", () => {
    expect(app).toContain('const ACCOUNTS_REFRESH_KEY = "tc-accounts-refresh";');
    expect(app).toMatch(/try \{ return accountsRefreshChoice\(localStorage.getItem\(ACCOUNTS_REFRESH_KEY\)\); \} catch/);
    expect(app).toMatch(/try \{ localStorage.setItem\(ACCOUNTS_REFRESH_KEY, choice\); \} catch/);
    expect(index).toMatch(/id="accounts-refresh-toggle"[^>]*aria-haspopup="menu" aria-expanded="false" aria-controls="accounts-refresh-menu"/);
    expect(index).toMatch(/id="accounts-refresh-menu"[^>]*role="menu"/);
    expect(app).toContain('role: "menuitemradio"');
    expect(app).toContain('state.accounts = await api("/api/accounts")');
    expect(app).toContain('state.overview = await api("/api/overview")');
    expect(app).toMatch(/await api\("\/api\/usage\/refresh", \{ method: "POST" \}\);[\s\S]*?Promise.allSettled\(\[loadAccounts\(\), loadOverview\(\), homeUI.invalidate\(\)\]\)/);
  });

  test("logic.js: Accounts refresh choices, labels, and visible or overdue delays", async () => {
    const { ACCOUNTS_REFRESH_INTERVALS, accountsRefreshChoice, accountsRefreshLabel, accountsRefreshDelay } =
      await import(join(dashboard, "logic.js"));
    expect(Object.entries(ACCOUNTS_REFRESH_INTERVALS)).toEqual([
      ["off", 0], ["10s", 10000], ["30s", 30000], ["1m", 60000], ["5m", 300000], ["10m", 600000], ["30m", 1800000],
    ]);
    expect([null, "", "30s", "1m", "60s", "toString"].map(accountsRefreshChoice)).toEqual(["off", "off", "30s", "1m", "off", "off"]);
    expect(["off", "30s", "1m"].map(accountsRefreshLabel)).toEqual(["Off", "30s", "1m"]);
    expect(accountsRefreshDelay(null, 200, false, false)).toBeNull();
    expect(accountsRefreshDelay(300, 200, false, false)).toBe(100);
    expect(accountsRefreshDelay(100, 200, false, false)).toBe(0);
    expect(accountsRefreshDelay(100, 200, true, false)).toBeNull();
    expect(accountsRefreshDelay(100, 200, false, true)).toBeNull();
  });

  test("Accounts refresh scheduler never overlaps and starts once when visible and overdue", async () => {
    const { createAccountsRefreshScheduler } = await import(join(dashboard, "logic.js"));
    let now = 0;
    let last = 0;
    const timers = new Map<number, { at: number; callback: () => void }>();
    const runs: Array<{ started: number; finish: () => void }> = [];
    const scheduler = createAccountsRefreshScheduler(() => new Promise<void>(finish => runs.push({ started: now, finish })), {
      now: () => now,
      setTimer: (callback: () => void, delay: number) => {
        timers.set(++last, { at: now + delay, callback });
        return last;
      },
      clearTimer: (id: number) => { timers.delete(id); },
    });
    function advance(to: number) {
      now = to;
      for (const [id, { at, callback }] of [...timers]) if (at <= now && timers.delete(id)) callback();
    }
    scheduler.setDelay(10000);
    expect(runs).toHaveLength(0);
    advance(10000);
    expect(runs.map(run => run.started)).toEqual([10000]);
    advance(25000);
    await scheduler.refreshNow();
    expect(runs).toHaveLength(1);
    expect(timers.size).toBe(0);
    runs[0].finish();
    await Promise.resolve();
    expect([...timers.values()].map(timer => timer.at)).toEqual([35000]);
    scheduler.setHidden(true);
    advance(40000);
    expect(timers.size).toBe(0);
    expect(runs).toHaveLength(1);
    scheduler.setHidden(false);
    expect(runs.map(run => run.started)).toEqual([10000, 40000]);
    scheduler.setHidden(false);
    expect(runs).toHaveLength(2);
    runs[1].finish();
    await Promise.resolve();
    scheduler.setDelay(0);
    expect(timers.size).toBe(0);
    advance(60000);
    expect(runs).toHaveLength(2);
  });

  test("token usage uses stable colours, separate money formats and a day-series pivot", async () => {
    const { tokenSeriesColor, tokenSeriesSlots, tokenSeriesSlot, tokenChartSeries, tokenModelOrder, OTHER_TOKEN_SERIES,
      formatTokens, formatTokenMoney, tokenShare, pivotTokenDays, ticketTokenMoney } = await import(join(dashboard, "logic.js"));
    const order = ["master", "worker1", "worker2", "code1", "code2", "code3", "gemini", "B", "C", "D"];
    const slots = tokenSeriesSlots(order);
    expect(order.map(id => tokenSeriesSlot(slots, id))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 8]);
    expect([order[5], order[0]].map(id => tokenSeriesColor(slots, id, "light"))).toEqual(["#008a17", "#257de0"]);
    expect(tokenSeriesColor(slots, "C", "dark")).toBe("#6f6f6f");
    const grouped = tokenChartSeries(order.map(key => ({ day: "2026-12-04", key, total: 1 })), slots);
    expect(grouped.series).toEqual([...order.slice(0, 8), OTHER_TOKEN_SERIES]);
    expect(grouped.days[0].values.get(OTHER_TOKEN_SERIES)).toBe(2);
    expect(tokenModelOrder([{ key: "b", total: 4 }, { key: "x", total: 5 }, { key: "a", total: 4 }])).toEqual(["x", "a", "b"]);
    expect(formatTokens(1240000, true)).toBe("1.2M");
    expect(formatTokens(null, true)).toBe("—");
    expect(formatTokenMoney(null)).toBe("—");
    expect(formatTokenMoney(0)).toBe("$0.00");
    expect(formatTokenMoney(2.12)).toBe("$2.12");
    expect(tokenShare(4, 16)).toBe("25.0%");
    expect(tokenShare(0, 0)).toBe("0.0%");
    const chart = pivotTokenDays([{ day: "2026-12-05", key: "b", total: 4 },
      { day: "2026-12-04", key: "a", total: 7 }, { day: "2026-12-05", key: "b", total: 6 },
      { day: "2026-12-05", key: "a", total: 2 }]);
    expect(chart.series).toEqual(["a", "b"]);
    expect(chart.days.map((row: Json) => [row.day, row.total])).toEqual([["2026-12-04", 7], ["2026-12-05", 12]]);
    expect(chart.days[1].values.get("b")).toBe(10);
    expect(ticketTokenMoney({ spent_usd: 0, api_equivalent_usd: 4 })).toEqual({ label: "Spent (API key)", value: 0 });
    expect(ticketTokenMoney({ spent_usd: null, api_equivalent_usd: 4 })).toEqual({ label: "API-equivalent (estimate)", value: 4 });
    expect(ticketTokenMoney({ spent_usd: null, api_equivalent_usd: null }).value).toBeNull();
  });

  test("Usage and price controls are wired without mixing money fields", () => {
    expect(index).toContain('href="#usage" data-tab="usage"');
    expect(index).toContain('href="#settings/prices"');
    expect(index).toContain("API-equivalent is an estimate at public API list prices; subscriptions are not billed per token.");
    expect(index).toContain("Spent (API key)");
    expect(app).toContain('["Spent (API key)", totals.spent_usd]');
    expect(app).toContain('["API-equivalent (estimate)", totals.api_equivalent_usd]');
    expect(app).toContain('query({ range, group, by, tz: tokenZone })');
    expect(app).toContain('stream.addEventListener("tokens", refreshTokensSoon)');
    expect(app).toContain('api("/api/token-prices", { method: "PUT", body: { prices } })');
    expect(app).not.toMatch(/innerHTML/);
  });

  test("the UI only calls endpoints covered by these tests", () => {
    const identitiesJs = readFileSync(join(dashboard, "identities.js"), "utf8"); // identities: its calls count too
    const paths = new Set([...(app + identitiesJs).matchAll(/[`"](\/api\/[a-z/-]*)/g)].map(match => match[1].replace(/\/$/, "")));
    expect([...paths].sort()).toEqual(["/api/accounts", "/api/actors", "/api/ci", "/api/conversations", "/api/events", "/api/goals", "/api/identities", "/api/info", "/api/me", "/api/me/password", "/api/messages", "/api/model-config",
      "/api/notifications", "/api/notifications/log", "/api/notifications/pairing", "/api/notifications/recipients",
      "/api/notifications/settings", "/api/notifications/test", "/api/notifications/token", "/api/overview", "/api/session", "/api/sessions", "/api/stream", "/api/tickets", "/api/token-prices", "/api/tokens", "/api/usage/refresh", "/api/workers"]);
  });
});

describe("authentication", () => {
  test("GET /api/info names the coordinator before sign-in", async () => {
    const info = await call("/api/info", { auth: false });
    expect(info.status).toBe(200);
    expect(info.data).toEqual({ coordinator: { actor: "master", label: "master" } });
  });

  test("rejects calls without a session, a wrong password, a non-admin and a token body", async () => {
    expect((await call("/api/me", { auth: false })).status).toBe(401);
    expect((await call("/api/overview", { auth: false })).data).toEqual({ error: expect.any(String) });
    for (const body of [{ id: ADMIN, password: "not the password" }, { id: "owner-web", password: "mock-web-password" }, { id: "ops", password: "" }]) {
      const wrong = await call("/api/session", { method: "POST", body, auth: false });
      expect(wrong.status).toBe(401);
      expect(wrong.data.error).toBe("ID or password not accepted");
    }
    expect((await call("/api/session", { method: "POST", body: { token: "B-token" }, auth: false })).status).toBe(400);
  });

  test("signs in with an admin's ID and password and sets a strict HttpOnly cookie", async () => {
    const response = await signIn();
    expect(response.data).toEqual({ actor: "master", label: "master", admin: ADMIN });
    const set = response.headers.get("set-cookie")!;
    expect(set).toMatch(/^tc_session=[A-Za-z0-9_-]{40,};/);
    for (const flag of ["HttpOnly", "SameSite=Strict", "Path=/"]) expect(set).toContain(flag);
    expect((await call("/api/me")).data).toEqual({ actor: "master", label: "master", admin: ADMIN });
  });

  test("non-GET calls need the CSRF header", async () => {
    await signIn();
    const response = await call("/api/messages", { method: "POST", body: { peer: "master", body: "hi" }, csrf: false });
    expect(response.status).toBe(403);
  });

  test("sign out ends the session", async () => {
    await signIn();
    expect((await call("/api/session", { method: "DELETE" })).status).toBe(200);
    expect((await call("/api/me")).status).toBe(401);
    await signIn();
  });
});

// identities: the mock's Identities API and /api/me/password (the routes identities.js calls).
describe("identities (mock)", () => {
  beforeAll(signIn);

  test("GET /api/identities needs the header and lists every identity without a secret", async () => {
    expect((await call("/api/identities")).status).toBe(403);
    const { status, data } = await call("/api/identities", { csrf: true });
    expect(status).toBe(200);
    for (const row of data.identities) {
      expect(Object.keys(row).sort()).toEqual(["deletable", "delete_blocker", "has_password", "id", "label", "last_seen_at", "online",
        "open_tickets", "password_changed_at", "revoked_at", "role", "source", "state"]);
    }
    const byId = new Map(data.identities.map((row: Json) => [row.id, row]));
    expect(byId.get(ADMIN)).toMatchObject({ role: "admin", state: "live", has_password: true, deletable: false, delete_blocker: "Revoke it first" });
    expect(byId.get("master")).toMatchObject({ role: "coordinator", source: "file", deletable: false });
    expect(byId.get("old-runner")).toMatchObject({ role: "worker", state: "revoked", deletable: true, delete_blocker: null });
    expect(byId.get("ex-coord")).toMatchObject({ state: "revoked", deletable: false, delete_blocker: "has events" });
  });

  test("delete: a revoked identity without history goes with the typed ID; the rest are refused as by the broker", async () => {
    const del = (id: string, confirm: unknown) => call(`/api/identities/${id}/delete`, { method: "POST", body: { confirm } });
    expect((await del("ex-coord", "ex-coord")).status).toBe(409);
    expect((await del("master", "master")).status).toBe(409);
    expect((await del("nobody", "nobody")).status).toBe(404);
    expect((await del("old-runner", "OLD-RUNNER")).status).toBe(400);
    expect((await del("old-runner", "old-runner")).status).toBe(200);
    const { data } = await call("/api/identities", { csrf: true });
    expect(data.identities.map((row: Json) => row.id)).not.toContain("old-runner");
  });

  test("create, rotate, set a password, revoke; the refusals", async () => {
    const created = await call("/api/identities", { method: "POST", body: { id: "mock-coord", role: "coordinator", label: "Mock" } });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(created.data).toEqual({ id: "mock-coord", token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await call("/api/identities", { method: "POST", body: { id: "MOCK-coord", role: "worker" } })).status).toBe(409);
    expect((await call("/api/identities", { method: "POST", body: { id: "w-pass", role: "worker", password: "x".repeat(8) } })).status).toBe(400);
    const rotated = await call("/api/identities/mock-coord/rotate", { method: "POST" });
    expect(rotated.data.token).not.toBe(created.data.token);
    expect((await call("/api/identities/master/rotate", { method: "POST" })).status).toBe(409);
    expect((await call("/api/identities/mock-coord/password", { method: "POST", body: { new: "short" } })).status).toBe(400);
    expect((await call("/api/identities/mock-coord/password", { method: "POST", body: { new: "a long enough password" } })).status).toBe(200);
    expect((await call("/api/identities/worker1/password", { method: "POST", body: { new: "a long enough password" } })).status).toBe(400);
    expect((await call("/api/identities/mock-coord/revoke", { method: "POST", body: { confirm: "MOCK-COORD" } })).status).toBe(400);
    expect((await call("/api/identities/mock-coord/revoke", { method: "POST", body: { confirm: "mock-coord" } })).status).toBe(200);
    expect((await call("/api/identities/master/revoke", { method: "POST", body: { confirm: "master" } })).status).toBe(409);
    const row = (await call("/api/identities", { csrf: true })).data.identities.find((r: Json) => r.id === "mock-coord");
    expect(row).toMatchObject({ state: "revoked", has_password: false });
  });

  test("POST /api/me/password: a wrong current password is a 401 that keeps the session; a change keeps it too", async () => {
    const wrong = await call("/api/me/password", { method: "POST", body: { old: "not my password", new: "another long password" } });
    expect(wrong.status).toBe(401);
    expect((await call("/api/me")).status).toBe(200);
    try {
      expect((await call("/api/me/password", { method: "POST", body: { old: PASSWORD, new: "another long password" } })).status).toBe(200);
      expect((await call("/api/me")).status).toBe(200);
    } finally {
      // Later tests sign in with PASSWORD: restore it whatever happened above (a no-op 401 if it never changed).
      await call("/api/me/password", { method: "POST", body: { old: "another long password", new: PASSWORD } });
    }
    expect((await call("/api/session", { method: "POST", body: { id: ADMIN.toUpperCase(), password: PASSWORD }, auth: false })).status).toBe(200);
  });
});

describe("API", () => {
  beforeAll(signIn);

  test("GET /api/overview", async () => {
    const { status, data } = await call("/api/overview");
    expect(status).toBe(200);
    expect(Object.keys(data.counts).sort()).toEqual(["awaiting_ack", "cancelled_today", "done_today", "failed_today", "queued", "running"]);
    for (const worker of data.workers) {
      // g10 admin: state ("online" | "stopped" | "offline") and stopped_at (ISO or null).
      expect(Object.keys(worker).sort()).toEqual(["account", "client", "current_ticket", "id", "last_seen", "leases", "model_config", "online", "queue_depth",
        "session", "state", "stopped_at", "usage", ...availabilityKeys].sort()); // g11 tiers: model_config
      expect(Object.keys(worker.model_config)).toEqual(["set_by", "sandbox", "sandbox_by"]); // g12 tiers: sandbox, sandbox_by
      expect([null, "master", "operator"]).toContain(worker.model_config.set_by);
      expect([null, "on", "off"]).toContain(worker.model_config.sandbox);
      expect([null, "flag", "env"]).toContain(worker.model_config.sandbox_by);
      expect(worker.state).toBe(worker.online ? "online" : worker.stopped_at ? "stopped" : "offline");
      expect(iso(worker.stopped_at) && (worker.stopped_at === null) === (worker.state !== "stopped")).toBe(true);
      expect(Array.isArray(worker.leases) && Number.isInteger(worker.queue_depth)).toBe(true);
      expectAvailability(worker);
      if (worker.session) expectSession(worker.session);
    }
    expect(data.workers.map((w: Json) => w.id)).not.toContain("master");
    expect(data.workers.find((w: Json) => w.id === "C").model_config)
      .toEqual({ set_by: "master", sandbox: "off", sandbox_by: "flag" }); // g11 tiers, g12 sandbox: the mock's fixture
    for (const item of data.attention) {
      expect(Object.keys(item).sort()).toEqual(["detail", "reason", "ticket_id", "worker"]);
      expect(["failed", "awaiting_ack", "long_running", "worker_offline"]).toContain(item.reason);
    }
    expect(new Set(data.attention.map((a: Json) => a.reason))).toEqual(new Set(["failed", "awaiting_ack", "long_running", "worker_offline"]));
    expect(data.throughput).toHaveLength(12);
    for (const row of data.throughput) {
      expect(Object.keys(row).sort()).toEqual(["done", "failed", "hour"]);
      expect(new Date(row.hour).getMinutes()).toBe(0);
    }
    // The last bucket is the current, partial hour.
    const current = new Date();
    current.setMinutes(0, 0, 0);
    expect(Date.parse(data.throughput[11].hour)).toBe(current.getTime());
    expect(Date.parse(data.throughput[11].hour) - Date.parse(data.throughput[0].hour)).toBe(11 * 3600_000);
  });

  test("token statistics and prices follow the amended money and grouping contract", async () => {
    expect((await call("/api/tokens", { auth: false })).status).toBe(401);
    expect((await call("/api/tokens?tz=Invalid/Zone")).status).toBe(400);
    expect((await call("/api/tokens?group=bad")).status).toBe(400);
    const read = (query: string) => call(`/api/tokens?${query}`);
    const all = (await read("range=all&group=actor&tz=America%2FLos_Angeles")).data;
    expect(all).toMatchObject({ range: "all", group: "actor", tz: "America/Los_Angeles" });
    expect(all.kpi.today).toBeLessThanOrEqual(all.kpi.d7);
    expect(all.kpi.d7).toBeLessThanOrEqual(all.kpi.d30);
    expect(all.kpi.spent_today).not.toBeNull();
    expect(all.kpi.api_equivalent_today).not.toBeNull();
    expect(all.rows.find((entry: Json) => entry.key === "master")).toMatchObject({ api_equivalent_usd: null });
    expect(all.rows.find((entry: Json) => entry.key === "worker1-codex")).toMatchObject({ spent_usd: null, api_equivalent_usd: null });
    const { input, cached_input, cache_creation, output, total, reasoning } = all.totals;
    expect(total).toBe(input + cached_input + cache_creation + output);
    expect(reasoning).toBeGreaterThan(0);
    expect("cost_usd" in all.totals).toBe(false);
    for (const range of ["24h", "7d", "30d", "all"]) {
      for (const group of ["actor", "account", "model", "ticket", "tier"]) { // g11 tiers: tier
        const { status, data } = await read(`range=${range}&group=${group}`);
        expect(status).toBe(200);
        expect(data).toMatchObject({ range, group, tz: "UTC" });
        if (group === "ticket" || group === "tier") expect(data.rows.some((row: Json) => row.key === null && row.label === "chat/idle")).toBe(true);
        if (group === "tier") for (const row of data.rows) expect([null, "S", "M", "L", "untiered"]).toContain(row.key);
      }
      const ctx = await read(`range=${range}&group=context`);
      expect(ctx.status).toBe(200);
      expect(ctx.data).toMatchObject({ range, group: "context", tz: "UTC" });
      for (const row of ctx.data.rows) {
        expect(Object.keys(row).sort()).toEqual(["api_calls", "avg_context_per_call", "granularity", "input_per_ticket", "key", "label", "per_call_note", "tickets"]);
      }
      for (const by of ["actor", "model"]) {
        const { data } = await read(`range=${range}&group=day&by=${by}&tz=America%2FLos_Angeles`);
        expect(data).toMatchObject({ by, tz: "America/Los_Angeles" });
        for (const row of data.rows) expect(row.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
    const spent = (await call("/api/tickets/usage-pricing-review")).data.ticket.tokens;
    expect(spent.spent_usd).toBeGreaterThan(0);
    expect(spent.api_equivalent_usd).toBeNull();
    const estimate = (await call("/api/tickets/ssl-renew")).data.ticket.tokens;
    expect(estimate.api_equivalent_usd).toBeGreaterThan(0);
    expect(estimate.spent_usd).toBeNull();

    const priceView = (await call("/api/token-prices")).data;
    expect(priceView.updated_at).toBeString();
    const prices = priceView.prices;
    expect(prices.map((row: Json) => row.model)).toContain("gemini-4-neon");
    expect(prices.find((row: Json) => row.model === "claude-haiku-5-5")).toMatchObject({
      cache_read: 0.01, cache_write: null, cache_write_1h: null, long_context: { threshold_tokens: 100000, input: 0.5, output: 2.5, cache_read: 0.05 },
    });
    const put = (prices: Json[], csrf = true) => call("/api/token-prices", { method: "PUT", body: { prices }, csrf });
    expect((await put(prices, false)).status).toBe(403);
    expect((await put([prices[0], prices[0]])).status).toBe(400);
    try {
      const changed = prices.map((row: Json) => row.model === "claude-sonnet-5-5" ? { ...row, input: row.input + 1 } : row);
      const saved = await put(changed);
      expect(saved.status).toBe(200);
      expect(saved.data).toEqual((await call("/api/token-prices")).data);
      const current = (await read("range=all&group=actor&tz=America%2FLos_Angeles")).data.totals;
      expect(current.spent_usd).toBe(all.totals.spent_usd);
      expect(current.api_equivalent_usd).toBeGreaterThan(all.totals.api_equivalent_usd);
    } finally {
      await put(prices);
    }
  });

  test("GET /api/tickets filters and pages newest first", async () => {
    const all = await call("/api/tickets?limit=5");
    expect(typeof all.data.now).toBe("number");
    expect(all.data.tickets).toHaveLength(5);
    all.data.tickets.forEach(expectTicket);
    const seqs = all.data.tickets.map((t: Json) => t.seq);
    expect(seqs).toEqual([...seqs].sort((a: number, b: number) => b - a));
    expect(all.data.next_before_seq).toBe(seqs.at(-1));
    const older = await call(`/api/tickets?limit=5&before_seq=${all.data.next_before_seq}`);
    expect(older.data.tickets[0].seq).toBeLessThan(seqs.at(-1));
    const awaiting = (await call("/api/tickets?status=awaiting_ack")).data.tickets;
    expect(awaiting.length).toBeGreaterThan(0);
    for (const t of awaiting) { expect(["done", "failed"]).toContain(t.status); expect(t.acknowledged).toBe(0); }
    for (const t of (await call("/api/tickets?worker=B&status=running")).data.tickets) expect([t.worker, t.status]).toEqual(["B", "running"]);
    const search = (await call("/api/tickets?q=DASHBOARD")).data;
    expect(search.tickets.map((t: Json) => t.id)).toContain("dashboard-ui");
    expect(search.next_before_seq).toBeNull();
    expect((await call("/api/tickets?limit=500")).data.tickets.length).toBeLessThanOrEqual(200);
    expect((await call("/api/tickets?status=bogus")).status).toBe(400);
  });

  test("GET /api/tickets/:id", async () => {
    const { data } = await call("/api/tickets/dashboard-ui");
    expectTicket(data.ticket);
    expect(data.ticket.lease).toMatchObject({ active: true, paths: ["dashboard/**"], released_at: null, reason: null });
    expect(data.events.map((e: Json) => e.kind)).toEqual(expect.arrayContaining(["assigned", "claimed"]));
    data.events.forEach(expectEvent);
    data.messages.forEach(expectMessage);
    expect(data.messages.every((m: Json) => m.ticket_id === "dashboard-ui")).toBe(true);
    const legacy = (await call("/api/tickets/legacy-import")).data.ticket;
    expect(legacy.created_at).toBeNull();
    expect((await call("/api/tickets/nope")).status).toBe(404);
  });

  test("POST /api/tickets and POST /api/tickets/:id/ack", async () => {
    const created = await call("/api/tickets", { method: "POST", body: { id: "ui-test-1", worker: "C", body: "Check the UI" } });
    expect(created.status).toBe(200);
    expectTicket(created.data);
    expect(created.data).toMatchObject({ id: "ui-test-1", worker: "C", status: "queued", acknowledged: 0 });
    const again = await call("/api/tickets", { method: "POST", body: { id: "ui-test-1", worker: "C", body: "Check the UI" } });
    expect(again.data.seq).toBe(created.data.seq);
    expect((await call("/api/tickets", { method: "POST", body: { id: "ui-test-1", worker: "B", body: "Other" } })).status).toBe(409);
    expect((await call("/api/tickets", { method: "POST", body: { id: "ui-test-2", worker: "nobody", body: "x" } })).status).toBe(400);
    expect((await call("/api/tickets", { method: "POST", body: { id: "-bad", worker: "C", body: "x" } })).status).toBe(400);
    expect((await call("/api/tickets/ui-test-1/ack", { method: "POST" })).status).toBe(409);
    const target = (await call("/api/tickets?status=awaiting_ack&limit=1")).data.tickets[0];
    const acked = await call(`/api/tickets/${target.id}/ack`, { method: "POST" });
    expectTicket(acked.data);
    expect(acked.data.acknowledged).toBe(1);
    expect(iso(acked.data.acked_at) && acked.data.acked_at !== null).toBe(true);
  });

  test("g11 tiers: POST /api/tickets takes tier, model and effort; the effective values are set at claim", async () => {
    const post = (body: object) => call("/api/tickets", { method: "POST", body: { body: "Tier check", ...body } });
    const plain = await post({ id: "tier-none", worker: "worker1" });
    expect(plain.data).toMatchObject({ tier: null, model: null, effort: null, model_source: null });
    const tiered = await post({ id: "tier-s", worker: "worker1", tier: "S" });
    expectTicket(tiered.data);
    expect(tiered.data).toMatchObject({ tier: "S", model: null, effort: null, model_source: null });
    expect((await post({ id: "tier-explicit", worker: "B", tier: "L", model: "gpt-5.4", effort: "low" })).status).toBe(200);
    // 400 {error}: a bad tier, an unknown model or effort, an effort the model lacks.
    for (const [body, error] of [
      [{ worker: "C", tier: "XL" }, "tier must be S, M or L"],
      [{ worker: "C", model: "claude-nope" }, "unknown model claude-nope for C"],
      [{ worker: "C", effort: "turbo" }, "unknown effort turbo for claude"],
      [{ worker: "B", effort: "xhigh" }, "unknown effort for gpt-5.4: xhigh"],
      [{ worker: "B", tier: "S", effort: "max" }, "unknown effort for gpt-5.5-sol: max"],
    ] as const) {
      const response = await post({ id: "tier-bad", ...body });
      expect(response.status).toBe(400);
      expect(response.data).toEqual({ error });
    }
    expect((await call("/api/tickets/tier-bad")).status).toBe(404);
    // g12: sol-latest as the broker: it resolves against the worker's report; a 400 when that lists no
    // gpt-N-sol (worker1-codex), fine for B (gpt-5.5-sol) and for a worker without a report (review-4).
    const noSol = await post({ id: "tier-sol-none", worker: "worker1-codex", model: "sol-latest" });
    expect(noSol.status).toBe(400);
    expect(noSol.data).toEqual({ error: "unknown model sol-latest for worker1-codex" });
    expect((await post({ id: "tier-sol-none", worker: "worker1-codex", model: "sol-latest", effort: "high" })).status).toBe(400);
    expect((await call("/api/tickets/tier-sol-none")).status).toBe(404);
    expect((await post({ id: "tier-sol-b", worker: "B", tier: "M", model: "sol-latest", effort: "high" })).status).toBe(200);
    expect((await post({ id: "tier-sol-b-low", worker: "B", model: "sol-latest", effort: "minimal" })).status).toBe(200);
    expect((await post({ id: "tier-sol-r4", worker: "review-4", model: "sol-latest" })).status).toBe(200);
    // Fixtures that were claimed carry the effective values: from the tier, or explicit.
    const ssl = (await call("/api/tickets/ssl-renew")).data.ticket;
    expect(ssl).toMatchObject({ tier: "M", model: "claude-opus-5-5", effort: "medium", model_source: "tier" });
    const dashboardUi = (await call("/api/tickets/dashboard-ui")).data.ticket;
    expect(dashboardUi).toMatchObject({ tier: "L", model: "gpt-5.5-sol", effort: "high", model_source: "tier" });
    expect((await call("/api/tickets/pg-migrate")).data.ticket).toMatchObject({ model: "opus", effort: "high", model_source: "explicit" });
  });

  test("g11 tiers: GET and PUT /api/model-tiers ({mapping}, 400 {error, field}, model_tiers_set)", async () => {
    expect((await call("/api/model-tiers", { auth: false })).status).toBe(401);
    expect((await call("/api/model-tiers", { method: "PUT", csrf: false, body: {} })).status).toBe(403);
    const initial = (await call("/api/model-tiers")).data;
    expect(Object.keys(initial)).toEqual(["mapping"]);
    expect(Object.keys(initial.mapping).sort()).toEqual(["agy", "claude", "codex"]);
    for (const kind of ["claude", "codex"]) {
      expect(Object.keys(initial.mapping[kind]).sort()).toEqual(["L", "M", "S"]);
      for (const entry of Object.values(initial.mapping[kind]) as Json[]) expect(Object.keys(entry).sort()).toEqual(["effort", "model"]);
    }
    expect(initial.mapping.claude.S).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
    const put = (mapping: unknown) => call("/api/model-tiers", { method: "PUT", body: { mapping } });
    for (const [mapping, field] of [
      [{ codex: { S: { model: "sol-latest", effort: "xhigh" } } }, "codex.S.effort"],
      [{ codex: { M: { model: "sol-latest", effort: "max" } } }, "codex.M.effort"],
      [{ claude: { L: { model: "", effort: "high" } } }, "claude.L.model"],
      [{ claude: { XL: { model: "x", effort: "high" } } }, "claude.XL"],
      [{ gemini: {} }, "gemini"],
      [{ agy: { L: { model: "claude-opus-5-5", effort: "xhigh" } } }, "agy.L.effort"],
    ] as const) {
      const response = await put(mapping);
      expect(response.status).toBe(400);
      expect(response.data.field).toBe(field);
      expect(typeof response.data.error).toBe("string");
    }
    const mapping = structuredClone(initial.mapping);
    mapping.claude.S = { model: "claude-haiku-5-5", effort: "low" };
    mapping.codex.L = { model: "terra-latest", effort: "high" };
    const saved = await put(mapping);
    expect(saved.status).toBe(200);
    expect(saved.data).toEqual({ mapping });
    expect((await call("/api/model-tiers")).data).toEqual({ mapping });
    const event = (await call("/api/events?kind=model_tiers_set&limit=1")).data.events[0];
    expect(event).toMatchObject({ kind: "model_tiers_set", actor: "operator", ticket_id: null, data: { mapping, by: "operator" } });
    // A body without agy (a dashboard loaded before Goal 18) keeps the stored agy rows, not the defaults.
    const agy = { ...initial.mapping.agy, M: { model: "claude-sonnet-5-5", effort: "high" } };
    expect((await put({ ...initial.mapping, agy })).status).toBe(200);
    expect((await put({ claude: initial.mapping.claude, codex: initial.mapping.codex })).data.mapping.agy).toEqual(agy);
    expect((await put(initial.mapping)).status).toBe(200);
  });

  test("POST /api/tickets rejects unavailable workers unless explicitly forced", async () => {
    const overview = (await call("/api/overview")).data;
    for (const [worker, kind] of [["credits-5", "credits"], ["quota-6", "quota"], ["docs-3", "offline"]]) {
      const entry = overview.workers.find((w: Json) => w.id === worker);
      expect(entry).toMatchObject({ available: false, kind });
      if (kind === "quota") {
        const until = Date.parse(entry.until) - Date.now();
        expect(until).toBeGreaterThan(110 * 60_000);
        expect(until).toBeLessThanOrEqual(120 * 60_000);
      }
      const body = { id: `availability-${kind}`, worker, body: "Check assignment" };
      const rejected = await call("/api/tickets", { method: "POST", body });
      expect(rejected.status).toBe(409);
      expect(rejected.data).toEqual({ error: `worker unavailable: ${entry.reason}` });
      expect((await call("/api/tickets", { method: "POST", body: { ...body, force: "true" } })).status).not.toBe(200);
      expect((await call(`/api/tickets/${body.id}`)).status).toBe(404);
      const forced = await call("/api/tickets", { method: "POST", body: { ...body, force: true } });
      expect(forced.status).toBe(200);
      expect(forced.data).toMatchObject({ id: body.id, worker, status: "queued" });
    }
    expect(overview.workers.find((w: Json) => w.id === "fable-7"))
      .toMatchObject({ available: true, kind: "ok", warnings: [expect.stringMatching(/Fable.*100%/)] });
    expect((await call("/api/tickets", { method: "POST",
      body: { id: "availability-fable", worker: "fable-7", body: "Warnings allow assignment" } })).status).toBe(200);
  });

  test("GET /api/events filters and pages newest first", async () => {
    const page = await call("/api/events?limit=3");
    expect(page.data.events).toHaveLength(3);
    page.data.events.forEach(expectEvent);
    const ids = page.data.events.map((e: Json) => e.id);
    expect(ids).toEqual([...ids].sort((a: number, b: number) => b - a));
    expect(page.data.next_before_id).toBe(ids.at(-1));
    for (const e of (await call("/api/events?kind=assigned&actor=master&limit=200")).data.events) expect([e.kind, e.actor]).toEqual(["assigned", "master"]);
    for (const e of (await call("/api/events?ticket_id=dashboard-ui")).data.events) expect(e.ticket_id).toBe("dashboard-ui");
  });

  test("model config covers configured, unsupported, offline and Gemini workers", async () => {
    const getRows = async () => (await call("/api/model-config")).data;
    const row = (rows: Json[], actor: string) => rows.find(entry => entry.actor === actor);
    const update = (actor: string, body: object) => call(`/api/workers/${actor}/model-config`, { method: "PUT", body });
    expect((await call("/api/model-config", { auth: false })).status).toBe(401);
    expect((await call("/api/workers/B/model-config", { method: "PUT", csrf: false, body: {} })).status).toBe(403);
    const initial = await getRows();
    const master = row(initial, "master");
    expect(master).toMatchObject({ desired: null, reported: { current: { model: "opus", effort: "high" } } });
    expect(row(initial, "B")).toMatchObject({ status: "in_sync", reported: { applies: "next_turn" } });
    expect(row(initial, "review-4")).toMatchObject({ status: "unsupported", reported: null });
    expect(row(initial, "docs-3")).toMatchObject({ status: "offline", reported: { applies: "restart" } });
    expect(row(initial, "worker1-gemini")).toMatchObject({ kind: "gemini", status: "in_sync", reported: { applies: "live" } });
    const noReport = await update("review-4", { model: "gpt-5.4", effort: "high" });
    expect(noReport.status).toBe(409);
    expect(noReport.data.error).toBe("worker has not reported its models");
    expect((await update("B", { model: "unknown", effort: null })).status).toBe(400);
    expect((await update("worker1-gemini", { model: "gemini-2.5-flash", effort: "high" })).status).toBe(400);
    expect((await update("docs-3", { model: "opus", effort: "high" })).status).toBe(200);
    expect((await update("B", { model: "gpt-5.3-codex", effort: "minimal" })).status).toBe(200);
    expect((await update("C", { model: "opus", effort: "high" })).status).toBe(200);
    expect((await update("worker1-gemini", { model: "gemini-2.5-flash", effort: null })).status).toBe(200);
    const waiting = await getRows();
    expect(row(waiting, "B")).toMatchObject({ status: "pending", desired: { model: "gpt-5.3-codex", effort: "minimal" },
      reported: { current: { model: "gpt-5.4" }, applied_request_id: null } });
    expect(row(waiting, "docs-3")).toMatchObject({ status: "offline", desired: { model: "opus" } });
    const applied = await waitFor(async () => {
      const rows = await getRows();
      return !rows.some((item: Json) => item.status === "pending") && rows;
    }, "model changes to apply", { timeoutMs: 4500, intervalMs: 100 });
    expect(row(applied, "B")).toMatchObject({ status: "in_sync", reported: { current: { model: "gpt-5.3-codex", effort: "minimal" },
      applied_request_id: expect.any(String) } });
    expect(row(applied, "C")).toMatchObject({ status: "restart" });
    expect(row(applied, "worker1-gemini")).toMatchObject({ status: "in_sync", reported: { current: { model: "gemini-2.5-flash" } } });
    expect(row(applied, "master")).toEqual(master);
    const events = (await call("/api/events?kind=model_config_set")).data.events;
    expect(events.find((event: Json) => event.data.actor === "B")).toMatchObject({
      kind: "model_config_set", data: { actor: "B", model: "gpt-5.3-codex", effort: "minimal", by: "operator" },
    });
  }, 6000);

  test("GET /api/conversations and GET /api/messages", async () => {
    const conversations = (await call("/api/conversations")).data;
    expect(conversations.map((c: Json) => c.peer)).toEqual(["master", "worker1", "worker2", "worker1-codex", "worker2-codex", "master-codex", "worker1-gemini", "B", "C", "docs-3", "review-4", "credits-5", "quota-6", "fable-7"]);
    for (const c of conversations) {
      expect(Object.keys(c).sort()).toEqual(["account", "client", "last", "last_seen", "online", "peer", "usage"]);
      expect(iso(c.last_seen)).toBe(true);
      if (c.last) expectMessage(c.last);
    }
    // A works through /mcp (seen 2 minutes ago): active, with client "mcp", and its pin says so.
    expect(conversations[0]).toMatchObject({ peer: "master", online: true, client: "mcp" });
    expect((await call("/api/sessions")).data.find((p: Json) => p.actor === "master")).toMatchObject({ kind: "mcp", online: true,
      session_id_short: "mcp:static" });
    expect((await call("/api/overview")).data.workers.find((w: Json) => w.id === "master-codex"))
      .toMatchObject({ online: true, client: "codex-worker", account: "master@example.com" });
    // Accounts: what each watcher reported, null when unknown, the same on every endpoint.
    expect(conversations.find((c: Json) => c.peer === "C").account).toBe("owner@example.com");
    expect(conversations.find((c: Json) => c.peer === "master").account).toBeNull();
    expect((await call("/api/sessions")).data.find((p: Json) => p.actor === "B").account).toBe("builds@example.com");
    const first = (await call("/api/messages?peer=master&limit=2")).data;
    expect(first.messages).toHaveLength(2);
    first.messages.forEach(expectMessage);
    expect(first.messages[0].id).toBeLessThan(first.messages[1].id);
    expect(first.next_before_id).toBe(first.messages[0].id);
    const older = (await call(`/api/messages?peer=master&limit=2&before_id=${first.next_before_id}`)).data;
    expect(older.messages.at(-1).id).toBeLessThan(first.messages[0].id);
    const pending = (await call("/api/messages?peer=docs-3")).data.messages;
    expect(pending.some((m: Json) => m.delivered_at === null)).toBe(true);
    expect((await call("/api/messages?peer=nobody")).status).toBe(400);
  });

  test("POST /api/messages stores the message and a note to the coordinator", async () => {
    const { data } = await call("/api/messages", { method: "POST", body: { peer: "C", body: "Please hurry", ticket_id: "ssl-renew" } });
    expectMessage(data.message);
    expect(data.message).toMatchObject({ peer: "C", sender: "operator", kind: "chat", body: "Please hurry", ticket_id: "ssl-renew" });
    expectMessage(data.note);
    expect(data.note).toMatchObject({ peer: "master", kind: "note", body: "Operator messaged C on ssl-renew: Please hurry" });
    const toCoordinator = (await call("/api/messages", { method: "POST", body: { peer: "master", body: "Hello" } })).data;
    expect(toCoordinator.note).toBeNull();
    const offline = (await call("/api/messages", { method: "POST", body: { peer: "docs-3", body: "Later" } })).data;
    expect(offline.message.delivered_at).toBeNull();
    expect((await call("/api/messages", { method: "POST", body: { peer: "C", body: "" } })).status).toBe(400);
    expect((await call("/api/messages", { method: "POST", body: { peer: "C", body: "x".repeat(12001) } })).status).toBe(400);
  });

  test("POST /api/workers/:id/stop", async () => {
    expect((await call("/api/workers/B/stop", { method: "POST", body: { ticket_id: "ssl-renew" } })).status).toBe(409);
    expect((await call("/api/workers/B/stop", { method: "POST", body: { ticket_id: "dashboard-ui" } })).data)
      .toEqual({ ok: true, delivered: "stop" });
    expect((await call("/api/workers/C/stop", { method: "POST", body: { ticket_id: "ssl-renew" } })).data)
      .toEqual({ ok: true, delivered: "message" });
    const asked = (await call("/api/messages?peer=C")).data.messages.at(-1);
    expect(asked.body).toBe("Operator asks you to stop work on ssl-renew");
    expect((await call("/api/events?kind=stop")).data.events.length).toBe(2);
  });

  test("GET /api/accounts and GET /api/usage/history", async () => {
    const accounts = (await call("/api/accounts")).data;
    for (const row of accounts) {
      expect(Object.keys(row).sort()).toEqual(["account", "actors", "observed_at", "usage", ...availabilityKeys].sort());
      expectAvailability(row);
      if (row.usage) expectUsage(row.usage);
    }
    expect(accounts.find((a: Json) => a.account === "credits@example.com")).toMatchObject({ available: false, kind: "credits" });
    expect(accounts.find((a: Json) => a.account === "quota@example.com")).toMatchObject({ available: false, kind: "quota" });
    expect(accounts.find((a: Json) => a.account === "owner@example.com"))
      .toMatchObject({ available: true, warnings: [expect.stringMatching(/Fable.*100%/)] });
    // Deduplicated: B and review-4 share one account; A has none but reported, so it gets its own row, last.
    expect(accounts.find((a: Json) => a.account === "builds@example.com")).toMatchObject({ actors: ["B", "review-4"] });
    expect(accounts.at(-1)).toMatchObject({ account: null, actors: ["master"] });
    expect(new Set(accounts.map((a: Json) => a.account)).size).toBe(accounts.length);
    expect(accounts.map((a: Json) => a.usage.windows.length).sort()).toEqual([0, 2, 2, 2, 3, 3, 4]);
    const agy = accounts.find((a: Json) => a.usage.source === "gemini");
    expect(agy.usage.windows.filter((window: Json) => window.limiting === false)).toHaveLength(2);
    const history = (await call("/api/usage/history?account=builds%40example.com&limit=5")).data;
    expect(history.samples).toHaveLength(5);
    for (const s of history.samples) expect(Object.keys(s).sort()).toEqual(["account", "actor", "data", "id", "observed_at"]);
    const times = history.samples.map((s: Json) => s.observed_at);
    expect(times).toEqual([...times].sort());
    expect(history.next_since).toBe(times.at(-1));
    expect((await call("/api/usage/history?since=nope")).status).toBe(400);
  });

  test("POST /api/usage/refresh waits for reports, updates usage and enforces the shared limit", async () => {
    const path = "/api/usage/refresh";
    expect((await call(path, { method: "POST", auth: false })).status).toBe(401);
    expect((await call(path, { method: "POST", csrf: false })).status).toBe(403);
    const account = async () => (await call("/api/accounts")).data.find((a: Json) => a.account === "builds@example.com");
    const previous = await account();
    const started = Date.now();
    const refreshed = await call(path, { method: "POST" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(refreshed.status).toBe(200);
    const { requested, reported, pending } = refreshed.data;
    expect(requested).toBe(reported + pending.length);
    expect(reported).toBeGreaterThan(0);
    expect(pending).toContain("C");
    const fresh = await account();
    expect(Date.parse(fresh.observed_at)).toBeGreaterThan(Date.parse(previous.observed_at));
    expect(fresh.usage.windows[0].used_percent).not.toBe(previous.usage.windows[0].used_percent);
    const overview = (await call("/api/overview")).data;
    expect(overview.workers.find((worker: Json) => worker.id === "B").usage.observed_at).toBe(fresh.observed_at);
    const limited = await call(path, { method: "POST" });
    expect(limited.status).toBe(429);
    expect(limited.data.error).toBe("usage refresh limited");
    expect(limited.data.retry_after).toBeGreaterThan(0);
    expect(limited.data.retry_after).toBeLessThanOrEqual(10);
  });

  test("GET /api/sessions and POST /api/actors/:id/reset-session", async () => {
    const sessions = (await call("/api/sessions")).data;
    expect(sessions.map((s: Json) => s.actor)).toContain("master");
    sessions.forEach(expectSession);
    expect((await call("/api/actors/review-4/reset-session", { method: "POST" })).data)
      .toEqual({ ok: true, actor: "review-4", failed_tickets: [] });
    expect((await call("/api/sessions")).data.map((s: Json) => s.actor)).not.toContain("review-4");
    const worker = (await call("/api/overview")).data.workers.find((w: Json) => w.id === "review-4");
    expect(worker).toMatchObject({ online: false, session: null });
    expect((await call("/api/events?kind=session_reset")).data.events[0].data)
      .toMatchObject({ actor: "review-4", failed_tickets: [] });
    // B runs dashboard-ui: the reset fails it like a normal finish, and B's queued work stays queued.
    const queuedBefore = (await call("/api/tickets?worker=B&status=queued")).data.tickets.map((t: Json) => t.id);
    const reset = (await call("/api/actors/B/reset-session", { method: "POST" })).data;
    expect(reset).toEqual({ ok: true, actor: "B", failed_tickets: ["dashboard-ui"] });
    const failed = (await call("/api/tickets/dashboard-ui")).data;
    expect(failed.ticket).toMatchObject({ status: "failed", acknowledged: 0,
      result: "Session reset by operator: the session that claimed this ticket was replaced. Inspect the workspace before retrying." });
    expect(failed.events.at(-1)).toMatchObject({ kind: "finished", actor: "operator", data: { status: "failed" } });
    expect((await call("/api/tickets?worker=B&status=queued")).data.tickets.map((t: Json) => t.id)).toEqual(queuedBefore);
    expect((await call("/api/events?kind=session_reset")).data.events[0].data).toMatchObject({ actor: "B", failed_tickets: ["dashboard-ui"] });
    expect((await call("/api/actors/nobody/reset-session", { method: "POST" })).status).toBe(404);
  });

  test("notifications mock implements token, pairing, recipients, settings, test and delivery log", async () => {
    const base = "/api/notifications";
    const secret = "123456:TEST";
    expect((await call(base, { auth: false })).status).toBe(401);
    expect((await call(base + "/pairing", { method: "POST" })).status).toBe(409);
    expect((await call(base + "/token", { method: "PUT", body: { token: secret }, csrf: false })).status).toBe(403);
    expect((await call(base + "/token", { method: "PUT", body: { token: "invalid" } })).status).toBe(400);
    const saved = await call(base + "/token", { method: "PUT", body: { token: secret } });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ telegram: { configured: true, source: "dashboard", token_hint: "••••TEST", polling: true },
      recipients: [], pairing: null, settings: { cooldown_minutes: 30, max_per_minute: 20,
        severities: { error: true, warning: true, info: true } }, event_severities: { worker_offline: ["error", "info"] } });
    expect(JSON.stringify(saved.data)).not.toContain(secret);
    const first = await call(base + "/pairing", { method: "POST" });
    const replacement = await call(base + "/pairing", { method: "POST" });
    expect(first.status).toBe(200);
    expect(replacement.status).toBe(200);
    expect(first.data.url).not.toBe(replacement.data.url);
    expect(replacement.data.url).toMatch(/^https:\/\/t.me\/\w+\?start=/);
    expect(replacement.data.group_url).toMatch(/^https:\/\/t.me\/\w+\?startgroup=/);
    expect(iso(replacement.data.expires_at)).toBe(true);
    expect((await call(base)).data.pairing).toEqual(replacement.data);
    expect((await call(base + "/settings", { method: "PUT", body: { settings: { max_per_minute: 61 } } })).status).toBe(400);
    const normalized = await call(base + "/settings", { method: "PUT", body: { settings: { cooldown_minutes: 12 } } });
    expect(normalized.data).toMatchObject({ cooldown_minutes: 12, max_per_minute: 20, events: { long_running: { minutes: 60 } } });
    const view = await waitFor(async () => {
      const { data } = await call(base);
      return !data.pairing && data;
    }, "Telegram pairing to complete", { timeoutMs: 7000, intervalMs: 100 });
    expect(view.pairing).toBeNull();
    expect(view.recipients).toHaveLength(1);
    expect(view.recipients[0]).toMatchObject({ title: expect.any(String), source: "dashboard", added_at: expect.any(String) });
    expect(view.recipients[0].min_severity).toBe("info");
    const recipientPath = `${base}/recipients/${view.recipients[0].id}`;
    expect((await call(recipientPath, { method: "PUT", body: { min_severity: "bad" } })).status).toBe(400);
    expect((await call(`${base}/recipients/unknown`, { method: "PUT", body: { min_severity: "info" } })).status).toBe(404);
    expect((await call(recipientPath, { method: "PUT", body: { min_severity: "error" } })).data.min_severity).toBe("error");
    expect((await call(base + "/settings", { method: "PUT", body: { settings: { severities: { error: false, info: false } } } })).data.severities)
      .toEqual({ error: false, warning: true, info: false });
    expect((await call(base)).data.settings.cooldown_minutes).toBe(30);
    expect((await call(base + "/test", { method: "POST" })).data).toEqual({ sent: 0, failed: 0 });
    expect((await call(base + "/test", { method: "POST", body: { severity: "warning" } })).data).toEqual({ sent: 0, failed: 0 });
    expect((await call(base + "/test", { method: "POST", body: { severity: "bad" } })).status).toBe(400);
    expect((await call(base + "/test", { method: "POST", body: { severity: "error" } })).data).toEqual({ sent: 1, failed: 0 });
    const log = await call(base + "/log?limit=50");
    expect(log.data.length).toBeGreaterThan(1);
    expect(log.data[0]).toMatchObject({ event: "test", ok: true, attempts: 1, recipient_id: view.recipients[0].id, error: null });
    expect(JSON.stringify(log.data)).not.toContain(secret);
    expect((await call(`${base}/recipients/${view.recipients[0].id}`, { method: "DELETE" })).status).toBe(200);
    expect((await call(base)).data.recipients).toEqual([]);
    expect((await call(base + "/pairing", { method: "POST" })).status).toBe(200);
    expect((await call(base + "/token", { method: "DELETE" })).status).toBe(200);
    expect((await call(base)).data).toMatchObject({ telegram: { configured: false, source: null, token_hint: null },
      recipients: [], pairing: null });
  }, 10000);

  // g10 admin: the Goal 10 contract as the mock implements it (dashboard/tickets-admin.js calls these).
  test("POST /api/tickets/:id/reassign and /cancel: 200 ticket, 409 {error, conflicts?, suggestion?}, events, stopped workers", async () => {
    const admin: any = await import(join(dashboard, "tickets-admin.js"));
    const post = (path: string, body: unknown) => call(path, { method: "POST", body });
    const asError = (r: { status: number; data: Json }) => ({ status: r.status, message: r.data.error, data: r.data });
    // (c) The stopped worker in /api/overview.
    const workers = (await call("/api/overview")).data.workers;
    const stopped = workers.find((w: Json) => w.id === "worker2-codex");
    expect(stopped).toMatchObject({ online: false, state: "stopped", available: false });
    expect(Date.parse(stopped.stopped_at)).toBeLessThan(Date.now());
    expect(workers.find((w: Json) => w.id === "docs-3")).toMatchObject({ state: "offline", stopped_at: null });
    expect(workers.find((w: Json) => w.id === "worker1")).toMatchObject({ state: "online", stopped_at: null });
    expect(admin.reassignChoices(workers, "worker2-codex").find((c: Json) => c.id === "docs-3")).toEqual({ id: "docs-3", available: false, reason: "Offline" });
    // A lease conflict: the ticket's file is held by C, who is the follow-up suggestion.
    const leased = await post("/api/tickets/ingress-notes/reassign", { worker: "worker1" });
    expect(leased.status).toBe(409);
    expect(leased.data).toEqual({ error: "paths leased by C (ssl-renew)", suggestion: expect.stringMatching(/^assign to C as a follow-up \(it has [01] waiting\)$/),
      conflicts: [{ actor: "C", ticket: "ssl-renew", paths: ["deploy/ingress/**", "deploy/certs/staging.pem"], status: "running" }] });
    const conflict = admin.adminConflict(asError(leased));
    expect(conflict).toMatchObject({ unavailable: false, status: false, conflict: { holder: "C" } });
    expect(admin.reassignFollowUp(conflict.conflict, "worker1")).toBe("C");
    // An unavailable worker; the ticket's own worker; unknown worker and ticket; the CSRF header.
    const unavailable = await post("/api/tickets/ingress-notes/reassign", { worker: "credits-5" });
    expect([unavailable.status, unavailable.data]).toEqual([409, { error: "worker unavailable: Out of credits" }]);
    expect(admin.adminConflict(asError(unavailable))).toMatchObject({ unavailable: true, conflict: null, status: false });
    expect((await post("/api/tickets/ingress-notes/reassign", { worker: "worker2-codex" })).status).toBe(409);
    expect([(await post("/api/tickets/ingress-notes/reassign", { worker: "nobody" })).data, (await post("/api/tickets/missing/reassign", { worker: "master" })).status])
      .toEqual([{ error: "Unknown worker ID" }, 400]);
    expect((await post("/api/tickets/missing/reassign", { worker: "C" })).status).toBe(404);
    expect((await call("/api/tickets/ingress-notes/reassign", { method: "POST", body: { worker: "C" }, csrf: false })).status).toBe(403);
    // OK: to the holder, as suggested.
    const moved = await post("/api/tickets/ingress-notes/reassign", admin.reassignBody("C"));
    expect(moved.status).toBe(200);
    // As the broker (operate's result): the bare ticket; tickets-admin.js ticketOf also takes {ticket}.
    expectTicket(moved.data);
    expect(admin.ticketOf(moved.data)).toMatchObject({ id: "ingress-notes", worker: "C", status: "queued" });
    let events = (await call("/api/events?ticket_id=ingress-notes&kind=ticket_reassigned")).data.events;
    expect(events[0]).toMatchObject({ actor: "operator", data: { ticket: "ingress-notes", from: "worker2-codex", to: "C", forced: false } });
    expect(admin.ticketEventText(events[0])).toBe("operator reassigned ingress-notes from worker2-codex to C");
    // Forced onto a worker at its quota.
    const forced = await post("/api/tickets/docs-ops/reassign", admin.reassignBody("quota-6", true));
    expect([forced.status, forced.data.worker]).toEqual([200, "quota-6"]);
    events = (await call("/api/events?ticket_id=docs-ops&kind=ticket_reassigned")).data.events;
    expect(admin.ticketEventText(events[0])).toBe("operator reassigned docs-ops from docs-3 to quota-6 (forced)");
    // The availability override is audited as assign_forced, as the broker does.
    events = (await call("/api/events?ticket_id=docs-ops&kind=assign_forced")).data.events;
    expect(events[0].data).toMatchObject({ worker: "quota-6", by: "operator" });
    // Only a queued ticket: a running one keeps Stop.
    const { id: runningId } = (await call("/api/tickets?status=running")).data.tickets[0];
    const running = await post(`/api/tickets/${runningId}/reassign`, { worker: "worker1" });
    expect([running.status, running.data]).toEqual([409, { error: `ticket ${runningId} is running; use Stop for a running ticket` }]);
    expect(admin.adminConflict(asError(running))).toMatchObject({ status: true, unavailable: false });
    // Cancel: a reason of 1..500 characters; the ticket becomes "cancelled", its lease is released.
    for (const reason of [undefined, "", "   ", "x".repeat(501)]) expect((await post("/api/tickets/review-pr-44/cancel", { reason })).status).toBe(400);
    const cancelled = await post("/api/tickets/review-pr-44/cancel", admin.cancelBody("  Duplicate of review-pr-41 ").body);
    expect(cancelled.status).toBe(200);
    expectTicket(cancelled.data);
    // Cancelled counts as acknowledged, without a result.
    expect(cancelled.data).toMatchObject({ id: "review-pr-44", status: "cancelled", worker: "review-4", acknowledged: 1, result: null });
    expect(iso(cancelled.data.finished_at) && cancelled.data.finished_at !== null && cancelled.data.acked_at !== null).toBe(true);
    expect(admin.needsAck(cancelled.data)).toBe(false);
    expect((await call("/api/overview")).data.counts.cancelled_today).toBe(1);
    events = (await call("/api/events?ticket_id=review-pr-44&kind=ticket_cancelled")).data.events;
    expect(events[0].data).toEqual({ ticket: "review-pr-44", worker: "review-4", reason: "Duplicate of review-pr-41", by: "operator" });
    expect(admin.ticketEventText(events[0])).toBe("operator cancelled review-pr-44 (review-4): Duplicate of review-pr-41");
    expect((await call("/api/tickets/review-pr-44")).data.ticket.lease).toMatchObject({ active: false, reason: "cancelled" });
    events = (await call("/api/events?ticket_id=review-pr-44&kind=lease_released")).data.events;
    expect(events[0].data).toEqual({ ticket: "review-pr-44", worker: "review-4", reason: "cancelled" });
    expect((await call("/api/leases")).data.leases.map((l: Json) => l.ticket)).not.toContain("review-pr-44");
    const again = await post("/api/tickets/review-pr-44/cancel", { reason: "again" });
    expect([again.status, again.data]).toEqual([409, { error: "ticket review-pr-44 is cancelled; use Stop for a running ticket" }]);
    expect((await post("/api/tickets/review-pr-44/reassign", { worker: "C" })).status).toBe(409);
    // The status filter knows "cancelled".
    const list = (await call("/api/tickets?status=cancelled")).data.tickets;
    expect(list.map((t: Json) => [t.id, t.status])).toEqual([["review-pr-44", "cancelled"]]);
  });

  test("GET /api/stream sends messages, events and presence", async () => {
    const abort = new AbortController();
    const response = await fetch(base + "/api/stream", { headers: { cookie }, signal: abort.signal });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    let text = "";
    const seen = async (pattern: RegExp) => {
      const deadline = Date.now() + 5000;
      while (!pattern.test(text)) {
        if (Date.now() > deadline) throw new Error(`Stream did not show ${pattern}: ${text}`);
        const { value } = await reader.read();
        text += new TextDecoder().decode(value);
      }
    };
    await seen(/: connected/);
    await call("/api/messages", { method: "POST", body: { peer: "B", body: "Stream check" } });
    await seen(/event: message\ndata: .*"Stream check"/);
    await seen(/event: event\ndata: .*"kind":"message"/);
    await call("/api/actors/C/reset-session", { method: "POST" });
    await seen(/event: presence\ndata: .*"id":"C"/);
    const presence = JSON.parse(text.match(/event: presence\ndata: (.*)\n/)![1]);
    // As the broker's presence push (a Worker): availability, state and stopped_at, no leases or queue_depth.
    expect(Object.keys(presence).sort()).toEqual(["account", "client", "current_ticket", "id", "last_seen", "online", "session",
      "state", "stopped_at", "usage", ...availabilityKeys].sort());
    abort.abort();
  });
});

// Wiring review round 2, item 5: a message whose delivered_at write was retried streams (SSE) out
// of commit order. The dashboard keeps the newest message per conversation and its thread in id
// order, and a late copy of a known message only updates it.
describe("late message events", () => {
  const message = (id: number, extra: Record<string, unknown> = {}) =>
    ({ id, peer: "B", sender: "operator", kind: "chat", body: `m${id}`, ticket_id: null, at: `2026-12-04T10:00:0${id % 10}.000Z`, delivered_at: null, ...extra });

  test("logic.js: an older message never replaces the conversation's last one; a thread stays in id order", async () => {
    const logic = await import(join(dashboard, "logic.js"));
    expect(logic.newerMessage(null, message(5))).toBe(true);
    expect(logic.newerMessage(message(5), message(6))).toBe(true);
    expect(logic.newerMessage(message(6), message(5))).toBe(false);
    // The same message again (its delivered_at landed): it replaces the preview.
    expect(logic.newerMessage(message(6), message(6, { delivered_at: "2026-12-04T10:00:09.000Z" }))).toBe(true);
    const items: any[] = [message(1), message(3)];
    expect(logic.mergeMessage(items, message(4))).toBe("added");
    expect(logic.mergeMessage(items, message(2))).toBe("added");
    expect(items.map((m: any) => m.id)).toEqual([1, 2, 3, 4]);
    expect(logic.mergeMessage(items, message(3, { delivered_at: "2026-12-04T10:00:09.000Z" }))).toBe("updated");
    expect(items.map((m: any) => m.id)).toEqual([1, 2, 3, 4]);
    expect((items[2] as any).delivered_at).toBe("2026-12-04T10:00:09.000Z");
  });

  test("app.js: onMessage applies a late event through newerMessage and mergeMessage", () => {
    const app = readFileSync(join(dashboard, "app.js"), "utf8");
    const start = app.indexOf("function onMessage(message) {");
    const body = app.slice(start, app.indexOf("\n}\n", start));
    expect(body).toContain("mergeMessage(thread.items, message)");
    expect(body).toContain("newerMessage(conversation.last, message)");
    expect(body).not.toContain("if (conversation) conversation.last = message;");
    expect(body).not.toContain("thread.items.push(message)");
  });

  test("app.js in a stub page: a late older message keeps the newer preview and is placed in order", async () => {
    // onMessage and what it touches, evaluated from app.js with stubbed rendering.
    const app = readFileSync(join(dashboard, "app.js"), "utf8");
    const start = app.indexOf("function onMessage(message) {");
    const source = app.slice(start, app.indexOf("\n}\n", start) + 2);
    const logic = await import(join(dashboard, "logic.js"));
    const state: any = { view: "overview", chat: { peer: null, threads: new Map([["B", { items: [message(1), message(3)] }]]), unread: {} },
      conversations: [{ peer: "B", last: message(3) }], tickets: { selected: null } };
    const onMessage = new Function("state", "markUpdated", "markRead", "renderUnread", "renderChat", "loadDetail", "fail", "document",
      "newerMessage", "mergeMessage", `${source}; return onMessage;`)(state, () => {}, () => {}, () => {}, () => {},
      async () => {}, () => {}, { visibilityState: "visible" }, logic.newerMessage, logic.mergeMessage);
    onMessage(message(2, { delivered_at: "2026-12-04T10:00:09.000Z" }));
    expect(state.conversations[0].last.id).toBe(3);
    expect(state.chat.threads.get("B").items.map((m: any) => m.id)).toEqual([1, 2, 3]);
    onMessage(message(3, { delivered_at: "2026-12-04T10:00:09.000Z" }));
    expect(state.conversations[0].last.delivered_at).toBe("2026-12-04T10:00:09.000Z");
    expect(state.chat.threads.get("B").items.find((m: any) => m.id === 3).delivered_at).toBe("2026-12-04T10:00:09.000Z");
    onMessage(message(4));
    expect(state.conversations[0].last.id).toBe(4);
  });
});
