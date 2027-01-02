// ask_master questions (Goal 12) in the dashboard: the ticket detail's Questions section with the
// operator's answer form, the ticket list's open-question chip, the Overview's open-question row,
// and the History and timeline text of question_asked, question_answered, question_closed,
// question_delivered and a claimed event's model_dropped. app.js mounts it at the hooks marked
// "g12 questions". The list and the detail never wait for the questions: load and loadOpen say
// whether what they show changed, and app.js redraws then: the list, or only the detail's Questions
// section, in place (refreshSection), never the rest of the detail and its message composer.
//
// A question's body is the worker's output and an answer is free text: both are only ever set as
// text (h's text prop, textContent), never parsed as HTML. The API is /api/questions (read) and
// /api/questions/:id/answer (write); see ts/dashboard.ts and ts/questions.ts.

/** The broker's limit on an answer (ts/questions.ts ANSWER_BODY_MAX), in characters (code points). */
export const ANSWER_MAX = 4000;
export const QUESTION_EVENTS = ["question_asked", "question_answered", "question_closed", "question_delivered"];
export const QUESTION_STATUS = { open: "Open", answered: "Answered", closed: "Closed" };

const firstLine = text => (text ?? "").split("\n").find(line => line.trim()) ?? "";
const plain = id => id;
/** Display names: the operator (not an actor, so the app's name() leaves it as is) reads "Operator". */
const naming = name => id => (id === "operator" ? "Operator" : name(id));
const characters = text => [...text].length;

/**
 * How the answer reached the worker (delivered_how): live while it waited, late as a message after its wait, or
 * attached (nothing was sent: the worker's session had ended or could not take it; docs/ask-master.md).
 */
export const DELIVERED = {
  live: "Delivered live, while the worker waited",
  late: "Delivered late, after the worker stopped waiting",
  attached: "Attached to the ticket, not sent: the worker's session had ended or could not take it",
};
/** question_delivered's History line, by how. */
const DELIVERED_EVENT = {
  live: (worker, id) => `${worker} got the answer to question ${id} live, while it waited`,
  late: (worker, id) => `${worker} got the answer to question ${id} late, as a message after its wait`,
  attached: (worker, id) => `The answer to ${worker}'s question ${id} was attached to the ticket, not sent: the worker's session had ended or could not take it`,
};
/** Why a question was closed unanswered (question_closed data.reason). */
export const CLOSE_REASONS = {
  finished: "its ticket finished",
  stopped: "the operator stopped the ticket",
  reset: "the worker's session was reset",
  released: "the worker's session was released",
};
const MASTER_STATES = { offline: "master was offline", incapable: "master's client does not take questions" };

/**
 * The answer form's request body, or the inline error. Blank is refused; the limit counts code
 * points, as the broker does. The text is sent as typed, without its outer blank lines and spaces.
 */
export function answerBody(text) {
  const body = String(text ?? "").trim();
  if (!body) return { error: "Write an answer first." };
  const length = characters(body);
  if (length > ANSWER_MAX) return { error: `The answer is ${length} characters; at most ${ANSWER_MAX}.` };
  return { body: { body } };
}

/** The counter under the answer box. */
export const answerCount = text => `${characters(String(text ?? "").trim())} / ${ANSWER_MAX}`;

/** The inline text for a failed POST /api/questions/:id/answer: the broker's message, or a fallback. */
export function answerError(error) {
  return typeof error?.message === "string" && error.message ? error.message : "The answer was not sent.";
}

/** A claimed event's dropped model ("requested model X dropped: <reason>"), or null. */
export function droppedText(event) {
  const d = event?.kind === "claimed" ? event.data ?? {} : {};
  return d.model_dropped ? `requested model ${d.model_dropped} dropped: ${d.reason ?? "no reason given"}` : null;
}

/**
 * The text of a question event, or of a claimed event that dropped the requested model; null for
 * any other event (the caller falls back to its own text). name maps actor IDs to display names.
 */
export function questionEventText(event, actorName = plain) {
  const name = naming(actorName);
  const d = event?.data ?? {};
  const id = d.question_id ?? "?";
  switch (event?.kind) {
    case "question_asked": {
      const master = MASTER_STATES[d.master_state];
      return `${name(d.worker ?? event.actor)} asked question ${id}${master ? ` (${master})` : ""}: ${firstLine(d.body)}`;
    }
    case "question_answered":
      return `${name(d.by ?? event.actor)} answered ${name(d.worker ?? "?")}'s question ${id}${d.late ? " (late: after the worker's wait)" : ""}`;
    case "question_closed":
      return `Question ${id} from ${name(d.worker ?? "?")} closed unanswered: ${CLOSE_REASONS[d.reason] ?? d.reason ?? "?"}`;
    case "question_delivered": {
      const worker = name(d.worker ?? event.actor ?? "?");
      return Object.hasOwn(DELIVERED_EVENT, d.how) ? DELIVERED_EVENT[d.how](worker, id)
        : `The answer to ${worker}'s question ${id} was delivered (${d.how ?? "?"})`;
    }
    case "claimed": {
      const dropped = droppedText(event);
      return dropped ? dropped[0].toUpperCase() + dropped.slice(1) : null;
    }
    default:
      return null;
  }
}

