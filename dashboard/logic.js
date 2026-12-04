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

export const CLIENTS = { "codex-worker": "Codex worker", "claude-channel": "Claude Code", mcp: "MCP", unknown: "Unknown client" };
export const clientLabel = client => CLIENTS[client] ?? "Not connected yet";

/** The UI name of an actor: the coordinator label for A, the ID for everyone else. */
export const displayName = (id, label) => (id === "A" && label ? label : id);

/**
 * One line of presence. An actor pinned through /mcp has no live connection, so it shows as
 * active while its pin was seen recently (the broker decides the window and sets client "mcp").
 */
export function presenceText(status, relative) {
  if (status?.online && status.client === "mcp") return `Active via MCP · seen ${relative(status.last_seen)}`;
  if (status?.online) return `Online via ${clientLabel(status.client)}`;
  return status?.last_seen ? `Offline · last seen ${relative(status.last_seen)}` : "Offline";
}

/** Theme choices: no stored (or an unknown) value means light. */
export const THEMES = ["light", "dark", "system"];
export const themeChoice = stored => (THEMES.includes(stored) ? stored : "light");
/** The data-theme value for a choice; "system" follows prefers-color-scheme. */
export const resolveTheme = (choice, prefersDark) => (choice === "dark" || (choice === "system" && prefersDark) ? "dark" : "light");
