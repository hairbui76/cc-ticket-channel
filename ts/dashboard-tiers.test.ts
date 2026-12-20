// The dashboard's model tiers (dashboard/tiers.js, Goal 11): the effective preview, the New ticket
// request body, the codex effort filtering, the Settings grid validation, the list chip and detail
// text, "set by master" on the worker card, the Usage tier labels, and the hooks that mount the
// module in app.js, index.html, logic.js and leases.js. The mock server's routes are checked in
// ts/dashboard.test.ts. When ts/model-tiers.ts is present (the broker part), the copied constants and
// effective() must agree with it.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(root, "dashboard", file), "utf8");
// Plain browser modules without type declarations: loaded like ts/dashboard.test.ts loads logic.js.
const tiers: any = await import(join(root, "dashboard", "tiers.js"));
const logic: any = await import(join(root, "dashboard", "logic.js"));
const {
  AGY_MODELS, ALIASES, DEFAULT_TIERS, EFFORTS, KINDS, TIERS, TIER_CHOICES, allowedEfforts, assignPreview, continueFact, createTiersUI, detailFacts, effective,
  effortChoices, errorField, mappingValues, modelChoices, modelEffortText, normalizeMapping, previewText, resolveAlias, setByNote,
  settingsModelChoices, showsModelSection, sourceText, tierChip, tierGroupLabel, tierHint, tierMappingFromForm, tierRequestBody,
  tiersEventText, workerKind,
} = tiers;

const report = (models: [string, string[], string | null][]) =>
  ({ models: models.map(([id, efforts, default_effort]) => ({ id, label: id.toUpperCase(), efforts, default_effort })) });
const codexReport = report([["gpt-5.5-sol", ["minimal", "low", "medium", "high", "xhigh"], "medium"], ["gpt-5.4", ["low", "medium"], "medium"]]);
const claudeReport = report([["claude-sonnet-5-5", ["low", "medium", "high", "xhigh", "max"], "medium"], ["haiku", ["low"], "low"]]);

describe("the copy of ts/model-tiers.ts", () => {
  const modulePath = join(root, "ts", "model-tiers.ts");
  test.skipIf(!existsSync(modulePath))("agrees with ts/model-tiers.ts (constants and effective())", async () => {
    const source: any = await import(modulePath);
    expect(TIERS).toEqual([...source.TIERS]);
    expect(KINDS).toEqual([...source.KINDS]);
    expect(EFFORTS).toEqual(source.EFFORTS);
    expect(DEFAULT_TIERS).toEqual(source.DEFAULT_TIERS);
    expect(ALIASES).toEqual(source.ALIASES);
    expect(AGY_MODELS).toEqual(source.AGY_MODELS);
    const custom = source.parseTierMapping({ claude: { S: { model: "claude-haiku-5-5", effort: "low" } }, codex: { M: { model: "terra-latest", effort: "low" } } });
    const requests = [{}, { tier: "S" }, { tier: "M" }, { tier: "L" }, { tier: "XL" }, { reqModel: "gpt-5.4" }, { reqEffort: "low" },
      { tier: "L", reqModel: "gpt-5.4" }, { tier: "S", reqEffort: "high" }, { tier: "M", reqModel: "haiku", reqEffort: "low" }];
    for (const kind of ["claude", "codex", "gemini", "agy"]) {
      for (const mapping of [source.DEFAULT_TIERS, custom]) {
        for (const models of [null, codexReport, claudeReport]) {
          for (const request of requests) {
            expect(effective(request, kind, mapping, models)).toEqual(source.effective(request, kind, mapping, models));
          }
        }
      }
    }
    for (const spec of ["sol-latest", "terra-latest", "gpt-5.4"]) {
      for (const models of [[], ["gpt-5.9-sol", "gpt-5.10-sol", "gpt-6-terra"], [{ id: "gpt-5.5-sol" }]]) {
        expect(resolveAlias(spec, models)).toEqual(source.resolveAlias(spec, models));
      }
    }
  });
});

