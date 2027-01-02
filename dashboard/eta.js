// Render the broker's estimates using the server clock and native progress bars.
const MINUTE = 60_000;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearDateFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });

function range(low, high) {
  const from = Math.max(0, Math.ceil(low / MINUTE));
  const to = Math.max(from, Math.ceil(high / MINUTE));
  return `${from === to ? to : `${from}–${to}`} min`;
}

function localClock(date) {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function finishClock(now, low, high, overtime = false) {
  const today = new Date(now);
  const from = new Date(now + Math.max(0, low));
  const to = new Date(now + Math.max(0, high));
  const datePrefix = date => {
    if (date.toDateString() === today.toDateString()) return "";
    const format = date.getFullYear() === today.getFullYear() ? dateFormat : yearDateFormat;
    return `${format.format(date)}, `;
  };
  const sameDay = from.toDateString() === to.toDateString();
  const start = overtime ? "now" : localClock(from);
  const end = localClock(to);
  const clocks = sameDay
    ? `${datePrefix(from)}${start}${start === end ? "" : `–${end}`}`
    : `${datePrefix(from)}${start}–${datePrefix(to)}${end}`;
  return `done around ${clocks}`;
}

function progress(h, label, fraction) {
  return h("progress", {
    class: "eta-progress", "aria-label": label, max: 1,
    value: Math.max(0, Math.min(1, fraction)),
  });
}

/** How far a running ticket is against its estimate: {text, fraction, overtime, low, high}, or null without one. */
export function etaState(ticket, now) {
  const eta = ticket.eta;
  if (!eta || !Number.isFinite(eta.p50_ms) || !Number.isFinite(eta.p80_ms)) return null;
  if (ticket.status !== "running" || ticket.claimed_at == null) return null;
  const elapsed = Math.max(0, now - new Date(ticket.claimed_at).getTime());
  if (!Number.isFinite(elapsed)) return null;
  const overtime = elapsed > eta.p80_ms;
  // A ticket can cross p80 between responses, before the broker returns overtime left_ms.
  const low = overtime ? 0 : Math.max(0, eta.p50_ms - elapsed);
  const high = overtime
    ? (eta.overtime_ms > 0 ? eta.left_ms?.[1] : undefined) ?? Math.max(MINUTE, 0.25 * eta.p50_ms)
    : Math.max(0, eta.p80_ms - elapsed);
  const text = overtime
    ? `Overtime +${Math.ceil((elapsed - eta.p80_ms) / MINUTE)} min`
    : `About ${range(low, high)} left`;
  return { text, fraction: eta.p80_ms > 0 ? elapsed / eta.p80_ms : 1, overtime, low, high };
}

export function ticketEta(h, ticket, now, expanded) {
  const eta = ticket.eta;
  if (!eta || !Number.isFinite(eta.p50_ms) || !Number.isFinite(eta.p80_ms)) return null;
  if (ticket.status === "queued" || ticket.status === "blocked") {
    return h("span", { class: "ticket-eta", text: `~${range(eta.p50_ms, eta.p80_ms)}` });
  }
  const running = etaState(ticket, now);
  if (!running) return null;
  const { text, fraction, overtime, low, high } = running;
  const clock = finishClock(now, low, high, overtime);
  const clockId = `finish-clock-${ticket.id}`;
  return h("div", { class: overtime ? "ticket-eta overtime" : "ticket-eta", title: clock },
    h("details", { class: "ticket-clock", id: `ticket-clock-${ticket.id}`, open: expanded },
      h("summary", {
        text, "aria-describedby": clockId,
        onClick: event => event.stopPropagation(),
        onFocus: event => {
          if (event.currentTarget.matches(":focus-visible")) event.currentTarget.parentElement.open = true;
        },
      }),
      h("p", { id: clockId, class: "ticket-clock-text", text: clock, onClick: event => event.stopPropagation() })),
    progress(h, `${ticket.id} elapsed time relative to estimate`, fraction));
}

export function goalRow(h, goal, now, selected, select) {
  const finished = goal.finished_at != null;
  const count = `${goal.done}/${goal.total} tickets`;
  const { p50, p80 } = goal.eta_ms;
  let timing = "ETA unavailable";
  if (finished) timing = "Finished";
  else if (Number.isFinite(p50) && Number.isFinite(p80)) timing = `about ${range(p50, p80)} left, ${finishClock(now, p50, p80)}`;
  const added = goal.added_late.length;
  return h("li", { class: finished ? "goal-row finished" : "goal-row" },
    h("button", {
      type: "button", class: "goal-button", dataset: { goal: goal.goal },
      "aria-pressed": String(goal.goal === selected), onClick: () => select(goal.goal),
    },
    h("span", { class: "goal-line" },
      h("strong", { text: `${goal.goal}:` }),
      h("span", { class: "goal-estimate", text: `${count}, ${timing}` }),
      added > 0 ? h("span", { class: "goal-new",
        text: `+${added} new ticket${added === 1 ? "" : "s"}` }) : null)),
    progress(h, `${goal.goal} progress`, goal.progress));
}

/**
 * Goals grouped by the app that created them: [{app, goals}] in first-seen order, and the goals
 * no app created (coordinator and mixed goals), which stay as single rows.
 */
export function groupGoals(goals) {
  const apps = new Map();
  const single = [];
  for (const goal of goals) {
    if (typeof goal.creator !== "string" || goal.creator === "") { single.push(goal); continue; }
    const group = apps.get(goal.creator);
    if (group) group.goals.push(goal);
    else apps.set(goal.creator, { app: goal.creator, goals: [goal] });
  }
  return { apps: [...apps.values()], single };
}

/** One collapsed row for an app's goals (`<app>: N rounds running`), its goals listed when expanded. */
export function appGoalRow(h, group, now, selected, select, expanded, toggle) {
  const running = group.goals.filter(goal => goal.finished_at == null).length;
  const finished = group.goals.length - running;
  const listId = `app-goals-${group.app}`;
  const text = `${running} round${running === 1 ? "" : "s"} running${finished ? `, ${finished} finished` : ""}`;
  // The goals' own (size-weighted, cancelled-excluded) progress, weighted by their ticket counts.
  const total = group.goals.reduce((sum, goal) => sum + goal.total, 0);
  const done = group.goals.reduce((sum, goal) => sum + goal.progress * goal.total, 0);
  return h("li", { class: running ? "goal-app" : "goal-app finished" },
    h("div", { class: "goal-row" },
      h("button", {
        type: "button", class: "goal-button goal-app-button", dataset: { app: group.app },
        "aria-expanded": String(expanded), "aria-controls": listId, onClick: () => toggle(group.app),
      },
      h("span", { class: "goal-line" },
        h("span", { class: "goal-app-caret", "aria-hidden": "true", text: expanded ? "▾" : "▸" }),
        h("strong", { text: `${group.app}:` }),
        h("span", { class: "goal-estimate", text }))),
      progress(h, `${group.app} progress`, total ? done / total : 0)),
    h("ul", { class: "goal-list goal-app-list", id: listId, hidden: !expanded },
      group.goals.map(goal => goalRow(h, goal, now, selected, select))));
}
