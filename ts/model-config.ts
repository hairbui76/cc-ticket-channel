// Model config: a worker's default model and effort. Clients report what they run and what they
// offer (POST /v1/model-config); the operator sets the desired config from the dashboard only
// (PUT /api/workers/:id/model-config); the broker stores both and pushes the desired config to
// sessions that declared the "model-config" capability. It never edits anything on a client.
import { RequestError, isObject, storableText } from "./auth";

/** The X-Ticket-Capabilities token for clients that apply pushed model configs. */
export const MODEL_CONFIG = "model-config";
/** Largest accepted report body, in bytes. */
// 100 models × (ID, label, ten efforts and default effort) × 100 characters
// × up to 12 bytes per escaped supplementary character, plus the JSON envelope.
export const MODEL_CONFIG_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_MODELS = 100;
export const MAX_EFFORTS = 10;
export const MAX_SUBAGENTS = 8;
const ROLE_MAX = 40;
const TEXT_MAX = 100;
const FUTURE_SLACK_MS = 10 * 60 * 1000;
export const APPLIES = ["next_turn", "live", "restart"] as const;

export type ModelChoice = { model: string | null; effort: string | null };
export type ModelEntry = { id: string; label: string; efforts: string[]; default_effort: string | null };
export type SubagentConfig = { role: string; model: string; effort: string | null };
export type ModelConfigReport = {
  current: ModelChoice;
  models: ModelEntry[];
  applies: typeof APPLIES[number];
  applied_request_id: string | null;
  observed_at: string;
  subagents?: SubagentConfig[];
  /** The Claude worker's session sandbox (Goal 11 phase 2b): on, or off with the switch that turned it off. */
  sandbox?: "on" | "off";
  sandbox_by?: "flag" | "env";
};
/** The operator's override; a null field means "the client's own default". */
export type DesiredConfig = ModelChoice & { updated_at: string };
export type ModelConfigStatus = "in_sync" | "pending" | "restart" | "unsupported" | "offline";
/** What list_workers and the dashboard's Worker carry. */
export type ModelConfigSummary = {
  desired: ModelChoice | null; current: ModelChoice | null; status: ModelConfigStatus; subagents: SubagentConfig[];
  /**
   * Who made the last model_config_set for this actor: 'master' (the --coordinator actor, before
   * set_worker_model became admin only), 'operator' (the dashboard), an admin's ID, or nobody yet.
   */
  set_by: string | null;
  /** The last report's sandbox fields (null when it sent none). */
  sandbox: "on" | "off" | null; sandbox_by: "flag" | "env" | null;
};

const bad = (field: string) => new RequestError(400, `Invalid model-config field: ${field}`);

/** 1..100 printable characters that the database can store. */
export function modelText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = [...value].length;
  return length >= 1 && length <= TEXT_MAX && storableText(value) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function text(value: unknown, field: string): string {
  if (!modelText(value)) throw bad(field);
  return value;
}

function nullableText(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : text(value, field);
}

function isoTime(value: unknown, field: string, now: number): string {
  if (typeof value !== "string" || value.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) throw bad(field);
  const ms = Date.parse(value);
  if (Number.isNaN(ms) || ms > now + FUTURE_SLACK_MS) throw bad(field);
  return new Date(ms).toISOString();
}

function choice(value: unknown, field: string): ModelChoice {
  if (!isObject(value)) throw bad(field);
  return { model: nullableText(value.model, `${field}.model`), effort: nullableText(value.effort, `${field}.effort`) };
}

function entry(value: unknown, index: number): ModelEntry {
  const at = (name: string) => `models[${index}].${name}`;
  if (!isObject(value)) throw bad(`models[${index}]`);
  const efforts = value.efforts === undefined ? [] : value.efforts;
  if (!Array.isArray(efforts) || efforts.length > MAX_EFFORTS) throw bad(at("efforts"));
  const list = efforts.map((effort, i) => text(effort, `${at("efforts")}[${i}]`));
  if (new Set(list).size !== list.length) throw bad(at("efforts"));
  const defaultEffort = nullableText(value.default_effort, at("default_effort"));
  if (defaultEffort !== null && !list.includes(defaultEffort)) throw bad(at("default_effort"));
  return { id: text(value.id, at("id")), label: text(value.label, at("label")), efforts: list, default_effort: defaultEffort };
}

function subagents(value: unknown): SubagentConfig[] {
  if (!Array.isArray(value) || value.length > MAX_SUBAGENTS) throw bad("subagents");
  const roles = new Set<string>();
  return Array.from(value, (member, index) => {
    const field = `subagents[${index}]`;
    if (!isObject(member) || Object.keys(member).some(key => key !== "role" && key !== "model" && key !== "effort")) {
      throw bad(field);
    }
    const role = text(member.role, `${field}.role`);
    if ([...role].length > ROLE_MAX || roles.has(role)) throw bad(`${field}.role`);
    roles.add(role);
    return { role, model: text(member.model, `${field}.model`),
      effort: member.effort === null ? null : text(member.effort, `${field}.effort`) };
  });
}

