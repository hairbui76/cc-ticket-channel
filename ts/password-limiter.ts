// Failed password sign-ins per (case-folded ID, client address): 10 failures within 15 minutes make
// that pair refuse sign-in for 15 minutes. A stranger guessing an ID locks only their own address,
// never the person. In memory (a restart clears it); a password set, change or reset clears the ID
// (clear: the dashboard's reset, and every broker's identities reload when the ID's marker changed).
export const PASSWORD_FAILURES_MAX = 10;
export const PASSWORD_WINDOW_MS = 15 * 60 * 1000;
export const PASSWORD_BLOCK_MS = 15 * 60 * 1000;
/** Pairs tracked at once; stale ones are dropped first when there are more, then the least recent. */
export const PASSWORD_PAIRS_MAX = 10_000;

type Pair = { failures: number[]; blockedUntil: number; at: number };

/** The pages that logged their "no per-client limit" line (once per process each). */
const warnedNoAddress = new Set<string>();

/**
 * The client address the per-(ID, address) failure limit counts under, for both sign-in pages
 * (page names the one in the log line). Without one (an in-process caller, a local client on the
 * Unix socket; null or "" alike) failures are not counted at all, never into one pair every such
 * client shares (that would let anyone lock the ID out): only the gate's global in-flight cap
 * applies then (its per-address rate needs an address too). Logged once per page.
 */
export function limitAddress(ip: string | null | undefined, page: string): string | undefined {
  if (ip) return ip;
  if (!warnedNoAddress.has(page)) {
    warnedNoAddress.add(page);
    console.error(`${page}: password sign-in has no per-client failure limit without a resolvable client address `
      + "(only the global in-flight cap applies); behind --socket the proxy must set CF-Connecting-IP or X-Forwarded-For");
  }
  return undefined;
}

export class PasswordLimiter {
  private pairs = new Map<string, Pair>();

  constructor(private readonly max = PASSWORD_PAIRS_MAX) {}

  private static key(id: string, address: string) { return id.toLowerCase() + "\n" + address; }

  /** Seconds until the pair may try again, or null when it may try now. */
  check(id: string, address: string, now = Date.now()): number | null {
    const pair = this.pairs.get(PasswordLimiter.key(id, address));
    if (!pair || now >= pair.blockedUntil) return null;
    return Math.max(1, Math.ceil((pair.blockedUntil - now) / 1000));
  }

  /** Count a failed attempt; the tenth within the window blocks the pair. */
  fail(id: string, address: string, now = Date.now()) {
    const key = PasswordLimiter.key(id, address);
    let pair = this.pairs.get(key);
    if (!pair) {
      if (this.pairs.size >= this.max) this.prune(now);
      this.pairs.set(key, pair = { failures: [], blockedUntil: 0, at: now });
    }
    pair.at = now;
    pair.failures = pair.failures.filter(t => now - t < PASSWORD_WINDOW_MS);
    pair.failures.push(now);
    if (pair.failures.length >= PASSWORD_FAILURES_MAX) {
      pair.blockedUntil = now + PASSWORD_BLOCK_MS;
      pair.failures = [];
    }
  }

  /** Forget every pair of this ID (case-folded): its password was set, changed or reset. */
  clear(id: string) {
    const prefix = id.toLowerCase() + "\n";
    for (const key of [...this.pairs.keys()]) if (key.startsWith(prefix)) this.pairs.delete(key);
  }

  /** Drop the pairs with no recent failure and no block; if none is, the least recent half. */
  private prune(now: number) {
    for (const [key, pair] of this.pairs) {
      if (now >= pair.blockedUntil && pair.failures.every(t => now - t >= PASSWORD_WINDOW_MS)) this.pairs.delete(key);
    }
    if (this.pairs.size < this.max) return;
    const oldest = [...this.pairs].sort(([, a], [, b]) => a.at - b.at).slice(0, Math.ceil(this.max / 2));
    for (const [key] of oldest) this.pairs.delete(key);
  }
}
