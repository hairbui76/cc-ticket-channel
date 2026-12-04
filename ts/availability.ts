// Whether a worker may be given new work (the owner's rule: never assign to a worker that is out of
// credits or has a quota window at 100%). A pure function of what the broker knows: presence, the
// session pin and the latest usage report. The caller injects `now`.
import type { Usage } from "./usage";

export type AvailabilityKind = "ok" | "offline" | "credits" | "billing" | "quota" | "rate_limit";
export type Availability = {
  available: boolean;
  /** Why not (or "ok"): "offline", "out of credits since 2026-12-04T04:17Z", "quota five_hour 100% until ...". */
  reason: string;
  kind: AvailabilityKind;
  /** When it should clear, if known (a quota window's resets_at). */
  until: string | null;
  /** Since when it has been blocked, if known. */
  since: string | null;
  /** Problems that do not block assignment. */
  warnings: string[];
};
export type AvailabilityInput = {
  /** A watcher is connected (or an /mcp pin was seen recently). */
  online: boolean;
  /** The actor has a session pin, so queued work reaches it when it reconnects. */
  pinned: boolean;
  usage: Usage | null;
  /** The actor's last activity, used as "since" when offline. */
  lastSeen?: string | null;
};

/** Usage older than this is reported with a warning ("usage stale (7h)"); it still counts. */
export const STALE_USAGE_MS = 6 * 60 * 60 * 1000;

const BLOCKED_WORDS: Record<string, string> = {
  credits: "out of credits", billing: "billing problem", quota: "quota exhausted", rate_limit: "rate limited",
};

/** "2026-12-04T04:17Z": ISO time to the minute, for reasons. */
export function minute(iso: string): string {
  return new Date(iso).toISOString().slice(0, 16) + "Z";
}

/** Fable windows (for example seven_day_fable) only warn: they limit one model, not the worker. */
export const isFableWindow = (id: string) => /fable/i.test(id);

export function availability({ online, pinned, usage, lastSeen = null }: AvailabilityInput, now = Date.now()): Availability {
  const warnings: string[] = [];
  if (!usage) warnings.push("no usage data");
  else {
    const age = now - Date.parse(usage.observed_at);
    if (age > STALE_USAGE_MS) warnings.push(`usage stale (${Math.floor(age / 3_600_000)}h)`);
  }
  // A window counts while it is at 100% and has not reset yet (no reset time means it has not).
  const full = (usage?.windows ?? []).filter(w => w.used_percent >= 100 && (w.resets_at === null || Date.parse(w.resets_at) > now));
  for (const window of full.filter(w => isFableWindow(w.id))) {
    warnings.push(`fable quota ${Math.round(window.used_percent)}%${window.resets_at ? ` until ${minute(window.resets_at)}` : ""}`);
  }
  // A window the client marked limiting: false (a model family it does not use now) only warns.
  for (const window of full.filter(w => w.limiting === false && !isFableWindow(w.id))) {
    warnings.push(`${window.id} ${Math.round(window.used_percent)}% (not in use)${window.resets_at ? ` until ${minute(window.resets_at)}` : ""}`);
  }
  const result = (kind: AvailabilityKind, reason: string, until: string | null = null, since: string | null = null): Availability =>
    ({ available: kind === "ok", reason, kind, until, since, warnings });

  if (!online && !pinned) return result("offline", "offline", null, lastSeen);
  const blocked = usage?.blocked;
  if (blocked) {
    return result(blocked.reason, `${BLOCKED_WORDS[blocked.reason] ?? blocked.reason} since ${minute(blocked.since)}`, null, blocked.since);
  }
  const limiting = full.filter(w => !isFableWindow(w.id) && w.limiting !== false);
  if (limiting.length) {
    // Unavailable until the last of them resets; a window without a reset time keeps it unknown.
    const unknown = limiting.find(w => w.resets_at === null);
    const latest = unknown ?? [...limiting].sort((a, b) => Date.parse(b.resets_at!) - Date.parse(a.resets_at!))[0];
    const until = unknown ? null : latest.resets_at;
    return result("quota", `quota ${latest.id} ${Math.round(latest.used_percent)}%${until ? ` until ${minute(until)}` : ""}`, until);
  }
  return result("ok", "ok");
}