/** The times of one question: [label, ISO time or null, the actor it was by or ""]. */
export function questionTimes(q, now = Date.now()) {
  const waited = q.wait_until && q.asked_at && Date.parse(q.wait_until) > Date.parse(q.asked_at);
  const times = [["Asked", q.asked_at, ""]];
  times.push(!waited ? ["Did not wait", null, ""] : [Date.parse(q.wait_until) > now ? "Wait ends" : "Wait ended", q.wait_until, ""]);
  if (q.answered_at) times.push(["Answered", q.answered_at, q.answered_by ?? ""]);
  if (q.delivered_at) times.push(["Delivered", q.delivered_at, ""]);
  return times;
}

/** The delivery line of an answered question. */
export function deliveredText(q) {
  if (q.status !== "answered") return "";
  if (!q.delivered_how) return "Not yet delivered to the worker";
  return DELIVERED[q.delivered_how] ?? `Delivered (${q.delivered_how})`;
}

/** The list chip's title for a ticket's open question. */
export const chipTitle = (q, name = plain) => `Open question from ${naming(name)(q.worker)}: ${firstLine(q.body)}`;

/** The Overview row's text for the open-question count, or null when there are none. */
export function overviewText(count) {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1) return null;
  return { title: n === 1 ? "1 open question" : `${n} open questions`,
    detail: n === 1 ? "A worker waits for an answer. Open its ticket to answer." : "Workers wait for answers. Open their tickets to answer." };
}

/** The ticket detail's Questions section (its element ID). */
const SECTION = "detail-questions-section";