describe("the effective preview", () => {
  test("a tier: the mapping's model and effort for the worker's kind", () => {
    expect(assignPreview({ tier: "S" }, "claude").text).toBe("→ claude-sonnet-5-5 · medium (tier S)");
    expect(assignPreview({ tier: "L" }, "claude").text).toBe("→ claude-opus-5-5 · high (tier L)");
    // An alias resolves to the newest model the worker reports.
    expect(assignPreview({ tier: "L" }, "codex", DEFAULT_TIERS, codexReport).text).toBe("→ gpt-5.5-sol · high (tier L)");
    expect(assignPreview({ tier: "M" }, "codex").text).toBe("→ sol-latest · medium (tier M)");
    // The mapping from Settings, not the defaults.
    const mapping = structuredClone(DEFAULT_TIERS);
    mapping.claude.S = { model: "claude-haiku-5-5", effort: "low" };
    expect(assignPreview({ tier: "S" }, "claude", mapping).text).toBe("→ claude-haiku-5-5 · low (tier S)");
  });

  test("explicit choices win, field by field", () => {
    expect(assignPreview({ tier: "M", model: "gpt-5.4" }, "codex", DEFAULT_TIERS, codexReport).text).toBe("→ gpt-5.4 · medium (explicit, tier M)");
    expect(assignPreview({ tier: "S", model: "claude-sonnet-5-5", effort: "max" }, "claude").text).toBe("→ claude-sonnet-5-5 · max (explicit)");
    expect(assignPreview({ model: "haiku" }, "claude", DEFAULT_TIERS, claudeReport).text).toBe("→ haiku · low (explicit)");
    expect(assignPreview({ effort: "high" }, "claude").text).toBe("→ worker default model · high (explicit)");
    // The tier's effort is kept only when the chosen model offers it; else the model's default.
    const result = assignPreview({ tier: "L", model: "gpt-5.4" }, "codex", DEFAULT_TIERS, codexReport).result;
    expect(result).toMatchObject({ model: "gpt-5.4", effort: "medium", sources: { model: "explicit", effort: "default" } });
  });

  test("no tier, and workers without tiers", () => {
    expect(assignPreview({}, "claude").text).toBe("→ the worker's own model and effort (worker default)");
    expect(assignPreview({ tier: "" , model: "", effort: "" }, "codex", DEFAULT_TIERS, codexReport).text)
      .toBe("→ the worker's own model and effort (worker default)");
    for (const kind of [null, "mcp"]) {
      expect(assignPreview({ tier: "L" }, workerKind(kind)).text).toBe("→ worker default (no tiers for this worker)");
    }
    expect(previewText({ model: "m", effort: null, tier: null, source: "default", sources: { model: "default", effort: "default" } }, "claude"))
      .toBe("→ m · default effort (worker default)");
  });

  test("the Tier select: worker default first, then S, M, L with a one-line hint each", () => {
    expect(TIER_CHOICES.map((c: any) => c.value)).toEqual(["", "S", "M", "L"]);
    expect(tierHint("S")).toBe("Small: docs, CSS, review.");
    expect(tierHint("M")).toBe("Medium: features and fixes.");
    expect(tierHint("L")).toBe("Large: integration, concurrency, migrations, review fixes.");
    expect(tierHint("")).toBe(tierHint("XL"));
    for (const choice of TIER_CHOICES) expect(choice.hint).not.toContain("\n");
    expect(workerKind("claude")).toBe("claude");
    expect(workerKind("codex")).toBe("codex");
    expect(workerKind("gemini")).toBe("agy");
  });
});

describe("the request body", () => {
  test("no tier sends nothing; each field only when chosen", () => {
    expect(tierRequestBody({ tier: "", model: "", effort: "" })).toEqual({});
    expect(tierRequestBody()).toEqual({});
    expect(tierRequestBody({ tier: "S" })).toEqual({ tier: "S" });
    expect(tierRequestBody({ tier: "XL", model: "  ", effort: "" })).toEqual({});
    expect(tierRequestBody({ tier: "L", model: " gpt-5.4 ", effort: "low" })).toEqual({ tier: "L", model: "gpt-5.4", effort: "low" });
    expect(tierRequestBody({ model: "opus" })).toEqual({ model: "opus" });
    expect(tierRequestBody({ tier: null, model: null, effort: null })).toEqual({});
  });
});

