// Goal 12: the broker's side of per-ticket model tiers. A ticket carries a tier (S, M, L) and an
// optional explicit model and effort from assign_task; at claim the broker resolves what the
// worker should run (ts/model-tiers.ts effective()) from the worker's pin kind, the operator's
// tier mapping (model_tiers) and the worker's last model-config report, stores it on the ticket
// and tells sessions that declared the "ticket-model" capability.
import { RequestError, isObject } from "./auth";
import type { Db } from "./db";
import { type ModelConfigReport, checkDesired, modelText } from "./model-config";
import {
  AGY_MODELS, DEFAULT_TIERS, EFFORTS, type Effective, type Kind, type Source, type Tier, type TierMapping,
  TIERS, effective, effortFits, isAgyModel, isKind, isModelId, isTier, parseTierMapping, requestEffortFits, resolveAlias,
} from "./model-tiers";

/** The X-Ticket-Capabilities token for clients that apply a claimed ticket's model and effort (the claim's run). */
export const TICKET_MODEL = "ticket-model";

/**
 * The tier mapping's kind of a worker from its pin kind: Claude Code (channel or headless), Codex,
 * or agy for a gemini pin (both gemini-worker profiles pin 'gemini'; only the agy profile declares
 * "ticket-model", so a Gemini CLI session still claims without a run); else null.
 */
export function tierKind(pinKind: string | null | undefined): Kind | null {
  if (pinKind === "channel" || pinKind === "claude") return "claude";
  if (pinKind === "codex") return "codex";
  if (pinKind === "gemini") return "agy";
  return null;
}

const AGY_LIST = Object.entries(AGY_MODELS).map(([model, efforts]) => `${model} ${efforts.join("|")}`).join(", ");

