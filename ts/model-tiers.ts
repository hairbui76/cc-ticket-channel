// Model tiers: a ticket's size (S, M or L) picks a model and effort per worker kind. Pure functions,
// no imports: the broker, the adapters and the dashboard build on them.
//
// Precedence, field by field: an explicit request (reqModel, reqEffort) beats the tier mapping, and
// the tier mapping beats the client's own default (null here; for the effort, the chosen model's
// default_effort when the client reported its models).

export const TIERS = ["S", "M", "L"] as const;
export type Tier = typeof TIERS[number];
export const KINDS = ["claude", "codex", "agy"] as const;
export type Kind = typeof KINDS[number];
export type TierEntry = { model: string; effort: string };
export type TierMapping = Record<Kind, Record<Tier, TierEntry>>;
export type Source = "explicit" | "tier" | "default";

/** The efforts a mapping may name per kind. Codex has no xhigh or max; agy has no max (xhigh: AGY_MODELS). */
export const EFFORTS: Record<Kind, readonly string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["none", "minimal", "low", "medium", "high"],
  agy: ["low", "medium", "high", "xhigh"],
};

/**
 * The models an agy (Antigravity) worker runs for a ticket, by base id, and their efforts: the agy
 * adapter selects '<model>-<effort>' (the ids `agy models` lists). xhigh only for gemini-4-*.
 * Tiers, assign_task's explicit model and effort and the claim's run for agy take nothing else.
 */
export const AGY_MODELS: Readonly<Record<string, readonly string[]>> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "claude-opus-5-5": ["low", "medium", "high"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
};

export const isAgyModel = (model: unknown): model is string => typeof model === "string" && Object.hasOwn(AGY_MODELS, model);

/**
 * Whether `effort` suits `kind` (EFFORTS) and, for agy, the model it applies to: one of AGY_MODELS
 * must offer it (claude-* via agy: no xhigh). With another or no model, agy takes low, medium or
 * high only (xhigh needs a known gemini-4-* model).
 */
export function effortFits(kind: Kind, effort: string, model: string | null): boolean {
  if (!EFFORTS[kind].includes(effort)) return false;
  if (kind !== "agy") return true;
  return isAgyModel(model) ? AGY_MODELS[model].includes(effort) : effort !== "xhigh";
}

/**
 * effortFits for an effort the ticket itself asks for (assign_task's effort). For Codex the model
 * alone decides, from the worker's report (xhigh, max and whatever a new model brings): a mapping's
 * ceiling is no reason to refuse a direct request (owner, 23/12).
 */
export const requestEffortFits = (kind: Kind, effort: string, model: string | null): boolean =>
  kind === "codex" || effortFits(kind, effort, model);

export const DEFAULT_TIERS: TierMapping = {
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

export const isTier = (value: unknown): value is Tier => TIERS.includes(value as Tier);
export const isKind = (value: unknown): value is Kind => KINDS.includes(value as Kind);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const MODEL_MAX = 100;
/** 1..100 printable characters PostgreSQL can store (the same rule as model-config's modelText). */
export function isModelId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = [...value].length;
  return length >= 1 && length <= MODEL_MAX && !value.includes("\0")
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

/**
 * Validates a tier mapping (an object, or its JSON text). Kinds and tiers that it leaves out keep
 * DEFAULT_TIERS; an unknown kind, tier or field, a bad model id or an effort the kind does not
 * have (codex xhigh or max) throws an Error naming the field. An agy entry takes only AGY_MODELS
 * and their efforts.
 */
export function parseTierMapping(input: unknown): TierMapping {
  let value = input;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { throw new Error("Invalid tier mapping: not JSON"); }
  }
  if (!isRecord(value)) throw new Error("Invalid tier mapping: expected an object");
  const result = structuredClone(DEFAULT_TIERS);
  for (const [kind, tiers] of Object.entries(value)) {
    if (!isKind(kind)) throw new Error(`Invalid tier mapping: unknown kind ${JSON.stringify(kind)}`);
    if (!isRecord(tiers)) throw new Error(`Invalid tier mapping: ${kind} must be an object`);
    for (const [tier, entry] of Object.entries(tiers)) {
      const at = `${kind}.${tier}`;
      if (!isTier(tier)) throw new Error(`Invalid tier mapping: unknown tier ${JSON.stringify(at)}`);
      if (!isRecord(entry)) throw new Error(`Invalid tier mapping: ${at} must be an object`);
      const extra = Object.keys(entry).find(key => key !== "model" && key !== "effort");
      if (extra !== undefined) throw new Error(`Invalid tier mapping: unknown field ${at}.${extra}`);
      if (!isModelId(entry.model)) throw new Error(`Invalid tier mapping: ${at}.model must be 1 to 100 printable characters`);
      if (kind === "agy" && !isAgyModel(entry.model)) {
        throw new Error(`Invalid tier mapping: ${at}.model must be one of ${Object.keys(AGY_MODELS).join(", ")}`);
      }
      if (typeof entry.effort !== "string" || !effortFits(kind, entry.effort, entry.model)) {
        const efforts = kind === "agy" ? AGY_MODELS[entry.model] : EFFORTS[kind];
        throw new Error(`Invalid tier mapping: ${at}.effort must be one of ${efforts.join(", ")}`);
      }
      result[kind][tier] = { model: entry.model, effort: entry.effort };
    }
  }
  return result;
}

