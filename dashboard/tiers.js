// Model tiers in the dashboard (Goal 11): a ticket's size (S, M or L) picks a model and effort per
// worker kind. The broker API:
// - POST /api/tickets takes optional tier ('S'|'M'|'L'), model and effort; a 400 carries {error}.
// - Ticket rows carry tier, model, effort (the effective values, set at claim; null before) and
//   model_source ('explicit'|'tier'|'default'|null).
// - GET /api/model-tiers answers {mapping: {claude: {S: {model, effort}, M, L}, codex: {...}, agy: {...}}};
//   PUT /api/model-tiers takes the same body (400 {error, field}) and writes model_tiers_set.
// - GET /api/tokens?group=tier groups by 'S', 'M', 'L', 'untiered', and 'chat/idle' (no ticket).
// - /api/overview workers carry model_config.set_by: 'master' (the --coordinator actor's set_worker_model, before it
//   became admin only), 'operator' (the dashboard), an admin's ID (set_worker_model), or null.
// The constants and effective() are a copy of ts/model-tiers.ts (the browser loads no TypeScript and
// the dashboard has no build step); ts/dashboard-tiers.test.ts checks that the copies agree.
// app.js mounts this module through a few marked hooks ("g11 tiers"); everything else lives here.
// Every broker value is text: the DOM is built with textContent only.

// ------------------------------------------------------------------ copied from ts/model-tiers.ts

export const TIERS = ["S", "M", "L"];
export const KINDS = ["claude", "codex", "agy"];

/** The efforts a mapping may name per kind. Codex has no xhigh or max; agy has no max (xhigh: AGY_MODELS). */
export const EFFORTS = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["none", "minimal", "low", "medium", "high"],
  agy: ["low", "medium", "high", "xhigh"],
};

/** The models an agy worker runs for a ticket, by base id, and their efforts (xhigh only for gemini-4-*). */
export const AGY_MODELS = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "claude-opus-5-5": ["low", "medium", "high"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
};

export const isAgyModel = model => typeof model === "string" && Object.hasOwn(AGY_MODELS, model);

/** Whether effort suits kind and, for agy, the model: AGY_MODELS' efforts, else no xhigh. */
export function effortFits(kind, effort, model) {
  if (!EFFORTS[kind]?.includes(effort)) return false;
  if (kind !== "agy") return true;
  return isAgyModel(model) ? AGY_MODELS[model].includes(effort) : effort !== "xhigh";
}

export const DEFAULT_TIERS = {
  claude: {
    S: { model: "claude-sonnet-5-5", effort: "medium" },
    M: { model: "claude-opus-5-5", effort: "medium" },
    L: { model: "claude-opus-5-5", effort: "high" },
  },
  codex: {
    S: { model: "sol-latest", effort: "medium" },
    M: { model: "sol-latest", effort: "medium" },
    L: { model: "sol-latest", effort: "high" },
  },
  agy: {
    S: { model: "gemini-4-neon", effort: "medium" },
    M: { model: "gemini-4-neon", effort: "high" },
    L: { model: "gemini-4-neon", effort: "xhigh" },
  },
};

export const isTier = value => TIERS.includes(value);
export const isKind = value => KINDS.includes(value);
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const clone = mapping => JSON.parse(JSON.stringify(mapping));

