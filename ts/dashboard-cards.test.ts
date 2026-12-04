// Worker cards line up section by section: every card renders the same ordered sections (an absent
// one as an empty element), and from 720 px the cards grid owns the row tracks through CSS subgrid.
// app.js has DOM side effects at load, so this test evaluates the card's own functions from its
// source against a small fake DOM, with the real logic.js helpers.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dashboard = join(import.meta.dir, "..", "dashboard");
const app = readFileSync(join(dashboard, "app.js"), "utf8");
const css = readFileSync(join(dashboard, "app.css"), "utf8");

// ------------------------------------------------------------------ a small fake DOM

class FakeNode {
  parentNode: FakeElement | null = null;
}

class FakeText extends FakeNode {
  constructor(public data: string) { super(); }
  get textContent() { return this.data; }
}

class FakeElement extends FakeNode {
  tagName: string;
  childNodes: FakeNode[] = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  className = "";
  title = "";
  disabled = false;
  private selected: string | undefined;
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  append(...nodes: FakeNode[]) { for (const node of nodes) { node.parentNode = this; this.childNodes.push(node); } }
  replaceChildren(...nodes: FakeNode[]) { this.childNodes = []; this.append(...nodes); }
  get children() { return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement); }
  setAttribute(key: string, value: string) {
    if (key === "class") this.className = value;
    else if (key === "title") this.title = value;
    this.attributes.set(key, String(value));
  }
  getAttribute(key: string) { return key === "class" ? this.className : this.attributes.get(key) ?? null; }
  get hidden() { return this.attributes.has("hidden"); }
  set hidden(value: boolean) { if (value) this.attributes.set("hidden", ""); else this.attributes.delete("hidden"); }
  get textContent(): string { return this.childNodes.map(node => (node as FakeElement | FakeText).textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(new FakeText(String(value))); }
  addEventListener() {}
  // <select> and <option>, as far as updateModelOptions needs them.
  get options() { return this.children.filter(child => child.tagName === "OPTION"); }
  get value(): string { return this.tagName === "OPTION" ? this.getAttribute("value") ?? this.textContent : this.selected ?? this.options[0]?.value ?? ""; }
  set value(value: string) { this.selected = value; }
  get label() { return this.textContent; }
  get selectedOptions() { return this.options.filter(option => option.value === this.value); }
  has(attribute: string) {
    if (this.attributes.has(attribute)) return true;
    const key = attribute.startsWith("data-") ? attribute.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : null;
    return key !== null && key in this.dataset;
  }
  attribute(attribute: string) {
    if (this.attributes.has(attribute)) return this.attributes.get(attribute)!;
    const key = attribute.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return this.dataset[key];
  }
  /** tag, .class and [attr] or [attr="value"], one compound selector. */
  matches(selector: string) {
    const match = selector.match(/^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/);
    if (!match) throw new Error(`Unsupported selector ${selector}`);
    const [, tag, classes, attribute, value] = match;
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    const own = this.className.split(/\s+/);
    if (classes && !classes.split(".").filter(Boolean).every(name => own.includes(name))) return false;
    if (attribute && !this.has(attribute)) return false;
    if (attribute && value !== undefined && this.attribute(attribute) !== value) return false;
    return true;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_: string, tag: string) => new FakeElement(tag),
  createTextNode: (text: string) => new FakeText(text),
};

// ------------------------------------------------------------------ the card code from app.js

/** A top-level declaration from app.js: from its first line up to the next top-level line. */
function declaration(name: string) {
  const start = app.search(new RegExp(`^(?:async )?(?:function ${name}\\(|const ${name} = )`, "m"));
  if (start < 0) throw new Error(`app.js has no top-level ${name}`);
  const rest = app.slice(start);
  const end = rest.search(/\n[^\s}\])]/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

