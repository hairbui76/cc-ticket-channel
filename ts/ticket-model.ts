// Goal 12: the broker's side of per-ticket model tiers. A ticket carries a tier (S, M, L) and an
// optional explicit model and effort from assign_task; at claim the broker resolves what the
// worker should run (ts/model-tiers.ts effective()) from the worker's pin kind, the operator's
// tier mapping (model_tiers) and the worker's last model-config report, stores it on the ticket
// and tells sessions that declared the "ticket-model" capability.
import { RequestError, isObject } from "./auth";
import type { Db } from "./db";
import { type ModelConfigReport, checkDesired, modelText } from "./model-config";
import {
  DEFAULT_TIERS, EFFORTS, type Effective, type Kind, type Source, type Tier, type TierMapping,
  TIERS, effective, isKind, isModelId, isTier, parseTierMapping, resolveAlias,
} from "./model-tiers";

/** The X-Ticket-Capabilities token for clients that apply a claimed ticket's model and effort (the claim's run). */
export const TICKET_MODEL = "ticket-model";

/** The tier mapping's kind of a worker from its pin kind: Claude Code (channel or headless) or Codex; else null. */
export function tierKind(pinKind: string | null | undefined): Kind | null {
  if (pinKind === "channel" || pinKind === "claude") return "claude";
  if (pinKind === "codex") return "codex";
  return null;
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
 * Claude nor Codex (Gemini, an /mcp client) takes a tier but no model or effort; Codex has no
 * xhigh or max; an effort the kind does not have is refused. With a report, the model (an alias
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
  if (kind === "codex" && (effort === "xhigh" || effort === "max")) throw new RequestError(400, `codex has no ${effort} effort`);
  if (kind && effort !== null && !EFFORTS[kind].includes(effort)) {
    throw new RequestError(400, `unknown effort for ${kind}: ${effort} (one of ${EFFORTS[kind].join(", ")})`);
  }
  if (!report) return;
  let target: string | null = null;
  if (model !== null) {
    target = resolveAlias(model, report.models);
    if (target === null || !report.models.some(entry => entry.id === target)) throw new RequestError(400, `unknown model: ${model}`);
  } else if (kind && tier) {
    const tierModel = resolveAlias(mapping[kind][tier].model, report.models);
    if (tierModel !== null && report.models.some(entry => entry.id === tierModel)) target = tierModel;
  }
  checkDesired({ model: target, effort }, report);
}

/** The claim answer's run: what the worker should run (null fields: its own default). */
export type Run = { model: string | null; effort: string | null; tier: Tier | null; source: Source };

/**
 * effective() at claim, with the re-resolution a reassignment needs: with a report, an explicit
 * model it does not list is dropped (the tier or the default decides); an effort the kind does
 * not have, or (with a report) one the chosen model does not offer, falls back to that model's
 * default_effort (or null).
 */
export function resolveRun(pinKind: string | null, stored: { tier: string | null; req_model: string | null; req_effort: string | null },
                           mapping: TierMapping, report: ModelConfigReport | null): Effective {
  const kind = tierKind(pinKind) ?? "none";
  const tier = isTier(stored.tier) ? stored.tier : null;
  let reqModel = stored.req_model;
  if (reqModel !== null && report && isKind(kind)) {
    const resolved = resolveAlias(reqModel, report.models);
    if (resolved === null || !report.models.some(entry => entry.id === resolved)) reqModel = null;
  }
  const result = effective({ tier, reqModel, reqEffort: stored.req_effort }, kind, mapping, report);
  if (!isKind(kind) || result.effort === null) return result;
  const offered = result.model === null ? undefined : report?.models.find(entry => entry.id === result.model);
  const allowed = EFFORTS[kind].includes(result.effort) && (!offered || offered.efforts.includes(result.effort));
  if (allowed) return result;
  const sources = { model: result.sources.model, effort: "default" as Source };
  return { ...result, effort: offered?.default_effort ?? null, sources, source: strongest(sources) };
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

/** Replace every model_tiers row (inside the caller's transaction). */
export async function writeTierMapping(db: Db, mapping: TierMapping): Promise<void> {
  const rows = (Object.keys(mapping) as Kind[]).flatMap(kind => TIERS.map(tier => ({ kind, tier, ...mapping[kind][tier] })));
  await db.unsafe(`INSERT INTO model_tiers(kind,tier,model,effort,updated_at)
    SELECT kind, tier, model, effort, now() FROM jsonb_to_recordset($1::text::jsonb) AS x(kind text, tier text, model text, effort text)
    ON CONFLICT (kind, tier) DO UPDATE SET model=EXCLUDED.model, effort=EXCLUDED.effort, updated_at=EXCLUDED.updated_at`,
    [JSON.stringify(rows)]);
}