/** The Codex aliases and the model-id family each one stands for. */
export const ALIASES: Readonly<Record<string, "sol" | "terra">> = { "sol-latest": "sol", "terra-latest": "terra" };

/**
 * 'sol-latest' and 'terra-latest' give the highest gpt-N-sol or gpt-N-terra in `models` (versions
 * compare numerically part by part, so gpt-5.10-sol beats gpt-5.9-sol), or null when the list has
 * none. Any other id passes through unchanged. (codex-app-server's subagent roles and ticket runs use it too.)
 */
export function resolveAlias(spec: string, models: readonly (string | { id: string })[]): string | null {
  const role = Object.hasOwn(ALIASES, spec) ? ALIASES[spec] : undefined;
  if (!role) return spec;
  let newest: string | null = null;
  let version: number[] = [];
  for (const model of models) {
    const id = typeof model === "string" ? model : model.id;
    const match = /^gpt-([0-9]+(?:\.[0-9]+)*)-(sol|terra)$/.exec(id);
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

/** The part of a model-config report that effective() reads (a ModelConfigReport fits). */
export type ModelsReport = { models: readonly { id: string; efforts: readonly string[]; default_effort: string | null }[] };
export type Request = { reqModel?: string | null; reqEffort?: string | null; tier?: Tier | null };
export type Effective = {
  model: string | null;
  effort: string | null;
  tier: Tier | null;
  /** The strongest source among the fields: explicit, else tier, else default. */
  source: Source;
  sources: { model: Source; effort: Source };
};

/**
 * What a worker of `kind` should run for a ticket, field by field:
 * - model = reqModel ?? the tier's model ?? null (the client's default). With a report, an alias
 *   resolves to the newest matching model it lists (left as is when it lists none).
 * - effort = reqEffort ?? the tier's effort when the chosen model offers it (checked only when the
 *   report lists that model) ?? the chosen model's default_effort in the report ?? null.
 * Kinds without a mapping (unknown) run their own defaults: nulls and source 'default'.
 */
export function effective(request: Request, kind: string, mapping: TierMapping = DEFAULT_TIERS,
  report?: ModelsReport | null): Effective {
  const tier = isTier(request.tier) ? request.tier : null;
  if (!isKind(kind)) {
    return { model: null, effort: null, tier, source: "default", sources: { model: "default", effort: "default" } };
  }
  const tierEntry = tier ? mapping[kind][tier] : undefined;
  let model: string | null;
  let modelSource: Source;
  if (request.reqModel != null) [model, modelSource] = [request.reqModel, "explicit"];
  else if (tierEntry) [model, modelSource] = [tierEntry.model, "tier"];
  else [model, modelSource] = [null, "default"];
  if (model !== null && report) model = resolveAlias(model, report.models) ?? model;

  const offered = model === null ? undefined : report?.models.find(entry => entry.id === model);
  let effort: string | null;
  let effortSource: Source;
  if (request.reqEffort != null) [effort, effortSource] = [request.reqEffort, "explicit"];
  else if (tierEntry && (!offered || offered.efforts.includes(tierEntry.effort))) [effort, effortSource] = [tierEntry.effort, "tier"];
  else [effort, effortSource] = [offered?.default_effort ?? null, "default"];

  const sources = { model: modelSource, effort: effortSource };
  const source: Source = modelSource === "explicit" || effortSource === "explicit" ? "explicit"
    : modelSource === "tier" || effortSource === "tier" ? "tier" : "default";
  return { model, effort, tier, source, sources };
}

/** The owner's allow-list for set_worker_model: what the coordinator may set on a worker. */
export const COORDINATOR_SETTABLE: Readonly<Record<Kind, Readonly<Record<string, readonly string[]>>>> = {
  claude: { "claude-sonnet-5-5": ["medium"], "claude-opus-5-5": ["medium", "high"],
    "claude-sonnet-5-6": ["medium"], "claude-opus-5-6": ["medium", "high"] },
  codex: { "sol-latest": ["medium", "high"] },
  agy: { "gemini-4-neon": ["medium", "high"], "claude-sonnet-5-5": ["high"] },
};

export function isCoordinatorSettable(kind: string, model: string, effort: string): boolean {
  if (!isKind(kind)) return false;
  const allowed = COORDINATOR_SETTABLE[kind];
  return Object.hasOwn(allowed, model) && allowed[model].includes(effort);
}