const CARD_CODE = ["SVG", "h", "svg", "time", "absolute", "timeElement", "availabilityStatus", "dot", "name", "tagChip",
  "accountLine", "WORKER_CARD_SECTIONS", "cardSlot", "workerCard", "formatTime", "formatDay", "RING", "SEVERITY_ICONS",
  "updatedText", "severityLine", "meterElement", "usageBody", "usageSection", "modelStatusIcons", "modelConfigField",
  "modelConfigControls", "shortModelNote", "updateModelOptions", "updateModelConfig"];

const COORDINATOR = "master";
const HOUR = 3_600_000;

async function cardKit(modelRows: Record<string, unknown>) {
  const logic = await import(join(dashboard, "logic.js"));
  const admin = await import(join(dashboard, "tickets-admin.js"));
  const stubs = {
    document: fakeDocument, Node: FakeNode,
    state: { me: { actor: COORDINATOR, label: "Coordinator" }, sessions: [], recent: [], overview: { counts: { awaiting_ack: 0 } } },
    relative: () => "just now",
    leasesUI: {
      workerLine: (id: string) => id === COORDINATOR ? null
        : Object.assign(new FakeElement("details"), { className: "lease-line" }),
    },
    modelConfigs: { rows: new Map(Object.entries(modelRows)), saving: new Map(), errors: new Map(), loadError: null },
    adminUI: { stoppedText: (worker: unknown) => admin.stoppedText(worker, () => "14:05") }, // g10 admin
    go() {}, openTicketDialog() {}, resetSession() {}, showUsageTooltip() {}, hideTooltip() {}, saveModelConfig() {},
  };
  const scope = { ...logic, ...stubs };
  const source = `${CARD_CODE.map(declaration).join("\n")}\nreturn { workerCard, WORKER_CARD_SECTIONS, shortModelNote };`;
  return new Function(...Object.keys(scope), source)(...Object.values(scope)) as {
    workerCard: (id: string, worker: unknown) => FakeElement; WORKER_CARD_SECTIONS: string[]; shortModelNote: (label: string) => string;
  };
}

const sectionsOf = (card: FakeElement) => card.querySelectorAll("[data-section]").map(element => element.dataset.section);
/** The card rows: its direct children, with the usage section's two rows in its place. */
const rowsOf = (card: FakeElement) => card.children.flatMap(child => child.dataset.section ? [child] : child.children);

const now = Date.now();
const usage = {
  observed_at: new Date(now).toISOString(),
  windows: [
    { id: "five_hour", used_percent: 40, resets_at: new Date(now + HOUR).toISOString(), window_minutes: 300 },
    { id: "seven_day", used_percent: 92, resets_at: new Date(now + 48 * HOUR).toISOString(), window_minutes: 10080 },
  ],
};
const workers = {
  [COORDINATOR]: { online: true, client: "mcp", last_seen: new Date(now).toISOString(), account: "coordinator@example.com" },
  "worker1-cw": { online: true, client: "claude-worker", account: "w1@example.com", usage, current_ticket: "g9-cards-1" },
  "worker2-codex": { online: true, client: "codex-worker", account: "w2@example.com", usage,
    available: false, kind: "quota", until: new Date(now + 5 * HOUR).toISOString(), reason: "Quota reached" },
  "worker3-gemini": { online: false, client: "gemini-worker", last_seen: new Date(now - HOUR).toISOString(), account: null },
  // g10 admin: stopped cleanly; the broker marks it unavailable but the card shows no alarm badge.
  "worker4-codex": { online: false, client: "codex-worker", last_seen: new Date(now - HOUR).toISOString(), account: null,
    state: "stopped", stopped_at: new Date(now - HOUR).toISOString(), available: false, kind: "offline", reason: "Session released" },
};
const modelRows = {
  "worker1-cw": { status: "in_sync", reported: { applies: "next_turn", current: { model: "opus-5.5", effort: "high" },
    models: [{ id: "opus-5.5", label: "Opus 5.5", efforts: ["low", "high"] }],
    subagents: [{ role: "hard", model: "opus", effort: "high" }, { role: "bulk", model: "sonnet", effort: "high" }] } },
  "worker2-codex": { status: "in_sync", reported: { applies: "next_turn", current: { model: "gpt-6", effort: "medium" },
    models: [{ id: "gpt-6", label: "GPT-6", efforts: ["medium"] }] } },
  "worker3-gemini": { status: "offline", reported: { current: { model: "gemini-3", effort: null }, models: [] } },
};