describe("codex effort filtering", () => {
  test("the Effort select offers the chosen model's efforts; codex never xhigh or max", () => {
    expect(effortChoices("codex", codexReport, "gpt-5.5-sol")).toEqual(["minimal", "low", "medium", "high"]);
    expect(effortChoices("codex", codexReport, "gpt-5.4")).toEqual(["low", "medium"]);
    // A model the report does not list (an alias, no report): the kind's efforts.
    expect(effortChoices("codex", null, "sol-latest")).toEqual(EFFORTS.codex);
    expect(effortChoices("codex", codexReport, null)).toEqual(EFFORTS.codex);
    for (const efforts of [effortChoices("codex", codexReport, "gpt-5.5-sol"), effortChoices("codex", null, null)]) {
      expect(efforts).not.toContain("xhigh");
      expect(efforts).not.toContain("max");
    }
    expect(effortChoices("claude", claudeReport, "claude-sonnet-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortChoices("claude", claudeReport, "haiku")).toEqual(["low"]);
    expect(effortChoices(null, claudeReport, "haiku")).toEqual([]);
    expect(allowedEfforts("codex", ["max", "high", "xhigh", 3])).toEqual(["high"]);
    expect(allowedEfforts("claude", ["max", "high"])).toEqual(["max", "high"]);
  });

  test("the Model select comes from the worker's report", () => {
    expect(modelChoices(codexReport)).toEqual([{ value: "gpt-5.5-sol", label: "GPT-5.5-SOL (gpt-5.5-sol)" }, { value: "gpt-5.4", label: "GPT-5.4 (gpt-5.4)" }]);
    expect(modelChoices({ models: [{ id: "opus", label: "opus" }] })).toEqual([{ value: "opus", label: "opus" }]);
    expect(modelChoices(null)).toEqual([]);
    expect(modelChoices({ models: [{ id: "gemini-2.5-pro" }, { id: "gemini-4-neon" }] }, "agy").map((c: any) => c.value)).toEqual(["gemini-4-neon"]);
  });
});

describe("Settings → Model tiers", () => {
  test("the grid validates like parseTierMapping, naming the field", () => {
    const values = mappingValues(DEFAULT_TIERS);
    expect(Object.keys(values)).toHaveLength(18);
    expect(tierMappingFromForm(values)).toEqual({ mapping: DEFAULT_TIERS });
    const xhigh = tierMappingFromForm({ ...values, "codex.S.effort": "xhigh", "codex.L.effort": "max" });
    expect(xhigh.errors).toEqual([
      { field: "codex.S.effort", message: "Codex has no xhigh effort." },
      { field: "codex.L.effort", message: "Codex has no max effort." },
    ]);
    const blank = tierMappingFromForm({ ...values, "claude.M.model": "  ", "claude.M.effort": "turbo" });
    expect(blank.errors.map((e: any) => e.field)).toEqual(["claude.M.model", "claude.M.effort"]);
    expect(tierMappingFromForm({ ...values, "claude.L.model": "x".repeat(101) }).errors[0].field).toBe("claude.L.model");
    expect(tierMappingFromForm({ ...values, "claude.L.effort": "max" })).toMatchObject({ mapping: { claude: { L: { effort: "max" } } } });
    // agy: AGY_MODELS only, xhigh only for gemini-4-* (as parseTierMapping).
    expect(tierMappingFromForm({ ...values, "agy.S.model": "gemini-2.5-pro", "agy.L.model": "claude-opus-5-5" }).errors.map((e: any) => e.field))
      .toEqual(["agy.S.model", "agy.L.effort"]);
    expect(errorField("agy.L.effort")).toBe("agy.L.effort");
  });

  test("400 fields, broker mappings and the model choices per kind", () => {
    expect(errorField("codex.S.effort")).toBe("codex.S.effort");
    expect(errorField("mapping.claude.M.model")).toBe("claude.M.model");
    expect(errorField("claude.L")).toBe("claude.L.model");
    expect(errorField("gemini")).toBeNull();
    expect(errorField(undefined)).toBeNull();
    expect(normalizeMapping({ codex: { S: { model: "terra-latest", effort: "low" } } }).codex.S).toEqual({ model: "terra-latest", effort: "low" });
    expect(normalizeMapping({}).claude).toEqual(DEFAULT_TIERS.claude);
    expect(normalizeMapping(null)).toBeNull();
    const rows = [{ actor: "B", kind: "codex", reported: codexReport }, { actor: "C", kind: "claude", reported: claudeReport }, { actor: "x", kind: "codex", reported: null }];
    expect(settingsModelChoices("codex", "sol-latest", rows).map((c: any) => c.value)).toEqual(["sol-latest", "terra-latest", "gpt-5.5-sol", "gpt-5.4"]);
    expect(settingsModelChoices("codex", "sol-latest", rows)[0].label).toBe("sol-latest (newest gpt-N-sol)");
    expect(settingsModelChoices("claude", "custom-model", rows).map((c: any) => c.value))
      .toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2", "haiku", "custom-model"]);
  });
});

describe("list chip and detail text", () => {
  test("the chip is S, M or L; model · effort when known", () => {
    expect(tierChip({ tier: "S" })).toBe("S");
    expect(tierChip({ tier: null })).toBeNull();
    expect(tierChip({ tier: "XL" })).toBeNull();
    expect(modelEffortText({ model: "claude-opus-5-5", effort: "high" })).toBe("claude-opus-5-5 · high");
    expect(modelEffortText({ model: "gpt-5.4", effort: null })).toBe("gpt-5.4");
    expect(modelEffortText({ model: null, effort: null })).toBe("");
    expect(modelEffortText({})).toBe("");
  });

  test("the detail: tier, model, effort and source", () => {
    expect(sourceText({ model_source: "tier", tier: "S" })).toBe("from tier S");
    expect(sourceText({ model_source: "explicit", tier: "M" })).toBe("explicit");
    expect(sourceText({ model_source: "default" })).toBe("worker default");
    expect(sourceText({ model_source: null })).toBe("");
    expect(detailFacts({ status: "running", tier: "L", model: "gpt-5.5-sol", effort: "high", model_source: "tier" }))
      .toEqual([["Tier", "L · large"], ["Model", "gpt-5.5-sol"], ["Effort", "high"], ["Source", "from tier L"]]);
    expect(detailFacts({ status: "queued", tier: "S", model: null, effort: null, model_source: null }))
      .toEqual([["Tier", "S · small"], ["Model", "Set when the worker claims it"], ["Effort", "Set when the worker claims it"],
        ["Source", "Set when the worker claims it"]]);
    expect(detailFacts({ status: "done", tier: null, model: "opus", effort: "high", model_source: "explicit" }))
      .toEqual([["Tier", "Worker default"], ["Model", "opus"], ["Effort", "high"], ["Source", "explicit"]]);
    expect(detailFacts({ status: "done", tier: null, model: "sonnet", effort: null, model_source: "default" })[3]).toEqual(["Source", "worker default"]);
    // A legacy ticket from before tiers shows no Model section; a queued one does (it is set at claim).
    expect(showsModelSection({ status: "done", tier: null, model: null, effort: null, model_source: null })).toBe(false);
    expect(showsModelSection({ status: "queued", tier: null, model: null, effort: null, model_source: null })).toBe(true);
    expect(showsModelSection({ status: "done", tier: "M" })).toBe(true);
  });

  test("the DOM bits: a chip with its tier and title, text only", () => {
    const h = (tag: string, props: any = {}, ...children: any[]) => ({ tag, ...props, children: children.flat() });
    const element = () => ({ addEventListener() {}, dataset: {} });
    const ui = createTiersUI({ h, $: element, api: async () => ({}), toast() {}, fail() {}, name: (id: string) => id, state: {},
      kindOf: () => "claude", modelReport: () => null, modelRows: () => [] });
    const [chip, line] = ui.listBits({ tier: "M", model: "claude-opus-5-5", effort: "medium" });
    expect(chip).toMatchObject({ tag: "span", class: "tier-chip", dataset: { tier: "M" }, text: "M", title: "Tier M (medium)" });
    expect(line).toMatchObject({ class: "ticket-model", text: "claude-opus-5-5 · medium" });
    expect(ui.listBits({ tier: null, model: null })).toEqual([null, null]);
    const [section] = ui.detailSection({ status: "running", tier: "S", model: "claude-sonnet-5-5", effort: "medium", model_source: "tier" });
    const facts = section.children[1].children.map((c: any) => c.text);
    expect(facts).toEqual(["Tier", "S · small", "Model", "claude-sonnet-5-5", "Effort", "medium", "Source", "from tier S"]);
    expect(ui.detailSection({ status: "done" })).toEqual([]);
  });

  test("g15 continue_of: one Continues line in the detail, plain text", () => {
    expect(continueFact({ continue_of: null })).toBeNull();
    expect(continueFact({})).toBeNull();
    expect(continueFact({ continue_of: "g1-x", continued: null })).toEqual(["Continues", "g1-x"]);
    expect(continueFact({ continue_of: "g1-x", continued: "resumed" })).toEqual(["Continues", "g1-x: resumed"]);
    expect(continueFact({ continue_of: "g1-x", continued: "fresh", continue_note: "session expired" }))
      .toEqual(["Continues", "g1-x: fresh (session expired)"]);
    expect(continueFact({ continue_of: "g1-x", continued: "bogus", continue_note: "  " })).toEqual(["Continues", "g1-x"]);
    const h = (tag: string, props: any = {}, ...children: any[]) => ({ tag, ...props, children: children.flat() });
    const element = () => ({ addEventListener() {}, dataset: {} });
    const ui = createTiersUI({ h, $: element, api: async () => ({}), toast() {}, fail() {}, name: (id: string) => id, state: {},
      kindOf: () => "claude", modelReport: () => null, modelRows: () => [] });
    const note = "<img src=x onerror=alert(1)>";
    const section = ui.detailSection({ status: "done", tier: "M", model: "opus", effort: "high", model_source: "tier",
      continue_of: "g1-x", continued: "fresh", continue_note: note });
    const [model, follow] = section;
    expect(follow.children[0].text).toBe("Follow-up");
    expect(model.children[1].children.map((c: any) => c.text)).toEqual(["Tier", "M · medium", "Model", "opus", "Effort", "high", "Source", "from tier M"]);
    const facts = follow.children[1].children;
    expect(facts.map((c: any) => c.text)).toEqual(["Continues", `g1-x: fresh (${note})`]);
    // The worker's note is only ever a text prop (textContent), never markup.
    expect(facts.every((c: any) => c.children.length === 0 && !("innerHTML" in c))).toBe(true);
    // A ticket with no model facts still shows the line.
    const [bare] = ui.detailSection({ status: "done", continue_of: "g1-y", continued: "resumed" });
    expect(bare.children[0].text).toBe("Follow-up");
    expect(bare.children[1].children.map((c: any) => c.text)).toEqual(["Continues", "g1-y: resumed"]);
    expect(model.children[0].text).toBe("Model");
  });
});

describe("the New ticket form", () => {
  /** Elements as plain objects: enough for the form code (values, children, listeners). */
  function fakeForm() {
    const elements = new Map<string, any>();
    const listeners = new Map<string, Function>();
    const element = (id: string) => {
      if (!elements.has(id)) {
        elements.set(id, { id, value: "", textContent: "", disabled: false, open: id === "ticket-dialog", hidden: false, children: [],
          addEventListener(type: string, fn: Function) { listeners.set(`${id}:${type}`, fn); },
          replaceChildren(...children: any[]) { this.children = children; }, setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [] });
      }
      return elements.get(id);
    };
    const h = (tag: string, props: any = {}) => ({ tag, ...props });
    const reports: Record<string, any> = { B: codexReport, C: claudeReport, G: { models: [{ id: "gemini-2.5-pro", efforts: [], default_effort: null }] } };
    const kinds: Record<string, string> = { B: "codex", C: "claude", G: "gemini" };
    const ui = createTiersUI({ h, $: element, api: async () => ({ mapping: DEFAULT_TIERS }), toast() {}, fail() {}, name: (id: string) => id,
      state: {}, kindOf: (id: string) => kinds[id], modelReport: (id: string) => reports[id] ?? null, modelRows: () => [] });
    const fire = (id: string, type = "change") => listeners.get(`${id}:${type}`)?.();
    const options = (id: string) => element(id).children.map((option: any) => option.value);
    return { ui, element, fire, options };
  }

  test("a codex worker: the preview, the efforts without xhigh, and the body", () => {
    const { ui, element, fire, options } = fakeForm();
    element("ticket-assignee").value = "B";
    ui.resetAssign({ tier: "L" });
    expect(element("ticket-tier").value).toBe("L");
    expect(element("ticket-tier-preview").textContent).toBe("→ gpt-5.5-sol · high (tier L)");
    expect(element("ticket-tier-hint").textContent).toBe("Large: integration, concurrency, migrations, review fixes.");
    expect(options("ticket-model")).toEqual(["", "gpt-5.5-sol", "gpt-5.4"]);
    expect(options("ticket-effort")).toEqual(["", "minimal", "low", "medium", "high"]);
    expect(ui.assignBody()).toEqual({ tier: "L" });
    element("ticket-model").value = "gpt-5.4";
    fire("ticket-model");
    expect(options("ticket-effort")).toEqual(["", "low", "medium"]);
    element("ticket-effort").value = "low";
    fire("ticket-effort");
    expect(element("ticket-tier-preview").textContent).toBe("→ gpt-5.4 · low (explicit)");
    expect(element("ticket-advanced-summary").textContent).toBe("Advanced (model and effort set)");
    expect(ui.assignBody()).toEqual({ tier: "L", model: "gpt-5.4", effort: "low" });
    // A lease follow-up to another worker keeps only the tier.
    expect(ui.assignBody("C")).toEqual({ tier: "L" });
    element("ticket-tier").value = "";
    element("ticket-model").value = "";
    element("ticket-effort").value = "";
    fire("ticket-tier");
    expect(ui.assignBody()).toEqual({});
  });

  test("changing the worker refills the selects; a gemini worker takes the agy tiers and only agy models", () => {
    const { ui, element, fire, options } = fakeForm();
    element("ticket-assignee").value = "C";
    ui.resetAssign();
    expect(element("ticket-tier").value).toBe("");
    expect(element("ticket-tier-preview").textContent).toBe("→ the worker's own model and effort (worker default)");
    element("ticket-tier").value = "S";
    fire("ticket-tier");
    expect(element("ticket-tier-preview").textContent).toBe("→ claude-sonnet-5-5 · medium (tier S)");
    expect(options("ticket-effort")).toEqual(["", "low", "medium", "high", "xhigh", "max"]);
    element("ticket-effort").value = "max";
    element("ticket-assignee").value = "B";
    fire("ticket-assignee");
    // max is not a codex effort: it is dropped, not sent.
    expect(element("ticket-effort").value).toBe("");
    expect(options("ticket-effort")).not.toContain("max");
    expect(element("ticket-tier-preview").textContent).toBe("→ gpt-5.5-sol · medium (tier S)");
    element("ticket-assignee").value = "G";
    fire("ticket-assignee");
    // G reports no agy model (gemini-2.5-pro only): no explicit model, the agy tier decides.
    expect(element("ticket-model").disabled).toBe(true);
    expect(element("ticket-tier-preview").textContent).toBe("→ gemini-4-neon · medium (tier S)");
    expect(element("ticket-advanced-note").textContent).toBe("This worker has not reported its models; the tier decides.");
  });
});

describe("worker card: set by master or an admin", () => {
  const app = read("app.js");
  const shortModelNote = new Function(`${app.match(/^const shortModelNote = .*$/m)![0]}\nreturn shortModelNote;`)();
  const entry = { status: "in_sync", reported: { current: { model: "opus", effort: "high" }, models: [{ id: "opus", label: "Opus", efforts: ["high"] }] } };

  test("the note ends with · set by master when the coordinator made the last change", () => {
    const master = { model_config: { set_by: "master" } };
    expect(setByNote(master)).toBe(" · set by master");
    expect(setByNote({ model_config: { set_by: "operator" } })).toBe("");
    // set_worker_model is admin only now: the note names the admin.
    expect(setByNote({ model_config: { set_by: "owner" } })).toBe(" · set by owner");
    expect(setByNote({ model_config: { set_by: null } })).toBe("");
    expect(setByNote({})).toBe("");
    expect(setByNote(null)).toBe("");
    expect(logic.modelConfigStatus(entry, master)).toBe("Model: Opus · effort high · set by master");
    expect(logic.modelConfigStatus(entry, { model_config: { set_by: "operator" } })).toBe("Model: Opus · effort high");
    expect(logic.modelConfigStatus(entry)).toBe("Model: Opus · effort high");
    expect(logic.modelConfigStatus({ ...entry, status: "restart" }, master)).toBe("Saved · applies when the session restarts · set by master");
    // No claim on a worker without a report.
    expect(logic.modelConfigStatus({ status: "unsupported", reported: null }, master)).toBe("Update this worker's plugin to change its model");
    expect(logic.modelConfigStatus({ status: "in_sync", reported: null }, master)).toBe("Waiting for this worker to report its models");
  });

  test("the short note keeps it after the next-ticket shortening", () => {
    const nextTurn = { ...entry, reported: { ...entry.reported, applies: "next_turn" } };
    expect(shortModelNote(logic.modelConfigStatus(nextTurn, { model_config: { set_by: "master" } }))).toBe("Model: Opus · high · next ticket · set by master");
    expect(shortModelNote(logic.modelConfigStatus(nextTurn, { model_config: { set_by: "owner" } }))).toBe("Model: Opus · high · next ticket · set by owner");
    expect(shortModelNote(logic.modelConfigStatus(nextTurn))).toBe("Model: Opus · high · next ticket");
  });
});

describe("Usage and History", () => {
  test("group=tier labels", () => {
    expect(tierGroupLabel({ key: "S", label: "S" })).toBe("Tier S · small");
    expect(tierGroupLabel({ key: "L" })).toBe("Tier L · large");
    expect(tierGroupLabel({ key: "untiered", label: "untiered" })).toBe("Untiered");
    expect(tierGroupLabel({ key: null, label: "chat/idle" })).toBe("Chat/idle");
    expect(tierGroupLabel({ key: "chat/idle" })).toBe("Chat/idle");
  });

  test("model_tiers_set in History", () => {
    const event = { kind: "model_tiers_set", actor: "operator", data: { by: "operator", mapping: { codex: { S: { model: "sol-latest", effort: "low" } } } } };
    expect(tiersEventText(event, (id: string) => (id === "operator" ? "Operator" : id))).toBe("Operator set the model tiers: Codex S sol-latest · low");
    expect(tiersEventText({ kind: "model_tiers_set", actor: "master", data: {} })).toBe("master set the model tiers");
    expect(tiersEventText({ kind: "assigned", data: {} })).toBeNull();
  });
});

describe("hooks", () => {
  const app = read("app.js");
  const index = read("index.html");
  const source = read("tiers.js");
  const css = read("tiers.css");

  test("app.js mounts tiers.js at marked hooks", () => {
    for (const hook of [
      'import { createTiersUI } from "./tiers.js"; // g11 tiers',
      "const tiersUI = createTiersUI({",
      "assignExtras: worker => tiersUI.assignBody(worker) }); // g11 tiers",
      "tiersUI.onEvent(event); // g11 tiers",
      "tiersUI.listBits(ticket), // g11 tiers",
      "...tiersUI.detailSection(ticket), // g11 tiers",
      "tiersUI.resetAssign({ tier }); // g11 tiers",
      "tiersUI.refreshAssign(); // g11 tiers",
      "...tiersUI.assignBody(worker) } }); // g8 leases: paths; g11 tiers",
      "tier: ticket.tier }) }), // g11 tiers: keep the tier",
      'const tiers = view === "settings" && argument === "tiers"; // g11 tiers',
      "if (tiers) { tiersUI.showSettings(); return; } // g11 tiers",
      'case "model_tiers_set": return tiersUI.eventText(event); // g11 tiers',
      'model: "Model", tier: "Tier" }[data.group]; // g11 tiers',
      'data.group === "tier" ? tiersUI.groupLabel(row)',
      "modelConfigStatus(entry, state.overview?.workers?.find(worker => worker.id === id))); // g11 tiers",
    ]) expect(app).toContain(hook);
    expect(app.match(/g11 tiers/g)!.length).toBeGreaterThanOrEqual(16);
  });

  test("logic.js and leases.js hooks", () => {
    expect(read("logic.js")).toContain('import { setByNote } from "./tiers.js"; // g11 tiers');
    expect(read("leases.js")).toContain("if (built.body) Object.assign(built.body, ctx.assignExtras?.(built.body.worker) ?? {}); // g11 tiers");
  });

  test("index.html: the stylesheet, the form fields, Settings, Usage and History, with every element the module looks up", () => {
    expect(index).toContain('<link rel="stylesheet" href="tiers.css"><!-- g11 tiers -->');
    expect(index).toContain('<option value="tier">Tier</option></select><!-- g11 tiers: Tier -->');
    expect(index).toContain("<option>model_tiers_set</option><!-- g11 tiers -->");
    expect(index).toContain('<a id="settings-tiers-link" class="button ghost" href="#settings/tiers">Model tiers</a><!-- g11 tiers -->');
    expect(index).toMatch(/<select id="ticket-tier"[^>]*>\s*<option value="">Worker default<\/option><option value="S">S · small<\/option><option value="M">M · medium<\/option><option value="L">L · large<\/option>/);
    // The tier fields sit inside the New ticket form, before its error line and buttons.
    const form = index.slice(index.indexOf('<form id="ticket-form"'), index.indexOf("</form>", index.indexOf('<form id="ticket-form"')));
    for (const id of ["ticket-tier", "ticket-advanced", "ticket-model", "ticket-effort", "ticket-tier-preview"]) expect(form).toContain(`id="${id}"`);
    expect(form.indexOf('id="ticket-tier-preview"')).toBeLessThan(form.indexOf('id="ticket-error"'));
    const ids = new Set([...index.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
    const used = new Set([...source.matchAll(/\$\("([^"]+)"\)/g)].map(match => match[1]));
    expect(used.size).toBeGreaterThan(15);
    for (const id of used) expect(ids.has(id) ? id : `missing #${id}`).toBe(id);
    for (const id of ids) expect(index.match(new RegExp(`\\sid="${id}"`, "g"))!.length).toBe(1);
  });

  test("the module calls only /api/model-tiers, builds text with textContent, and loads nothing remote", () => {
    const paths = new Set([...source.matchAll(/[`"](\/api\/[^`"]*)/g)].map(match => match[1]));
    expect([...paths]).toEqual(["/api/model-tiers"]);
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|https?:\/\//);
    expect([...source.matchAll(/^import /gm)]).toHaveLength(0);
    expect(css).not.toMatch(/@import|url\(|https?:\/\//);
    // Light and dark come from app.css's variables, not fixed colours.
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
  });
});
