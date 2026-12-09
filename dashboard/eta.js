// Render the broker's estimates using the server clock and native progress bars.
const MINUTE = 60_000;

function range(low, high) {
  const from = Math.max(0, Math.ceil(low / MINUTE));
  const to = Math.max(from, Math.ceil(high / MINUTE));
  return `${from === to ? to : `${from}–${to}`} min`;
}

function progress(h, label, fraction) {
  return h("progress", {
    class: "eta-progress", "aria-label": label, max: 1,
    value: Math.max(0, Math.min(1, fraction)),
  });
}

export function ticketEta(h, ticket, now) {
  const eta = ticket.eta;
  if (!eta || !Number.isFinite(eta.p50_ms) || !Number.isFinite(eta.p80_ms)) return null;
  if (ticket.status === "queued" || ticket.status === "blocked") {
    return h("span", { class: "ticket-eta", text: `~${range(eta.p50_ms, eta.p80_ms)}` });
  }
  if (ticket.status !== "running" || !ticket.claimed_at || eta.p80_ms <= 0) return null;
  const elapsed = Math.max(0, now - new Date(ticket.claimed_at).getTime());
  if (!Number.isFinite(elapsed)) return null;
  const overtime = elapsed > eta.p80_ms;
  const text = overtime
    ? `Overtime +${Math.ceil((elapsed - eta.p80_ms) / MINUTE)} min`
    : `About ${range(eta.p50_ms - elapsed, eta.p80_ms - elapsed)} left`;
  return h("span", { class: overtime ? "ticket-eta overtime" : "ticket-eta" },
    h("span", { text }), progress(h, `${ticket.id} elapsed time relative to estimate`, elapsed / eta.p80_ms));
}

export function goalRow(h, goal, selected, select) {
  const finished = goal.finished_at != null;
  const count = `${goal.done}/${goal.total} tickets`;
  const timing = finished ? "Finished" : `about ${range(goal.eta_ms.p50, goal.eta_ms.p80)} left`;
  return h("li", { class: finished ? "goal-row finished" : "goal-row" },
    h("button", {
      type: "button", class: "goal-button", dataset: { goal: goal.goal },
      "aria-pressed": String(goal.goal === selected), onClick: () => select(goal.goal),
    },
    h("span", { class: "goal-line" },
      h("strong", { text: `${goal.goal}:` }),
      h("span", { class: "goal-estimate", text: `${count}, ${timing}` }),
      goal.added_late > 0 ? h("span", { class: "goal-new",
        text: `+${goal.added_late} new ticket${goal.added_late === 1 ? "" : "s"}` }) : null)),
    progress(h, `${goal.goal} progress`, goal.progress));
}
