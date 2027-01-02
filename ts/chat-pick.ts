// Who answers a web chat (docs/superpowers/specs/2027-01-02-web-chat-design.md, section 2): the
// admin's choice, and the rule that picks a worker for it. No database and no state in here; ts/chats.ts
// collects the candidates and acts on the result.
import { RequestError, isObject } from "./auth";
import { isFableWindow } from "./availability";
import { type ModelEntry, modelText } from "./model-config";
import type { Usage } from "./usage";

export type ChatType = "claude" | "gpt" | "gemini";
/** Gemini does not answer chats yet (C4), and Auto never picks it. */
const CHAT_TYPES: readonly ChatType[] = ["claude", "gpt"];
export type Choice = {
  level: "auto" | "type" | "named"; type: ChatType | null; worker: string | null; model: string | null; effort: string | null;
};
/** Auto takes an account only below this part of every quota window (the tickets' rule). */
export const AUTO_MAX_PERCENT = 90;
/** Chats and coordinators may use this much of an account's 5-hour window before Auto goes elsewhere. */
export const AUTO_MAX_SHARE = 25;
/** The plain chat's default per type, as far as the worker reports the model; else the worker's own default. */
const DEFAULT_MODELS: Partial<Record<ChatType, readonly string[]>> = { claude: ["claude-sonnet-5-6", "sonnet"] };
const DEFAULT_EFFORT = "medium";

export type Window = { id: string; label: string; used_percent: number; resets_at: string | null };
export type Candidate = {
  id: string; type: ChatType | null;
  /** In the design's words: Free, On a ticket, Out of quota until ..., Offline. */
  state: "free" | "busy" | "quota" | "offline";
  /** When a worker without quota can work again, if known. */
  until: string | null;
  /** Tickets waiting for it. */
  waiting: number;
  /** The fullest quota window that counts for it now; null when it reports none. */
  quota: Window | null;
  models: ModelEntry[];
  current: { model: string | null; effort: string | null };
  lane: { size: number; used: number; free: boolean };
  /** It said a moment ago that it cannot answer (too little memory, for example). */
  cooling: boolean;
  /** Estimated percent of its 5-hour window that chats and coordinators used. */
  share: number;
  /** Chats it answered lately. */
  open: number;
};
export type Wait = {
  /** lane: all answers it may write at once are taken; worker: the named worker cannot answer;
   *  type: no worker of the type can; any: no worker at all fits Auto now. */
  reason: "lane" | "worker" | "type" | "any";
  worker: string | null;
  state: Candidate["state"] | null;
  until: string | null;
  /** The page asks: wait, or switch to somebody else. */
  choose: boolean;
};
export type Pick = { worker: Candidate; model: string | null; effort: string | null };

const text = (value: unknown) => value === undefined || value === null || value === "" ? null : value;

/** Validate {level, type?, worker?, model?, effort?}; the worker and model are checked against the workers by the caller. */
export function parseChoice(value: unknown): Choice {
  if (value === undefined || value === null) return { level: "auto", type: null, worker: null, model: null, effort: null };
  if (!isObject(value)) throw new RequestError(400, "Invalid who");
  const { level } = value;
  const type = text(value.type), worker = text(value.worker), model = text(value.model), effort = text(value.effort);
  if (level !== "auto" && level !== "type" && level !== "named") throw new RequestError(400, "Invalid who.level");
  if ((level === "type") !== (type !== null)) throw new RequestError(400, "who.type goes with level 'type'");
  if ((level === "named") !== (worker !== null)) throw new RequestError(400, "who.worker goes with level 'named'");
  if (type === "gemini") throw new RequestError(400, "Gemini does not answer chats yet");
  if (type !== null && !CHAT_TYPES.includes(type as ChatType)) throw new RequestError(400, "Invalid who.type");
  if (worker !== null && typeof worker !== "string") throw new RequestError(400, "Invalid who.worker");
  if (model !== null && !modelText(model)) throw new RequestError(400, "Invalid who.model");
  if (effort !== null && (typeof effort !== "string" || !/^[a-z]{1,20}$/.test(effort))) throw new RequestError(400, "Invalid who.effort");
  return { level, type: type as ChatType | null, worker, model: model as string | null, effort };
}

/**
 * The model and effort the worker would answer with, or null when it cannot give what was asked
 * for: an explicit model or effort is never replaced. Without one the chat's default applies, and
 * null leaves it to the worker.
 */
