// ask_master (Goal 12): a worker asks the coordinator ("master") a question about its running
// ticket; the coordinator (answer_question) or the operator (the dashboard API) answers it. The
// broker side lives in ts/core.ts; this module holds the limits, the argument checks and the row
// and push shapes. Table: ticket_questions (migration 13).
import { RequestError } from "./auth";
import { iso } from "./db";

/** The capability a worker session declares to receive {kind:"answer"} pushes (and to ask at all). */
export const ASK_MASTER = "ask-master";
/** The capability a coordinator session declares to receive {kind:"question"} pushes. */
export const QUESTIONS = "questions";

export const QUESTION_BODY_MAX = 2000;
export const ANSWER_BODY_MAX = 4000;
/** At most one open question per ticket, this many per ticket in all. */
export const QUESTIONS_PER_TICKET = 5;
/** At most this many questions per worker in any rolling hour. */
export const QUESTIONS_PER_HOUR = 12;
/** A worker's questions are at least this far apart (any ticket). */
export const QUESTION_SPACING_SECONDS = 30;
/** wait_seconds: how long the worker means to wait for the answer (wait_until = asked_at + it); 0 = do not wait. */
export const WAIT_DEFAULT_SECONDS = 300;
export const WAIT_MIN_SECONDS = 0;
export const WAIT_MAX_SECONDS = 900;
/** The worker_question notice for a question master could take: once it is unanswered this long. */
export const QUESTION_NOTICE_MINUTES = 10;
export const DELIVERED_HOW = ["live", "late", "attached"] as const;
export type DeliveredHow = typeof DELIVERED_HOW[number];
/** Why a question was closed unanswered: its ticket finished, or the operator stopped or reset it, or the session was released. */
export type CloseReason = "finished" | "stopped" | "reset" | "released";

/** Whether master could take the question when it was asked (stored on question_asked as data.master_state). */
export type MasterState = "connected" | "offline" | "incapable";

export type Question = {
  id: number; ticket_id: string; worker: string; body: string; asked_at: string; wait_until: string;
  status: "open" | "answered" | "closed"; answer: string | null; answered_by: string | null; answered_at: string | null;
  delivered_at: string | null; delivered_how: DeliveredHow | null;
  /** When the worker_question notice about it went out, or null. */
  notified_at: string | null;
};

export function questionRow(row: any): Question {
  return {
    id: Number(row.id), ticket_id: row.ticket_id, worker: row.worker, body: row.body,
    asked_at: iso(row.asked_at)!, wait_until: iso(row.wait_until)!, status: row.status,
    answer: row.answer ?? null, answered_by: row.answered_by ?? null, answered_at: iso(row.answered_at),
    delivered_at: iso(row.delivered_at), delivered_how: row.delivered_how ?? null, notified_at: iso(row.notified_at),
  };
}

/** The push to the coordinator's session (capability QUESTIONS). body is the worker's text: untrusted data. */
export type QuestionEvent = {
  kind: "question"; ticket_id: string; question_id: number; worker: string; body: string; wait_until: string;
};
/** The push to the asking worker's session (capability ASK_MASTER). */
export type AnswerEvent = { kind: "answer"; question_id: number; ticket_id: string; body: string };

export const questionEvent = (q: Question): QuestionEvent =>
  ({ kind: "question", ticket_id: q.ticket_id, question_id: q.id, worker: q.worker, body: q.body, wait_until: q.wait_until });
export const answerEvent = (q: Question): AnswerEvent =>
  ({ kind: "answer", question_id: q.id, ticket_id: q.ticket_id, body: q.answer ?? "" });

/** A refusal that also carries fields for the caller (the open question's id, retry_after). */
export class QuestionError extends RequestError {
  constructor(status: number, message: string, readonly extra: Record<string, unknown>) { super(status, message); }
}

/** wait_seconds: absent means WAIT_DEFAULT_SECONDS, else an integer WAIT_MIN_SECONDS..WAIT_MAX_SECONDS (0: the worker does not wait). */
export function waitSeconds(value: unknown): number {
  if (value === undefined || value === null) return WAIT_DEFAULT_SECONDS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < WAIT_MIN_SECONDS || value > WAIT_MAX_SECONDS) {
    throw new RequestError(400, `wait_seconds must be an integer ${WAIT_MIN_SECONDS}..${WAIT_MAX_SECONDS}`);
  }
  return value;
}

/** question_id: a positive safe integer (a JSON number), as list and push carry it. */
export function questionId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RequestError(400, "Expected question_id, a positive integer");
  }
  return value;
}

export function deliveredHow(value: unknown): DeliveredHow {
  if (typeof value !== "string" || !(DELIVERED_HOW as readonly string[]).includes(value)) {
    throw new RequestError(400, "how must be live, late or attached");
  }
  return value as DeliveredHow;
}

/** ask_master's answer when the ticket's coordinator cannot take the question now. */
export const MASTER_UNAVAILABLE = "The coordinator that owns this ticket cannot receive questions right now (it is offline, "
  + "or its client does not take them). The question is stored and an admin may answer it, but do not wait for an answer: "
  + "continue with your best judgment and state your assumption in the result. An answer that still comes is pushed to you.";