/**
 * Validate a client's report: current {model, effort} (each a string or null), at most 100 models
 * with unique IDs, each with at most 10 unique efforts (empty: no effort setting) and a
 * default_effort among them or null, applies, applied_request_id and observed_at (ISO, at most
 * 10 minutes ahead). Strings are 1..100 printable characters. An optional subagent list has
 * at most eight entries with unique roles of 1..40 printable characters and an explicit effort
 * (a string or null). An optional sandbox is "on" or "off"; sandbox_by ("flag" or "env", the
 * switch that turned it off) is kept only with "off". Unknown top-level fields are dropped.
 */
export function parseModelConfigReport(body: unknown, now = Date.now()): ModelConfigReport {
  if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
  const current = choice(body.current, "current");
  if (!Array.isArray(body.models) || body.models.length > MAX_MODELS) throw bad("models");
  const models = body.models.map(entry);
  if (new Set(models.map(m => m.id)).size !== models.length) throw bad("models");
  if (typeof body.applies !== "string" || !(APPLIES as readonly string[]).includes(body.applies)) throw bad("applies");
  return {
    current, models, applies: body.applies as ModelConfigReport["applies"],
    applied_request_id: nullableText(body.applied_request_id, "applied_request_id"),
    observed_at: isoTime(body.observed_at, "observed_at", now),
    ...(body.subagents === undefined ? {} : { subagents: subagents(body.subagents) }),
    ...sandbox(body),
  };
}

function sandbox(body: Record<string, unknown>): Pick<ModelConfigReport, "sandbox" | "sandbox_by"> {
  if (body.sandbox === undefined || body.sandbox === null) return {};
  if (body.sandbox !== "on" && body.sandbox !== "off") throw bad("sandbox");
  if (body.sandbox === "on") return { sandbox: "on" };
  const by = body.sandbox_by ?? null;
  if (by !== null && by !== "flag" && by !== "env") throw bad("sandbox_by");
  return { sandbox: "off", ...(by === null ? {} : { sandbox_by: by }) };
}

/** Read and validate a POST /v1/model-config body (at most MODEL_CONFIG_MAX_BYTES). */
export async function readModelConfig(request: Request): Promise<ModelConfigReport> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MODEL_CONFIG_MAX_BYTES) throw new RequestError(413, "Model config report too large");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MODEL_CONFIG_MAX_BYTES) throw new RequestError(413, "Model config report too large");
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RequestError(400, "Invalid JSON"); }
  return parseModelConfigReport(body);
}

/** The PUT body's shape: {model, effort}, each a string or null (absent means null); nothing else. */
export function parseDesired(body: unknown): ModelChoice {
  if (!isObject(body)) throw new RequestError(400, "Expected a JSON object");
  for (const key of Object.keys(body)) if (key !== "model" && key !== "effort") throw new RequestError(400, `Unknown field: ${key}`);
  for (const key of ["model", "effort"] as const) {
    const value = body[key];
    if (value !== undefined && value !== null && !modelText(value)) {
      throw new RequestError(400, `${key} must be null or 1..100 printable characters`);
    }
  }
  return { model: (body.model as string | null | undefined) ?? null, effort: (body.effort as string | null | undefined) ?? null };
}

/**
 * Check a desired config against the actor's last report: the model must be one it reported, and
 * the effort one of that model's efforts. Without a model, the effort is checked against the
 * model the client runs now, or, when that one is not in its list, against every reported effort.
 */
export function checkDesired(desired: ModelChoice, report: ModelConfigReport | null): void {
  if (!report) throw new RequestError(409, "worker has not reported its models");
  const byId = new Map(report.models.map(m => [m.id, m]));
  if (desired.model !== null && !byId.has(desired.model)) throw new RequestError(400, `unknown model: ${desired.model}`);
  if (desired.effort === null) return;
  const target = byId.get(desired.model ?? report.current.model ?? "");
  if (target) {
    if (!target.efforts.length) throw new RequestError(400, `model ${target.id} has no effort setting`);
    if (!target.efforts.includes(desired.effort)) throw new RequestError(400, `unknown effort for ${target.id}: ${desired.effort}`);
  } else if (!report.models.some(m => m.efforts.includes(desired.effort!))) {
    throw new RequestError(400, `unknown effort: ${desired.effort}`);
  }
}

/** The current choice satisfies the desired one: every non-null desired field is equal. */
export function satisfies(current: ModelChoice, desired: ModelChoice): boolean {
  return (desired.model === null || current.model === desired.model) && (desired.effort === null || current.effort === desired.effort);
}

/**
 * offline: not online. unsupported: online without the model-config capability. in_sync: no
 * desired config, or the reported current satisfies it. restart: it does, but the client said it
 * applies on restart. pending: the desired config is not applied yet.
 */
export function modelConfigStatus(input: { online: boolean; capable: boolean; desired: ModelChoice | null;
                                           report: ModelConfigReport | null }): ModelConfigStatus {
  if (!input.online) return "offline";
  if (!input.capable) return "unsupported";
  if (!input.desired) return "in_sync";
  if (input.report && satisfies(input.report.current, input.desired)) return input.report.applies === "restart" ? "restart" : "in_sync";
  return "pending";
}