export function modelFor(worker: Pick_<Candidate>, choice: Choice): { model: string | null; effort: string | null } | null {
  const { models, current } = worker;
  const entry = (id: string | null) => models.find(model => model.id === id);
  let chosen: ModelEntry | undefined;
  if (choice.model !== null) {
    chosen = entry(choice.model);
    if (!chosen) return null;
  } else {
    chosen = (worker.type ? DEFAULT_MODELS[worker.type] ?? [] : []).map(entry).find(Boolean);
  }
  if (choice.effort !== null) {
    if (chosen) return chosen.efforts.includes(choice.effort) ? { model: chosen.id, effort: choice.effort } : null;
    const fits = [entry(current.model), ...models].find(model => model?.efforts.includes(choice.effort!));
    return fits ? { model: fits.id, effort: choice.effort } : null;
  }
  if (!chosen) return { model: null, effort: null };
  return { model: chosen.id, effort: chosen.efforts.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : chosen.default_effort };
}
type Pick_<T extends Candidate> = { [K in "type" | "models" | "current"]: T[K] };

/** The fullest window that counts: not one that reset meanwhile, nor one the worker does not draw from. */
export function worstWindow(usage: Usage | null, model: string | null = null, now = Date.now()): Window | null {
  let worst: Window | null = null;
  for (const window of usage?.windows ?? []) {
    if (window.limiting === false || (isFableWindow(window.id) && !(model && /fable/i.test(model)))) continue;
    const used = window.resets_at !== null && Date.parse(window.resets_at) <= now ? 0 : window.used_percent;
    if (!worst || used > worst.used_percent) {
      worst = { id: window.id, label: window.label, used_percent: used, resets_at: used ? window.resets_at : null };
    }
  }
  return worst;
}

const canAnswer = (worker: Candidate) => worker.type !== null && CHAT_TYPES.includes(worker.type)
  && (worker.state === "free" || worker.state === "busy");
const hasRoom = (worker: Candidate) => worker.lane.free && !worker.cooling;
// A worker that reports no quota comes after those known to have some.
const used = (worker: Candidate) => worker.quota?.used_percent ?? AUTO_MAX_PERCENT - 0.5;
const earliest = (workers: Candidate[]) => workers.map(worker => worker.until).filter(until => until !== null)
  .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

/**
 * Pick who answers next. `current` is the worker the chat is with: it stays as long as it can
 * answer, also while its lane is full (the chat then waits). A named worker is never replaced.
 * Auto takes the lowest worst window below 90%, then the fewest open chats; a type prefers the same
 * but may use an account up.
 */
export function pick(choice: Choice, current: string | null, workers: readonly Candidate[]): Pick | { wait: Wait } {
  const take = (worker: Candidate): Pick => ({ worker, ...modelFor(worker, choice)! });
  const wait = (reason: Wait["reason"], worker: Candidate | null, until: string | null, choose: boolean): { wait: Wait } =>
    ({ wait: { reason, worker: worker?.id ?? null, state: worker?.state ?? null, until, choose } });

  if (choice.level === "named") {
    const named = workers.find(worker => worker.id === choice.worker);
    if (!named) return { wait: { reason: "worker", worker: choice.worker, state: "offline", until: null, choose: true } };
    if (!canAnswer(named) || !modelFor(named, choice)) return wait("worker", named, named.until, true);
    return hasRoom(named) ? take(named) : wait("lane", named, null, false);
  }
  const pool = workers.filter(worker => (choice.level === "auto" || worker.type === choice.type)
    && worker.type !== null && CHAT_TYPES.includes(worker.type) && modelFor(worker, choice));
  const able = pool.filter(canAnswer);
  const kept = able.find(worker => worker.id === current && !worker.cooling);
  if (kept) return kept.lane.free ? take(kept) : wait("lane", kept, null, false);
  const room = able.filter(hasRoom);
  const within = room.filter(worker => used(worker) < AUTO_MAX_PERCENT && worker.share < AUTO_MAX_SHARE);
  const best = (within.length || choice.level === "auto" ? within : room)
    .sort((a, b) => used(a) - used(b) || a.open - b.open || (a.id < b.id ? -1 : 1))[0];
  if (best) return take(best);
  if (able.some(worker => !hasRoom(worker))) return wait("lane", null, null, false);
  return wait(choice.level === "type" ? "type" : "any", null, earliest(pool), choice.level === "type");
}