describe("worker cards", () => {
  test("every card renders the same ordered sections, empty ones included", async () => {
    const { workerCard, WORKER_CARD_SECTIONS } = await cardKit(modelRows);
    expect(WORKER_CARD_SECTIONS).toEqual(["header", "account", "status", "badges", "leases", "model", "model-note",
      "counts", "usage-head", "usage-body", "pin", "actions"]);
    const cards = Object.entries(workers).map(([id, worker]) => workerCard(id, worker));
    for (const card of cards) {
      expect(sectionsOf(card)).toEqual(WORKER_CARD_SECTIONS);
      // Each section is one row of the card: a direct child, or one of the usage section's two rows.
      expect(rowsOf(card).map(row => row.dataset.section)).toEqual(WORKER_CARD_SECTIONS);
    }
    const [coordinator, claude, codex, gemini, stopped] = cards;
    // The coordinator has no lease line and no subagents: the rows are there, empty or hidden.
    expect(coordinator.querySelector('[data-section="leases"]')!.childNodes).toEqual([]);
    expect(coordinator.querySelector(".model-config-subagents")!.hidden).toBe(true);
    expect(claude.querySelector('[data-section="leases"]')!.children.map(child => child.className)).toEqual(["lease-line"]);
    // The Claude worker reports subagents; Codex shows the quota badge in the badge slot, the others none.
    expect(claude.querySelector(".model-config-subagents")!.hidden).toBe(false);
    expect(claude.querySelector(".model-config-subagents")!.textContent).toBe("Subagents: hard (opus, high) · bulk (sonnet, high)");
    expect(codex.querySelector('[data-section="badges"]')!.querySelector(".availability-badge")!.textContent).toContain("Quota reached");
    for (const card of [coordinator, claude, gemini, stopped]) expect(card.querySelector(".availability-badge")).toBeNull();
    // g10 admin: the stopped worker says so (muted via data-state), offline stays as it was.
    expect(stopped.dataset.state).toBe("stopped");
    expect(stopped.querySelector('[data-section="status"]')!.querySelector("dd")!.textContent).toBe("Stopped (session released) · since 14:05");
    expect(gemini.dataset.state).toBeUndefined();
    expect(gemini.querySelector('[data-section="status"]')!.querySelector("dd")!.textContent).toBe("Offline · last seen just now");
    expect(gemini.querySelector(".model-config-subagents")!.hidden).toBe(true);
    // The usage rows stay inside the labelled Usage section.
    for (const card of cards) {
      expect(card.querySelector("section.usage")!.children.map(child => child.dataset.section)).toEqual(["usage-head", "usage-body"]);
    }
  });

  test("g12: a worker whose sessions run without the sandbox shows a Sandbox off badge in the badge row", async () => {
    const { workerCard, WORKER_CARD_SECTIONS } = await cardKit(modelRows);
    const off = { ...workers["worker1-cw"], model_config: { set_by: null, sandbox: "off", sandbox_by: "env" } };
    const card = workerCard("worker1-cw", off);
    expect(rowsOf(card).map(row => row.dataset.section)).toEqual(WORKER_CARD_SECTIONS);
    const badge = card.querySelector('[data-section="badges"]')!.querySelector(".sandbox-badge")!;
    expect(badge.dataset.status).toBe("sandbox_off");
    expect(badge.textContent).toContain("Sandbox off");
    expect(badge.title).toContain("TICKET_CLAUDE_SANDBOX=off");
    expect(card.querySelector(".availability-badge")).toBeNull();
    // Beside an availability badge, both show.
    const both = workerCard("worker2-codex", { ...workers["worker2-codex"], model_config: { sandbox: "off", sandbox_by: "flag" } });
    const line = both.querySelector(".availability-line")!;
    expect(line.children.map(child => child.className)).toEqual(["pill availability-badge", "pill sandbox-badge"]);
    // On, or no report: no badge.
    for (const config of [{ sandbox: "on", sandbox_by: null }, { sandbox: null, sandbox_by: null }, undefined]) {
      expect(workerCard("worker1-cw", { ...workers["worker1-cw"], model_config: config }).querySelector(".sandbox-badge")).toBeNull();
    }
  });

  test("the model note is short; its title keeps the full sentence", async () => {
    const { workerCard, shortModelNote } = await cardKit(modelRows);
    const status = workerCard("worker1-cw", workers["worker1-cw"]).querySelector(".model-config-status")!;
    expect(status.querySelector("[data-model-text]")!.textContent).toBe("Model: Opus 5.5 · high · next ticket");
    expect(status.title).toBe("Model: Opus 5.5 · effort high · from the next ticket or chat");
    expect(shortModelNote("Model: Large · effort high")).toBe("Model: Large · high");
    expect(shortModelNote("Applying… (was Large · effort high)")).toBe("Applying… (was Large · high)");
    expect(shortModelNote("Applies when the worker reconnects")).toBe("Applies when the worker reconnects");
    expect(app).not.toMatch(/text\.textContent = label\b/);
  });
});