const MODEL_MAX = 100;
/** 1..100 printable characters (the same rule as model-config's modelText). */
export function isModelId(value) {
  if (typeof value !== "string") return false;
  const length = [...value].length;
  return length >= 1 && length <= MODEL_MAX && !value.includes("\0")
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

/** The Codex aliases and the model-id family each one stands for. */
export const ALIASES = { "sol-latest": "sol", "terra-latest": "terra" };

/** 'sol-latest' / 'terra-latest': the highest gpt-N-sol / gpt-N-terra in models, or null; other ids pass through. */
export function resolveAlias(spec, models) {
  const role = Object.hasOwn(ALIASES, spec) ? ALIASES[spec] : undefined;
  if (!role) return spec;
  let newest = null;
  let version = [];
  for (const model of models ?? []) {
    const id = typeof model === "string" ? model : model?.id;
    const match = /^gpt-([0-9]+(?:\.[0-9]+)*)-(sol|terra)$/.exec(id ?? "");
    if (!match || match[2] !== role) continue;
    const candidate = match[1].split(".").map(Number);
    const comparison = Array.from({ length: Math.max(candidate.length, version.length) },
      (_, i) => (candidate[i] ?? 0) - (version[i] ?? 0)).find(value => value !== 0) ?? 0;
    if (newest === null || comparison > 0) {
      newest = id;
      version = candidate;
    }
  }
  return newest;
}

/**
 * What a worker of `kind` runs for a ticket, field by field (explicit > tier > the client default):
 * request {reqModel, reqEffort, tier}, report {models: [{id, efforts, default_effort}]} or null.
 * {model, effort, tier, source, sources: {model, effort}}; kinds other than claude, codex and agy get nulls.
 */
export function effective(request, kind, mapping = DEFAULT_TIERS, report = null) {
  const tier = isTier(request?.tier) ? request.tier : null;
  if (!isKind(kind)) {
    return { model: null, effort: null, tier, source: "default", sources: { model: "default", effort: "default" } };
  }
  const tierEntry = tier ? mapping[kind][tier] : undefined;
  let model;
  let modelSource;
  if (request.reqModel != null) [model, modelSource] = [request.reqModel, "explicit"];
  else if (tierEntry) [model, modelSource] = [tierEntry.model, "tier"];
  else [model, modelSource] = [null, "default"];
  if (model !== null && report) model = resolveAlias(model, report.models) ?? model;

  const offered = model === null ? undefined : report?.models.find(entry => entry.id === model);
  let effort;
  let effortSource;
  if (request.reqEffort != null) [effort, effortSource] = [request.reqEffort, "explicit"];
  else if (tierEntry && (!offered || offered.efforts.includes(tierEntry.effort))) [effort, effortSource] = [tierEntry.effort, "tier"];
  else [effort, effortSource] = [offered?.default_effort ?? null, "default"];

  const sources = { model: modelSource, effort: effortSource };
  const source = modelSource === "explicit" || effortSource === "explicit" ? "explicit"
    : modelSource === "tier" || effortSource === "tier" ? "tier" : "default";
  return { model, effort, tier, source, sources };
}

// ------------------------------------------------------------------ pure helpers (tested)

export const TIER_NAMES = { S: "small", M: "medium", L: "large" };
export const KIND_LABELS = { claude: "Claude", codex: "Codex", agy: "agy" };

/** The Tier select: worker default (none), then S, M and L, each with a one-line hint. */
export const TIER_CHOICES = [
  { value: "", label: "Worker default", hint: "No tier: the worker runs its own model and effort." },
  { value: "S", label: "S · small", hint: "Small: docs, CSS, review." },
  { value: "M", label: "M · medium", hint: "Medium: features and fixes." },
  { value: "L", label: "L · large", hint: "Large: integration, concurrency, migrations, review fixes." },
];
export const tierHint = tier => (TIER_CHOICES.find(choice => choice.value === (isTier(tier) ? tier : "")) ?? TIER_CHOICES[0]).hint;

/**
 * The mapping's kind for a worker tag (actorTag in logic.js): claude, codex, or agy for a gemini
 * worker, else null (no tiers). Both gemini profiles pin 'gemini'; only agy declares the
 * "ticket-model" capability, so a gemini worker whose online session (the /api/sessions row) lacks
 * it is the Gemini CLI: null (the broker refuses its explicit model or effort). Offline: agy.
 */
export const workerKind = (tag, session = null) => {
  if (tag !== "gemini") return isKind(tag) ? tag : null;
  const capabilities = Array.isArray(session?.capabilities) ? session.capabilities : [];
  return session?.online === true && !capabilities.includes("ticket-model") ? null : "agy";
};

/** The Settings grid's efforts for one cell: agy's follow the model (claude-* via agy: no xhigh). */
export const gridEfforts = (kind, model) => (kind === "agy" && isAgyModel(model) ? [...AGY_MODELS[model]] : [...(EFFORTS[kind] ?? [])]);

/** The efforts a ticket may ask a kind for: agy only its own; Claude and Codex whatever the model offers. */
export function allowedEfforts(kind, efforts) {
  const list = Array.isArray(efforts) ? efforts.filter(effort => typeof effort === "string") : [];
  return kind === "agy" ? list.filter(effort => EFFORTS[kind].includes(effort)) : list;
}

/** The Advanced Model select from the worker's model_config report: [{value, label}] (no default entry; agy: AGY_MODELS only). */
export function modelChoices(report, kind = null) {
  const models = Array.isArray(report?.models) ? report.models : [];
  return models.filter(model => typeof model?.id === "string" && (kind !== "agy" || isAgyModel(model.id)))
    .map(model => ({ value: model.id, label: model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id }));
}

/**
 * The Advanced Effort select: the efforts of the chosen model only (the explicit model, else the
 * model the tier picks), from the report. When the report does not list that model the kind's
 * efforts stand in (codex: up to high, which every model has); other kinds get none. [effort].
 */
export function effortChoices(kind, report, model) {
  if (!isKind(kind)) return [];
  const offered = model ? report?.models?.find(entry => entry?.id === model) : undefined;
  const efforts = offered ? allowedEfforts(kind, offered.efforts) : [...EFFORTS[kind]];
  // agy: the model's AGY_MODELS efforts only (claude-* via agy: no xhigh, whatever the report says).
  return kind === "agy" ? efforts.filter(effort => effortFits(kind, effort, model ?? null)) : efforts;
}

/** The POST /api/tickets fields: tier, model and effort only when chosen (no tier sends nothing). */
export function tierRequestBody({ tier, model, effort } = {}) {
  const text = value => (typeof value === "string" ? value.trim() : "");
  return {
    ...(isTier(tier) ? { tier } : {}),
    ...(text(model) ? { model: text(model) } : {}),
    ...(text(effort) ? { effort: text(effort) } : {}),
  };
}

/** "(tier S)", "(explicit)", "(explicit, tier S)" or "(worker default)" for an effective() result. */
export function sourceSuffix(result) {
  const { sources = {}, tier } = result ?? {};
  const fields = [sources.model, sources.effort];
  const explicit = fields.includes("explicit");
  const fromTier = fields.includes("tier") && tier;
  if (explicit && fromTier) return `(explicit, tier ${tier})`;
  if (explicit) return "(explicit)";
  if (fromTier) return `(tier ${tier})`;
  return "(worker default)";
}

/**
 * The effective preview: "→ claude-sonnet-5-5 · medium (tier S)". kind null: the worker has no
 * tiers (the coordinator, an /mcp client): "→ worker default (no tiers for this worker)".
 */
export function previewText(result, kind) {
  if (!isKind(kind)) return "→ worker default (no tiers for this worker)";
  if (result?.source === "default" && result.model === null && result.effort === null) return "→ the worker's own model and effort (worker default)";
  const model = result?.model ?? "worker default model";
  const effort = result?.effort ?? "default effort";
  return `→ ${model} · ${effort} ${sourceSuffix(result)}`;
}

/** The preview for a form state: {tier, model, effort}, the worker's kind, the mapping and its model_config report. */
export function assignPreview({ tier = "", model = "", effort = "" } = {}, kind, mapping = DEFAULT_TIERS, report = null) {
  const result = effective({ tier: tier || null, reqModel: model || null, reqEffort: effort || null }, kind, mapping, report);
  return { result, text: previewText(result, kind) };
}

/** The list's tier chip text (S, M or L), or null. */
export const tierChip = ticket => (isTier(ticket?.tier) ? ticket.tier : null);

/** "model · effort" when known (either alone when only one is), else "". */
export function modelEffortText(ticket) {
  const model = typeof ticket?.model === "string" && ticket.model ? ticket.model : null;
  const effort = typeof ticket?.effort === "string" && ticket.effort ? ticket.effort : null;
  return [model, effort].filter(Boolean).join(" · ");
}

/** The detail's source line: "from tier S", "explicit", "worker default", or "" when unknown. */
export function sourceText(ticket) {
  switch (ticket?.model_source) {
    case "tier": return isTier(ticket.tier) ? `from tier ${ticket.tier}` : "from tier";
    case "explicit": return "explicit";
    case "default": return "worker default";
    default: return "";
  }
}

/** Whether the ticket detail shows the Model section: anything known, or a queued ticket. */
export const showsModelSection = ticket => Boolean(ticket && (isTier(ticket.tier) || ticket.model || ticket.effort || ticket.model_source
  || ticket.status === "queued"));

/** The ticket detail's facts: [[term, value]] for Tier, Model, Effort and Source. */
export function detailFacts(ticket) {
  const tier = isTier(ticket?.tier) ? `${ticket.tier} · ${TIER_NAMES[ticket.tier]}` : "Worker default";
  const claimed = Boolean(ticket?.model_source || ticket?.model || ticket?.effort);
  const pending = ticket?.status === "queued" && !claimed ? "Set when the worker claims it" : "—";
  return [
    ["Tier", tier],
    ["Model", ticket?.model || pending],
    ["Effort", ticket?.effort || pending],
    ["Source", sourceText(ticket) || pending],
  ];
}

/**
 * Goal 15: the detail's continue_of line as [term, value], or null: "g1-x: resumed", "g1-x: fresh
 * (why)", or just "g1-x" until the follow-up reports how it continued. Every value is plain text
 * (the caller renders it with textContent); the note is the worker's own words.
 */
export function continueFact(ticket) {
  const of = typeof ticket?.continue_of === "string" && ticket.continue_of ? ticket.continue_of : null;
  if (!of) return null;
  const how = ticket.continued === "resumed" || ticket.continued === "fresh" ? ticket.continued : null;
  const note = typeof ticket.continue_note === "string" && ticket.continue_note.trim() ? ticket.continue_note.trim() : null;
  if (!how) return ["Continues", note ? `${of} (${note})` : of];
  return ["Continues", `${of}: ${how}${note ? ` (${note})` : ""}`];
}

/** The worker card's model-note suffix: " · set by <who>" when the coordinator or an admin (set_worker_model) made the last change, none for the dashboard's. */
export const setByNote = worker => {
  const by = worker?.model_config?.set_by;
  return typeof by === "string" && by && by !== "operator" ? ` · set by ${by}` : "";
};

/** The Usage breakdown's row label for group=tier. */
export function tierGroupLabel(row) {
  const key = row?.key ?? null;
  if (isTier(key)) return `Tier ${key} · ${TIER_NAMES[key]}`;
  if (key === "untiered") return "Untiered";
  if (key === null || key === "chat/idle") return "Chat/idle";
  return String(row?.label ?? key);
}

/** History text for model_tiers_set, or null for other kinds. */
export function tiersEventText(event, name = id => id) {
  if (event?.kind !== "model_tiers_set") return null;
  const by = event.data?.by ?? event.actor ?? "?";
  const mapping = event.data?.mapping;
  const summary = isRecord(mapping) ? KINDS.filter(kind => isRecord(mapping[kind]))
    .map(kind => `${KIND_LABELS[kind]} ${TIERS.filter(t => isRecord(mapping[kind][t]))
      .map(t => `${t} ${mapping[kind][t].model} · ${mapping[kind][t].effort}`).join(", ")}`).join("; ") : "";
  return `${name(by)} set the model tiers${summary ? `: ${summary}` : ""}`;
}

/** Suggested models per kind in the Settings grid (the reported and current ones are added). */
export const MODEL_SUGGESTIONS = {
  claude: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"],
  codex: ["sol-latest", "terra-latest"],
  agy: Object.keys(AGY_MODELS),
};
const ALIAS_LABELS = { "sol-latest": "sol-latest (newest gpt-N-sol)", "terra-latest": "terra-latest (newest gpt-N-terra)" };

/**
 * The Settings model select for one kind: the suggestions, the models workers of that kind report
 * (rows: /api/model-config, kindOf(row) gives the row's kind) and the current value. [{value, label}].
 */
export function settingsModelChoices(kind, current, rows = [], kindOf = row => row?.kind) {
  const ids = [...(MODEL_SUGGESTIONS[kind] ?? [])];
  // agy takes AGY_MODELS only (its workers report '<model>-<effort>' ids as well).
  for (const row of kind === "agy" ? [] : Array.isArray(rows) ? rows : []) {
    if (kindOf(row) !== kind) continue;
    for (const model of row?.reported?.models ?? []) if (isModelId(model?.id)) ids.push(model.id);
  }
  if (isModelId(current)) ids.push(current);
  return [...new Set(ids)].map(id => ({ value: id, label: ALIAS_LABELS[id] ?? id }));
}

/** The form fields' names in the Settings grid. */
export const tierField = (kind, tier, part) => `${kind}.${tier}.${part}`;

/**
 * Validates the Settings grid (values: {"claude.S.model": "...", ...}) like the broker's
 * parseTierMapping: {mapping} or {errors: [{field, message}]} (field "codex.S.effort").
 */
export function tierMappingFromForm(values) {
  const mapping = clone(DEFAULT_TIERS);
  const errors = [];
  for (const kind of KINDS) {
    for (const tier of TIERS) {
      const model = String(values?.[tierField(kind, tier, "model")] ?? "").trim();
      const effort = String(values?.[tierField(kind, tier, "effort")] ?? "");
      if (!isModelId(model)) errors.push({ field: tierField(kind, tier, "model"), message: "Choose a model (1 to 100 printable characters)." });
      else if (kind === "agy" && !isAgyModel(model)) {
        errors.push({ field: tierField(kind, tier, "model"), message: `Choose one of ${Object.keys(AGY_MODELS).join(", ")}.` });
      }
      if (!effortFits(kind, effort, model)) {
        const efforts = kind === "agy" && isAgyModel(model) ? AGY_MODELS[model] : EFFORTS[kind];
        errors.push({ field: tierField(kind, tier, "effort"),
          message: kind === "codex" && ["xhigh", "max"].includes(effort) ? `Codex has no ${effort} effort.` : `Choose one of ${efforts.join(", ")}.` });
      }
      mapping[kind][tier] = { model, effort };
    }
  }
  return errors.length ? { errors } : { mapping };
}

/** A mapping from the broker, with defaults for what it leaves out (null when it is not an object). */
export function normalizeMapping(input) {
  if (!isRecord(input)) return null;
  const mapping = clone(DEFAULT_TIERS);
  for (const kind of KINDS) {
    for (const tier of TIERS) {
      const entry = input[kind]?.[tier];
      if (isRecord(entry) && typeof entry.model === "string" && typeof entry.effort === "string") {
        mapping[kind][tier] = { model: entry.model, effort: entry.effort };
      }
    }
  }
  return mapping;
}

/** The field a 400 {error, field} names, as a grid field ("codex.S.effort"), or null. */
export function errorField(field) {
  const match = /^(?:mapping\.)?(claude|codex|agy)\.(S|M|L)(?:\.(model|effort))?$/.exec(String(field ?? ""));
  return match ? tierField(match[1], match[2], match[3] ?? "model") : null;
}

/** The flat form values of a mapping. */
export function mappingValues(mapping) {
  const values = {};
  for (const kind of KINDS) for (const tier of TIERS) {
    values[tierField(kind, tier, "model")] = mapping?.[kind]?.[tier]?.model ?? "";
    values[tierField(kind, tier, "effort")] = mapping?.[kind]?.[tier]?.effort ?? "";
  }
  return values;
}

// ------------------------------------------------------------------ DOM

/**
 * ctx (from app.js): h, $, api, toast, fail, name, state, kindOf(actorId) (the actor's tag),
 * modelReport(actorId) (its model_config report or null), modelRows() (the /api/model-config rows).
 */
export function createTiersUI(ctx) {
  const { h, $, api, toast, name, state } = ctx;
  const tiers = { mapping: null, load: null, generation: 0 };
  /** dirty: the grid has unsaved edits (a model_tiers_set from elsewhere does not overwrite them). */
  const settings = { busy: false, request: 0, loaded: false, dirty: false };
  /** The worker the Advanced selects were filled for. */
  let assignWorker = "";

  // ---------------------------------------------------------------- the mapping

  function loadMapping(force = false) {
    if (tiers.load && !force) return tiers.load;
    const generation = ++tiers.generation;
    const load = api("/api/model-tiers").then(data => {
      if (generation !== tiers.generation) return tiers.mapping;
      tiers.mapping = normalizeMapping(data?.mapping) ?? clone(DEFAULT_TIERS);
      return tiers.mapping;
    }).catch(error => {
      if (generation === tiers.generation) tiers.load = null;
      throw error;
    });
    tiers.load = load;
    return load;
  }
  const mapping = () => tiers.mapping ?? DEFAULT_TIERS;

  // ---------------------------------------------------------------- New ticket / Assign

  const kindOf = id => workerKind(ctx.kindOf(id), ctx.sessionOf?.(id) ?? null);

  function fillAdvanced(keep = {}) {
    const worker = $("ticket-assignee").value;
    const kind = kindOf(worker);
    const report = ctx.modelReport(worker);
    const models = modelChoices(report, kind);
    const modelSelect = $("ticket-model");
    const wantedModel = keep.model ?? modelSelect.value;
    modelSelect.replaceChildren(h("option", { value: "", text: kind ? "From the tier or worker default" : "Worker default" }),
      ...models.map(choice => h("option", { value: choice.value, text: choice.label })));
    modelSelect.value = kind && models.some(choice => choice.value === wantedModel) ? wantedModel : "";
    modelSelect.disabled = !kind || !models.length;
    fillEfforts(keep.effort);
    $("ticket-advanced-note").textContent = !kind ? "Tiers and these choices apply to Claude, Codex and agy workers only."
      : !models.length ? "This worker has not reported its models; the tier decides." : "";
    assignWorker = worker;
  }

  function fillEfforts(keep) {
    const worker = $("ticket-assignee").value;
    const kind = kindOf(worker);
    const report = ctx.modelReport(worker);
    const chosen = $("ticket-model").value || assignPreview({ tier: $("ticket-tier").value }, kind, mapping(), report).result.model;
    const efforts = kind ? effortChoices(kind, report, chosen) : [];
    const select = $("ticket-effort");
    const wanted = keep ?? select.value;
    select.replaceChildren(h("option", { value: "", text: kind ? "From the tier or model default" : "Worker default" }),
      ...efforts.map(effort => h("option", { value: effort, text: effort })));
    select.value = efforts.includes(wanted) ? wanted : "";
    select.disabled = !kind || !efforts.length;
  }

  function formState() {
    return { tier: $("ticket-tier").value, model: $("ticket-model").value, effort: $("ticket-effort").value };
  }

  function updatePreview() {
    const worker = $("ticket-assignee").value;
    const { tier, model, effort } = formState();
    $("ticket-tier-hint").textContent = tierHint(tier);
    const preview = assignPreview({ tier, model, effort }, kindOf(worker), mapping(), ctx.modelReport(worker));
    $("ticket-tier-preview").textContent = worker ? preview.text : "";
    const chosen = [model && "model", effort && "effort"].filter(Boolean);
    $("ticket-advanced-summary").textContent = chosen.length ? `Advanced (${chosen.join(" and ")} set)` : "Advanced";
  }

  function onWorkerChange() {
    if ($("ticket-assignee").value === assignWorker) { updatePreview(); return; }
    fillAdvanced();
    updatePreview();
  }

  $("ticket-tier").addEventListener("change", () => { fillEfforts(); updatePreview(); });
  $("ticket-model").addEventListener("change", () => { fillEfforts(); updatePreview(); });
  $("ticket-effort").addEventListener("change", updatePreview);
  $("ticket-assignee").addEventListener("change", onWorkerChange);

  // ---------------------------------------------------------------- Settings → Model tiers

  const gridSelect = field => $("tier-grid").querySelector(`select[name="${CSS.escape(field)}"]`);

  function renderGrid(current) {
    const rows = ctx.modelRows();
    const rowKind = row => workerKind(ctx.kindOf(row?.actor), ctx.sessionOf?.(row?.actor) ?? null);
    const head = [h("span", { class: "tier-grid-corner", "aria-hidden": "true" }),
      ...TIERS.map(tier => h("span", { class: "tier-grid-head", id: `tier-head-${tier}`, text: `${tier} · ${TIER_NAMES[tier]}` }))];
    const body = KINDS.flatMap(kind => [
      h("span", { class: "tier-grid-kind", id: `tier-kind-${kind}`, text: KIND_LABELS[kind] }),
      ...TIERS.map(tier => {
        const entry = current[kind][tier];
        const modelField = tierField(kind, tier, "model");
        const effortField = tierField(kind, tier, "effort");
        const models = settingsModelChoices(kind, entry.model, rows, rowKind);
        const efforts = gridEfforts(kind, entry.model);
        const model = h("select", { name: modelField, id: `tier-${kind}-${tier}-model`, "aria-label": `${KIND_LABELS[kind]} ${tier} model`,
          "aria-describedby": `tier-error-${kind}-${tier}` }, models.map(choice => h("option", { value: choice.value, text: choice.label })));
        const effort = h("select", { name: effortField, id: `tier-${kind}-${tier}-effort`, "aria-label": `${KIND_LABELS[kind]} ${tier} effort`,
          "aria-describedby": `tier-error-${kind}-${tier}` }, efforts.map(value => h("option", { value, text: value })));
        model.value = entry.model;
        effort.value = efforts.includes(entry.effort) ? entry.effort : "";
        return h("div", { class: "tier-cell", role: "group", "aria-label": `${KIND_LABELS[kind]}, tier ${tier} (${TIER_NAMES[tier]})`,
          dataset: { kind, tier } },
          h("span", { class: "tier-cell-caption", "aria-hidden": "true", text: `${tier} · ${TIER_NAMES[tier]}` }),
          h("label", { class: "tier-field" }, h("span", { text: "Model" }), model),
          h("label", { class: "tier-field" }, h("span", { text: "Effort" }), effort),
          h("p", { class: "form-error tier-cell-error", id: `tier-error-${kind}-${tier}`, role: "alert" }));
      }),
    ]);
    $("tier-grid").replaceChildren(...head, ...body);
    settings.dirty = false;
  }

  function gridValues() {
    const values = {};
    for (const select of $("tier-grid").querySelectorAll("select")) values[select.name] = select.value;
    return values;
  }

  function clearErrors() {
    $("tier-error").textContent = "";
    for (const select of $("tier-grid").querySelectorAll("select")) select.removeAttribute("aria-invalid");
    for (const line of $("tier-grid").querySelectorAll(".tier-cell-error")) line.textContent = "";
  }

  /** Inline errors: [{field, message}]; the first invalid select gets focus. */
  function showErrors(errors) {
    let first = null;
    for (const { field, message } of errors) {
      const select = field ? gridSelect(field) : null;
      if (!select) { $("tier-error").textContent = message; continue; }
      select.setAttribute("aria-invalid", "true");
      const [kind, tier] = field.split(".");
      const line = $(`tier-error-${kind}-${tier}`);
      line.textContent = line.textContent ? `${line.textContent} ${message}` : message;
      first ??= select;
    }
    if (first) first.focus();
    else $("tier-save").focus();
  }

  function setBusy(busy) {
    settings.busy = busy;
    $("tier-fields").disabled = busy;
    $("tier-form").setAttribute("aria-busy", String(busy));
  }

  async function loadSettings() {
    const request = ++settings.request;
    $("tier-status").textContent = settings.loaded ? "" : "Loading the model tiers…";
    try {
      const current = await loadMapping(true);
      if (request !== settings.request || settings.busy) return;
      clearErrors();
      renderGrid(current);
      settings.loaded = true;
      $("tier-fields").disabled = false;
      $("tier-status").textContent = "";
    } catch (error) {
      if (request !== settings.request) return;
      $("tier-status").textContent = "";
      $("tier-error").textContent = `Could not load the model tiers. ${error.message}`;
      if (!settings.loaded) { renderGrid(DEFAULT_TIERS); $("tier-fields").disabled = true; }
    }
  }

  $("tier-reset").addEventListener("click", () => {
    if (settings.busy) return;
    clearErrors();
    renderGrid(clone(DEFAULT_TIERS));
    settings.dirty = true;
    $("tier-status").textContent = "The defaults are in the form. Save to apply them.";
  });

  $("tier-grid").addEventListener("change", event => {
    const select = event.target.closest("select");
    if (!select) return;
    settings.dirty = true;
    select.removeAttribute("aria-invalid");
    const [kind, tier, part] = select.name.split(".");
    // An agy model change refills its effort select with that model's efforts (keeping the choice when it fits).
    const effort = kind === "agy" && part === "model" ? gridSelect(tierField(kind, tier, "effort")) : null;
    if (effort) {
      const wanted = effort.value;
      const efforts = gridEfforts(kind, select.value);
      effort.replaceChildren(...efforts.map(value => h("option", { value, text: value })));
      effort.value = efforts.includes(wanted) ? wanted : "";
    }
    const line = document.getElementById(`tier-error-${kind}-${tier}`);
    if (line) line.textContent = "";
    $("tier-status").textContent = "";
  });

  $("tier-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (settings.busy) return;
    clearErrors();
    const built = tierMappingFromForm(gridValues());
    if (built.errors) { showErrors(built.errors); return; }
    setBusy(true);
    settings.request++;
    try {
      const saved = await api("/api/model-tiers", { method: "PUT", body: { mapping: built.mapping } });
      tiers.mapping = normalizeMapping(saved?.mapping) ?? built.mapping;
      tiers.generation++;
      tiers.load = Promise.resolve(tiers.mapping);
      setBusy(false);
      renderGrid(tiers.mapping);
      $("tier-status").textContent = "Saved. New tickets use these tiers when a worker claims them.";
      toast("Saved the model tiers");
    } catch (error) {
      setBusy(false);
      if (error?.status === 400) showErrors([{ field: errorField(error.data?.field), message: error.message }]);
      else $("tier-error").textContent = error.message;
    }
  });

  // ---------------------------------------------------------------- hooks

  return {
    /** The New ticket / Assign dialog opened: tier (retry keeps the ticket's), no explicit model or effort. */
    resetAssign({ tier = null } = {}) {
      $("ticket-tier").value = isTier(tier) ? tier : "";
      $("ticket-advanced").open = false;
      assignWorker = "";
      fillAdvanced({ model: "", effort: "" });
      updatePreview();
      loadMapping().then(() => { if ($("ticket-dialog").open) { fillEfforts(); updatePreview(); } }).catch(() => {});
    },
    /** The worker picker was refilled (availability, overview): keep the choices that still fit. */
    refreshAssign() {
      if (!$("ticket-dialog").open) return;
      onWorkerChange();
    },
    /** The tier, model and effort for POST /api/tickets; for another worker (a lease follow-up) only the tier. */
    assignBody(worker = $("ticket-assignee").value) {
      const form = formState();
      return tierRequestBody(worker === assignWorker ? form : { tier: form.tier });
    },
    /** The list row's tier chip and "model · effort" line. */
    listBits(ticket) {
      const chip = tierChip(ticket);
      const text = modelEffortText(ticket);
      return [
        chip ? h("span", { class: "tier-chip", dataset: { tier: chip }, title: `Tier ${chip} (${TIER_NAMES[chip]})`,
          "aria-label": `Tier ${chip}`, text: chip }) : null,
        text ? h("span", { class: "ticket-model", title: text, text }) : null,
      ];
    },
    /** The ticket detail's Model and Follow-up sections, when present. */
    detailSection(ticket) {
      const section = (title, facts) => h("section", { class: "tier-detail" }, h("h4", { text: title }),
        h("dl", { class: "facts tier-facts" }, facts.flatMap(([term, value]) =>
          [h("dt", { text: term }), h("dd", { text: value, title: value })])));
      const sections = [];
      if (showsModelSection(ticket)) sections.push(section("Model", detailFacts(ticket)));
      const cont = continueFact(ticket);
      if (cont) sections.push(section("Follow-up", [cont]));
      return sections;
    },
    setByNote: worker => setByNote(worker),
    groupLabel: row => tierGroupLabel(row),
    eventText: event => tiersEventText(event, name),
    /** Settings → Model tiers opened (or refreshed). */
    showSettings() { if (!settings.busy && !settings.dirty) loadSettings(); },
    /** A stream event: a new mapping reloads the preview's mapping and an open Settings grid. */
    onEvent(event) {
      if (event?.kind !== "model_tiers_set") return;
      loadMapping(true).then(() => { if ($("ticket-dialog").open) { fillEfforts(); updatePreview(); } }).catch(() => {});
      if (state.view !== "settings" || $("settings-tiers").hidden || settings.busy) return;
      if (settings.dirty) $("tier-status").textContent = "The tiers were changed elsewhere. Save overwrites them; reload the page to see them.";
      else loadSettings();
    },
  };
}