/** Goal 28: a goal ID (migration 18's CHECK): 1 to 64 of [A-Za-z0-9._-]. */
export const GOAL_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** Goal 28: the goal prefix of a ticket ID such as 'g28-1' (goalOf's fallback, display only; at most 64 characters, a valid goal). */
const DERIVED_GOAL = /^(g\d{1,63})-/;

/**
 * Goal 28: a ticket's goal for display and grouping: its stored goal, else the 'gNN' prefix of its
 * ID ('g28-1' -> 'g28'), else null. Idempotent on a ticket whose goal is already goalOf's.
 */
export function goalOf(ticket: { id: string; goal?: string | null }): string | null {
  return ticket.goal ?? DERIVED_GOAL.exec(ticket.id)?.[1] ?? null;
}

/** Goal 28: assign_task's optional goal and size, as stored. */
export type GoalSize = { goal: string | null; size: Tier | null };

/** Shape checks of assign_task's goal and size (absent or null means none), else 400. */
export function parseGoalSize(args: Record<string, unknown>): GoalSize {
  const goal = args.goal ?? null;
  if (goal !== null && (typeof goal !== "string" || !GOAL_ID.test(goal))) {
    throw new RequestError(400, "goal must be 1 to 64 characters of A-Z, a-z, 0-9, '.', '_' or '-'");
  }
  const size = args.size ?? null;
  if (size !== null && !isTier(size)) throw new RequestError(400, "size must be S, M or L");
  return { goal: goal as string | null, size: size as Tier | null };
}

/** assign_task's optional tier, model and effort, as stored (req_model, req_effort). */
export type TicketRequest = { tier: Tier | null; model: string | null; effort: string | null };

/** Shape checks of assign_task's tier, model and effort (absent or null means none). */
export function parseTicketRequest(args: Record<string, unknown>): TicketRequest {
  const tier = args.tier ?? null;
  if (tier !== null && !isTier(tier)) throw new RequestError(400, "tier must be S, M or L");
  const model = args.model ?? null;
  if (model !== null && !isModelId(model)) throw new RequestError(400, "model must be 1 to 100 printable characters");
  const effort = args.effort ?? null;
  if (effort !== null && !modelText(effort)) throw new RequestError(400, "effort must be 1 to 100 printable characters");
  return { tier: tier as Tier | null, model: model as string | null, effort: effort as string | null };
}

/**
 * Checks an explicit model or effort against the worker: pinKind is its pin's kind (null when it
 * has no pin, so the kind is unknown and only the report is checked). A worker that is neither
 * Claude, Codex nor agy (an /mcp client) takes a tier but no model or effort; an effort
 * Claude or agy does not have is refused, and Codex takes any that the model offers. An agy worker takes only AGY_MODELS and
 * their efforts (xhigh only for gemini-4-*: checked against the explicit model, else the tier's,
 * else the one it reports running). With a report, the model (an alias
 * resolved against it) must be one it lists, and the effort one that the model offers (the
 * tier's model when no model is sent, else the current one: checkDesired's rules).
 */
export function checkTicketRequest(worker: string, pinKind: string | null, request: TicketRequest,
                                   report: ModelConfigReport | null, mapping: TierMapping): void {
  const { model, effort, tier } = request;
  if (model === null && effort === null) return;
  const kind = tierKind(pinKind);
  if (pinKind !== null && kind === null) {
    throw new RequestError(400, `${worker} is a ${pinKind} worker: it takes a tier but no model or effort`);
  }
  if (kind && kind !== "codex" && effort !== null && !EFFORTS[kind].includes(effort)) {
    throw new RequestError(400, `unknown effort for ${kind}: ${effort} (one of ${EFFORTS[kind].join(", ")})`);
  }
  if (kind === "agy") {
    if (model !== null && !isAgyModel(model)) {
      throw new RequestError(400, `${worker} is an agy worker: model ${model} is not allowed (allowed: ${AGY_LIST})`);
    }
    // An agy tier model outside AGY_MODELS is dropped at claim (resolveRun): the current model then.
    const tierModel = tier && isAgyModel(mapping.agy[tier].model) ? mapping.agy[tier].model : null;
    const effortModel = model ?? tierModel ?? report?.current.model ?? null;
    if (effort !== null && !effortFits("agy", effort, effortModel)) {
      throw new RequestError(400, `${worker} is an agy worker: ${effortModel ?? "an unknown model"} has no ${effort} effort (allowed: ${AGY_LIST})`);
    }
  }
  if (!report) return;
  let target: string | null = null;
  if (model !== null) {
    target = resolveAlias(model, report.models);
    if (target === null || !report.models.some(entry => entry.id === target)) throw new RequestError(400, `unknown model: ${model}`);
  } else if (kind && tier && (kind !== "agy" || isAgyModel(mapping.agy[tier].model))) {
    // The effort applies to the model the claim would run: the tier's. When the report does not
    // list it, the claim still runs it (resolveRun), so only the kind's rules apply, not the
    // current model's efforts.
    const tierModel = mapping[kind][tier].model;
    const resolved = resolveAlias(tierModel, report.models);
    if (resolved !== null && report.models.some(entry => entry.id === resolved)) target = resolved;
    else {
      if (effort !== null && !requestEffortFits(kind, effort, tierModel)) {
        throw new RequestError(400, `${worker}: tier ${tier}'s model ${tierModel} has no ${effort} effort`);
      }
      return;
    }
  }
  checkDesired({ model: target, effort }, report);
}

/** The claim answer's run: what the worker should run (null fields: its own default). */
export type Run = { model: string | null; effort: string | null; tier: Tier | null; source: Source };

/** resolveRun's answer: effective() plus the explicit model it dropped, if any (logged on the claimed event). */
export type Resolved = Effective & { dropped: { model: string; reason: string } | null };

/**
 * effective() at claim, with the re-resolution a reassignment needs (assign_task accepts any model
 * for a worker that never reported, and reassign_task keeps it):
 * - an explicit model is dropped unless the claiming worker's report lists it (an alias resolved
 *   against it); without a report it is always dropped. The tier or the default then decides, and
 *   the sources say so. `dropped` names the model and why. A kind without a tier mapping (no pin,
 *   /mcp) drops it too (reason "kind without mapping") and runs its own defaults. For agy the model
 *   must also be one of AGY_MODELS (a reassigned ticket may carry another kind's model).
 * - the effort must be one the kind has (Codex: above high only when the ticket itself asks for
 *   it; agy: the model's AGY_MODELS efforts) and, with a report, one the chosen model offers (with no model chosen, the model the
 *   worker runs now; the agy check uses the same model). Otherwise it falls
 *   back to the tier's effort, then to that model's default_effort (the chosen one's; with none
 *   chosen and an effort asked for, the current one's), each under the same checks, then to null
 *   (the client's own default).
 */
export function resolveRun(pinKind: string | null, stored: { tier: string | null; req_model: string | null; req_effort: string | null },
                           mapping: TierMapping, report: ModelConfigReport | null, worker = "the worker"): Resolved {
  const kind = tierKind(pinKind) ?? "none";
  const tier = isTier(stored.tier) ? stored.tier : null;
  // A kind without a tier mapping (none) runs its own defaults: an explicit model is dropped too.
  if (!isKind(kind)) {
    const dropped = stored.req_model === null ? null : { model: stored.req_model, reason: "kind without mapping" };
    return { ...effective({ tier }, kind, mapping, report), dropped };
  }
  let reqModel = stored.req_model;
  let dropped: Resolved["dropped"] = null;
  if (reqModel !== null && kind === "agy" && !isAgyModel(reqModel)) {
    dropped = { model: reqModel, reason: "not an agy model" };
    reqModel = null;
  }
  if (reqModel !== null) {
    const resolved = report ? resolveAlias(reqModel, report.models) : null;
    if (!report) dropped = { model: reqModel, reason: `${worker} has not reported its models` };
    else if (resolved === null || !report.models.some(entry => entry.id === resolved)) {
      dropped = { model: reqModel, reason: `not in ${worker}'s model report` };
    }
    if (dropped) reqModel = null;
  }
  const result = effective({ tier, reqModel, reqEffort: stored.req_effort }, kind, mapping, report);
  // The database takes any model id for an agy tier: one outside AGY_MODELS is dropped (logged) and
  // the worker runs its current model.
  if (kind === "agy" && result.sources.model === "tier" && !isAgyModel(result.model)) {
    const reason = `tier ${tier}'s model ${result.model} is not an agy model`;
    dropped = dropped ? { model: dropped.model, reason: `${dropped.reason}; ${reason}` } : { model: result.model ?? "", reason };
    result.model = null;
    result.sources.model = "default";
  }
  // The model the effort applies to: the chosen one, else the one the worker runs now.
  const target = result.model ?? report?.current.model ?? null;
  const offered = target === null ? undefined : report?.models.find(entry => entry.id === target);
  const fits = (effort: string | null | undefined, rule = effortFits): effort is string =>
    effort != null && rule(kind, effort, target) && (!offered || offered.efforts.includes(effort));
  // default_effort: the chosen model's; with none chosen, the current model's only when an effort
  // was asked for (a ticket that asks for nothing keeps the worker's own effort: null).
  const fallback = result.model !== null || stored.req_effort !== null ? offered?.default_effort : null;
  const chain: [string | null | undefined, Source][] = [
    [stored.req_effort, "explicit"], [tier ? mapping[kind][tier].effort : null, "tier"], [fallback, "default"]];
  const [effort, effortSource] = chain.find(([candidate, source]) => fits(candidate, source === "explicit" ? requestEffortFits : effortFits)) ?? [null, "default" as Source];
  const sources = { model: result.sources.model, effort: effortSource };
  return { ...result, effort: effort ?? null, sources, source: strongest(sources), dropped };
}

const strongest = (sources: { model: Source; effort: Source }): Source =>
  sources.model === "explicit" || sources.effort === "explicit" ? "explicit"
    : sources.model === "tier" || sources.effort === "tier" ? "tier" : "default";

/** The model_tiers rows as a mapping (rows that are missing keep DEFAULT_TIERS). */
export async function readTierMapping(db: Db): Promise<{ mapping: TierMapping; updated_at: string | null }> {
  const rows = await db`SELECT kind, tier, model, effort, updated_at FROM model_tiers`;
  const mapping = structuredClone(DEFAULT_TIERS);
  let updated: Date | null = null;
  for (const row of rows as any[]) {
    if (!isKind(row.kind) || !isTier(row.tier)) continue;
    mapping[row.kind as Kind][row.tier as Tier] = { model: row.model, effort: row.effort };
    if (!updated || row.updated_at > updated) updated = row.updated_at;
  }
  return { mapping, updated_at: updated ? updated.toISOString() : null };
}

/** A 400 whose JSON body also names the offending field ({error, field}). */
export class FieldError extends RequestError {
  /** errorBody (ts/leases.ts) adds it to the JSON body. */
  readonly extra: { field: string };
  constructor(message: string, readonly field: string) {
    super(400, message);
    this.extra = { field };
  }
}

/**
 * PUT /api/model-tiers' body: exactly {mapping}, checked by parseTierMapping (kinds and tiers it
 * leaves out keep the defaults). A bad value is a FieldError naming it, like "codex.S.effort".
 */
export function parseTierBody(body: unknown): TierMapping {
  if (!isObject(body) || Object.keys(body).some(key => key !== "mapping") || !isObject(body.mapping)) {
    throw new FieldError("Invalid tier mapping: expected {mapping: {...}}", "mapping");
  }
  try { return parseTierMapping(body.mapping); }
  catch (error) {
    const message = error instanceof Error ? error.message : "Invalid tier mapping";
    const match = /^Invalid tier mapping: (?:unknown kind "(.*)"|unknown tier "(.*)"|unknown field (\S+)|(\S+) must be)/.exec(message);
    throw new FieldError(message, match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4] ?? "mapping");
  }
}

/** Replace the model_tiers rows of `kinds` (default: all; inside the caller's transaction). */
export async function writeTierMapping(db: Db, mapping: TierMapping, kinds = Object.keys(mapping) as Kind[]): Promise<void> {
  const rows = kinds.flatMap(kind => TIERS.map(tier => ({ kind, tier, ...mapping[kind][tier] })));
  await db.unsafe(`INSERT INTO model_tiers(kind,tier,model,effort,updated_at)
    SELECT kind, tier, model, effort, now() FROM jsonb_to_recordset($1::text::jsonb) AS x(kind text, tier text, model text, effort text)
    ON CONFLICT (kind, tier) DO UPDATE SET model=EXCLUDED.model, effort=EXCLUDED.effort, updated_at=EXCLUDED.updated_at`,
    [JSON.stringify(rows)]);
}