describe("worker cards CSS", () => {
  const block = (start: string) => {
    const at = css.indexOf(start);
    if (at < 0) return "";
    let depth = 0;
    for (let i = css.indexOf("{", at); i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) return css.slice(at, i + 1);
    }
    return "";
  };

  test("at most three columns: 340 px or a third of the row, one column on phones", () => {
    const cards = css.match(/\n\.cards \{([^}]*)\}/)?.[1] ?? "";
    expect(cards).toContain("grid-template-columns: repeat(auto-fill, minmax(min(100%, max(340px, (100% - 2 * 14px) / 3)), 1fr))");
    expect(cards).toContain("gap: 14px");
  });

  test("subgrid: the cards grid owns the rows, a card spans one row per section", async () => {
    const { WORKER_CARD_SECTIONS } = await cardKit({});
    const subgrid = block("@supports (grid-template-rows: subgrid)");
    expect(subgrid).toContain("@media (width >= 720px)");
    expect(subgrid).toContain(".cards { grid-auto-rows: auto; }");
    expect(subgrid).toContain(`.worker-card { display: grid; grid-template-rows: subgrid; grid-row: span ${WORKER_CARD_SECTIONS.length};`);
    // The usage section's head and body are two of the card rows.
    expect(subgrid).toContain(".worker-card > .usage { grid-template-rows: subgrid; grid-row: span 2; }");
    // The rings sit at the top of the usage body, not centred, so they line up across a row too.
    expect(css).toContain("\n.worker-card .usage-body:has(> .meters) { align-items: start; }");
  });

  test("fallback without subgrid: fixed minimum heights for the variable blocks", () => {
    const fallback = block("@supports not (grid-template-rows: subgrid)");
    expect(fallback).toContain(".worker-card .availability-line { min-height: 1.5rem; }");
    expect(fallback).toContain('.worker-card > [data-section="leases"] { min-height:');
    expect(fallback).toContain(".worker-card > .model-config-note { min-height: calc(2.7 * 0.85rem + 5px + 2.7 * 0.8rem);");
    expect(fallback).toMatch(/\.worker-card \.model-config-subagents \{[^}]*-webkit-line-clamp: 2; line-clamp: 2;/);
    // The flex column, rows of equal height and actions at the bottom still hold there.
    expect(css).toMatch(/\n\.cards \{[^}]*grid-auto-rows: 1fr;/);
    expect(css).toContain("\n.worker-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; }");
    expect(css).toContain("\n.worker-card > .actions { margin-top: auto; }");
  });

  test("phones keep the one-column flex layout, with empty sections taking no room", () => {
    expect(css).toMatch(/@media \(width < 720px\) \{\n  \.worker-card > \.card-slot:empty \{ display: none; \}/);
    expect(app).toContain('const cardSlot = (section, content) => h("div", { class: "card-slot", dataset: { section } }, content);');
  });
});