export function createQuestionsUI(ctx) {
  const { h, api, toast, timeElement } = ctx;
  const name = naming(ctx.name);
  /** ticket ID → its questions (oldest first), as last loaded. */
  const byTicket = new Map();
  /** ticket ID → its open question, from GET /api/questions?status=open (the list chips). */
  let open = new Map();
  /** question ID → the unsent answer text, kept across re-renders. */
  const drafts = new Map();
  /** question ID → the inline error shown under its answer box. */
  const errors = new Map();
  const busy = new Set();
  /**
   * Request order (overlapping refreshes): only the newest request's response is applied; an older one that
   * answers while a newer one is in flight is dropped, and a failed one leaves what is shown.
   */
  let requests = 0;
  const latestTicket = new Map();
  let latestOpen = 0;

  /** Load a ticket's questions: true when they changed (its Questions section needs a redraw). No questions is no change. */
  async function load(ticket) {
    const request = ++requests;
    latestTicket.set(ticket, request);
    const data = await api(`/api/questions?ticket=${encodeURIComponent(ticket)}`);
    if (latestTicket.get(ticket) !== request) return false;
    const next = Array.isArray(data?.questions) ? data.questions : [];
    const changed = JSON.stringify(byTicket.get(ticket) ?? []) !== JSON.stringify(next);
    byTicket.set(ticket, next);
    return changed;
  }

  /** Load the open questions (the list chips): true when they changed (the list needs a redraw). */
  async function loadOpen() {
    const request = latestOpen = ++requests;
    const data = await api("/api/questions?status=open");
    if (latestOpen !== request) return false;
    const next = new Map((data?.questions ?? []).map(q => [q.ticket_id, q]));
    const changed = JSON.stringify([...next]) !== JSON.stringify([...open]);
    open = next;
    return changed;
  }

  async function submit(event, q, textarea, button) {
    event.preventDefault();
    const built = answerBody(textarea.value);
    if (built.error) {
      errors.set(q.id, built.error);
      ctx.rerender(q.ticket_id);
      return;
    }
    busy.add(q.id);
    errors.delete(q.id);
    button.disabled = true;
    try {
      await api(`/api/questions/${q.id}/answer`, { method: "POST", body: built.body });
      drafts.delete(q.id);
      toast(`Answered ${name(q.worker)}'s question ${q.id}`);
      busy.delete(q.id);
      await ctx.reloadDetail(q.ticket_id);
    } catch (error) {
      busy.delete(q.id);
      errors.set(q.id, answerError(error));
      ctx.rerender(q.ticket_id);
    }
  }

  function answerForm(q) {
    const field = `question-answer-${q.id}`;
    // No maxlength: a browser counts it in UTF-16 units (4000 emoji would stop at 2000); answerBody checks code points.
    const textarea = h("textarea", { id: field, rows: 3, required: true,
      "aria-describedby": `${field}-count ${field}-error`, "aria-invalid": errors.has(q.id) ? "true" : undefined,
      placeholder: `Answer ${name(q.worker)}`,
      onInput: event => {
        drafts.set(q.id, event.target.value);
        const count = event.target.parentElement?.querySelector?.(".question-count");
        if (count) count.textContent = answerCount(event.target.value);
      } });
    textarea.value = drafts.get(q.id) ?? "";
    const button = h("button", { class: "button primary small", type: "submit", text: busy.has(q.id) ? "Sending…" : "Send answer",
      disabled: busy.has(q.id) });
    return h("form", { class: "question-answer", novalidate: true, onSubmit: event => submit(event, q, textarea, button) },
      h("label", { for: field, text: `Answer question ${q.id}` }),
      textarea,
      h("div", { class: "composer-row" },
        h("span", { id: `${field}-count`, class: "muted small question-count", text: answerCount(textarea.value) }), button),
      h("p", { id: `${field}-error`, class: "form-error", role: "alert", text: errors.get(q.id) ?? "" }));
  }

  function questionItem(q) {
    const delivered = deliveredText(q);
    return h("li", { class: "question", dataset: { status: q.status, question: String(q.id) } },
      h("div", { class: "question-head" },
        h("strong", { text: `Question ${q.id}` }),
        h("span", { class: "muted small", text: `from ${name(q.worker)}` }),
        h("span", { class: "question-status", dataset: { status: q.status }, text: QUESTION_STATUS[q.status] ?? q.status }),
        q.late ? h("span", { class: "question-status", dataset: { status: "late" }, text: "Late",
          title: "Answered after the worker stopped waiting" }) : null),
      h("pre", { class: "box question-body", text: q.body }),
      h("ul", { class: "question-times" }, questionTimes(q).map(([label, at, by]) => h("li", {},
        label, at ? " " : null, at ? timeElement(at) : null, by ? ` by ${name(by)}` : null))),
      q.status === "answered" ? h("div", { class: "question-reply" },
        h("span", { class: "muted small", text: "Answer" }),
        h("pre", { class: "box question-answer-text", text: q.answer ?? "" }),
        delivered ? h("span", { class: "muted small question-delivered", dataset: { how: q.delivered_how ?? "pending" }, text: delivered }) : null) : null,
      q.status === "open" ? answerForm(q) : null);
  }

  /** The ticket detail's Questions section; empty and hidden while the ticket has none (the slot refreshSection fills). */
  function detailSection(ticket) {
    const questions = byTicket.get(ticket.id) ?? [];
    const openCount = questions.filter(q => q.status === "open").length;
    return h("section", { id: SECTION, class: "questions", hidden: !questions.length,
      "aria-labelledby": questions.length ? "detail-questions" : undefined, dataset: { ticket: ticket.id } },
    questions.length ? [
      h("h4", { id: "detail-questions", text: openCount ? `Questions · ${openCount} open` : "Questions" }),
      h("ol", { class: "question-list" }, questions.map(questionItem))] : []);
  }

  /** Keep a focused answer box (and its caret) across a redraw of the detail or of its Questions section. */
  function keepFocus() {
    const active = globalThis.document?.activeElement;
    if (!active?.id?.startsWith("question-answer-")) return () => {};
    const { id, selectionStart, selectionEnd } = active;
    return () => {
      const next = globalThis.document.getElementById(id);
      if (!next || next === active) return;
      next.focus({ preventScroll: true });
      try { next.setSelectionRange(selectionStart, selectionEnd); } catch { /* not a text field */ }
    };
  }

  return {
    load, loadOpen, detailSection, keepFocus,
    /** The cached questions of a ticket (after load). */
    questionsOf: ticket => byTicket.get(ticket) ?? null,
    /**
     * Draw the shown ticket's Questions section again, in place: nothing else of the detail (the message composer,
     * its text, focus and a pending send) is touched. False when that ticket's section is not on the page.
     */
    refreshSection(ticket) {
      const current = globalThis.document?.getElementById(SECTION);
      if (current?.dataset?.ticket !== ticket) return false;
      const refocus = keepFocus();
      current.replaceWith(detailSection({ id: ticket }));
      refocus();
      return true;
    },
    /** The ticket list's chip for a ticket with an open question, or null. */
    listChip(ticket) {
      const q = open.get(ticket.id);
      if (!q) return null;
      return h("span", { class: "question-chip", title: chipTitle(q, name), "aria-label": `Open question ${q.id}`, text: "Question" });
    },
    /** The Overview's "Needs attention" row for the open questions, or null. */
    attentionRow(count, onOpen) {
      const text = overviewText(count);
      if (!text) return null;
      return h("li", { class: "question-attention" },
        h("button", { class: "row-button", type: "button", onClick: onOpen, "aria-label": `${text.title}. View running tickets.` },
          h("span", { class: "question-chip", text: String(count) }),
          h("span", { class: "row-main" },
            h("span", { class: "row-title", text: text.title }),
            h("span", { class: "row-sub", text: text.detail }))));
    },
    /** board: the open question of a ticket (after loadOpen), or null. */
    openOf: ticket => open.get(ticket) ?? null,
    eventText: event => questionEventText(event, name),
    droppedText,
  };
}
