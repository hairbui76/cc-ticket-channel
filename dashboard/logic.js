// Pure helpers for the dashboard (no DOM), so they can be unit-tested outside a browser.

export const firstLine = text => (text ?? "").split("\n").find(line => line.trim()) ?? "";

/** Minutes between two ISO times (or until now), or null when it never started. */
export function duration(from, to, now = Date.now()) {
  if (!from) return null;
  const end = to ? new Date(to).getTime() : now;
  const minutes = Math.max(0, Math.round((end - new Date(from).getTime()) / 60000));
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/**
 * The conversation to open when none is chosen: the most recent one with unread messages, else
 * the most recent one, else the first. Recency is the id of its last message.
 */
export function defaultPeer(conversations, unread) {
  const recent = [...conversations].sort((a, b) => (b.last?.id ?? 0) - (a.last?.id ?? 0));
  const withUnread = recent.find(c => (unread[c.peer] ?? 0) > 0);
  if (withUnread) return withUnread.peer;
  return (recent[0]?.last ? recent[0] : conversations[0])?.peer ?? null;
}

/** The phone card's meta line: worker, when assigned, and the duration only once it started. */
export function cardMeta(ticket, relative, now = Date.now()) {
  const parts = [ticket.worker, ticket.created_at ? `assigned ${relative(ticket.created_at)}` : "legacy ticket"];
  const took = duration(ticket.claimed_at, ticket.finished_at, now);
  if (took) parts.push(took);
  return parts.join(" · ");
}

/** Only finished tickets have a result or an ack state to show. */
export const hasResult = ticket => ticket.status === "done" || ticket.status === "failed";
