import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isObject, storableText } from "./auth";

export type Billing = "api_key" | "subscription" | null;
export type TokenCostSource = "client" | null;
export type TokenCounts = {
  input: number | null;
  cached_input: number | null;
  cache_creation: number | null;
  output: number | null;
  reasoning: number | null;
  source_total?: number;
};
export type TokenEvent = TokenCounts & {
  key: string; at: string; model: string | null; ticket_id?: string | null;
  cost_usd?: number;
  cache_creation_1h?: number | null;
};

const CAPACITY = 5000;
const BATCH_SIZE = 500;
const BODY_LIMIT = 256 * 1024;
const RETRY_MIN = 1000;
const RETRY_MAX = 60_000;
const PINNED = "pinned to another session";
const keyPattern = /^[\x20-\x7e]{1,200}$/;

export function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The model label includes the requested effort when the client has one. */
export function tokenModel(model: string | null, effort: string | null): string | null {
  if (!model) return null;
  const label = effort && !model.endsWith(`-${effort}`) ? `${model}-${effort}` : model;
  const valid = (value: string) => [...value].length <= 100 && storableText(value)
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
  return valid(label) ? label : valid(model) ? model : null;
}

type Authorization = { headers: Record<string, string>; invalidate?: () => void };
type QueueOptions = {
  broker: URL;
  socket?: string;
  billing: Billing;
  costSource?: TokenCostSource;
  authorize: () => Authorization | Promise<Authorization>;
  onPinned: () => void;
  log: (message: string) => void;
  /** A private sidecar scoped to the broker, actor, account and billing mode. */
  state?: { path: string; actor: string; account?: string };
};

/** Best-effort durable FIFO. An acknowledged batch is removed only after the broker answers. */
export class TokenQueue {
  private readonly events = new Map<string, TokenEvent>();
  private readonly stopped = new AbortController();
  private readonly file?: string;
  private started = false;
  private posting = false;
  private timer?: ReturnType<typeof setTimeout>;
  private delay = RETRY_MIN;
  private failed = false;
  private diskFailed = false;
  private overflowed = false;

  constructor(private options: QueueOptions) {
    if (!options.state) return;
    const { path, actor, account } = options.state;
    const scope = createHash("sha256").update(JSON.stringify([
      options.broker.href, options.socket, actor, account, options.billing, options.costSource ?? null,
    ])).digest("hex").slice(0, 16);
    this.file = `${path}.tokens-${scope}`;
    try {
      const saved: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(saved)) throw new Error("invalid queue");
      for (const event of saved.slice(-CAPACITY)) {
        if (isObject(event) && typeof event.key === "string" && keyPattern.test(event.key)) {
          this.events.set(event.key, event as TokenEvent);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.log("Could not read the token queue.");
    }
  }

  /** Start after the first WebSocket upgrade so that the session's account is attributed. */
  start() {
    this.started = true;
    this.schedule();
  }

  enqueue(event: TokenEvent) {
    if (this.stopped.signal.aborted || this.events.has(event.key)) return;
    if (!keyPattern.test(event.key)) {
      this.options.log("Skipped a token event with an invalid key.");
      return;
    }
    this.events.set(event.key, event);
    if (this.events.size > CAPACITY) {
      this.events.delete(this.events.keys().next().value!);
      if (!this.overflowed) this.options.log("Token queue reached 5000 events. Dropping the oldest events.");
      this.overflowed = true;
    }
    this.persist();
    this.schedule();
  }

  /** Revoked sessions discard their backlog. Ordinary shutdown keeps it for the next start. */
  stop(revoked = false) {
    this.stopped.abort();
    clearTimeout(this.timer);
    if (revoked) {
      this.events.clear();
      this.persist();
    }
  }

  private persist() {
    if (!this.file) return;
    try {
      if (this.events.size) {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const temporary = `${this.file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify([...this.events.values()]), { mode: 0o600 });
        renameSync(temporary, this.file);
      } else {
        try { unlinkSync(this.file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      this.diskFailed = false;
    } catch {
      if (!this.diskFailed) this.options.log("Could not save the token queue.");
      this.diskFailed = true;
    }
  }

  private schedule(wait = 0) {
    if (!this.started || this.stopped.signal.aborted || !this.events.size || this.timer || this.posting) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, wait);
  }

  private async flush() {
    this.posting = true;
    let wait = 0;
    try {
      const header = JSON.stringify({ billing: this.options.billing, cost_source: this.options.costSource ?? null });
      const prefix = header.slice(0, -1) + ',"events":[';
      const parts: string[] = [];
      const keys: string[] = [];
      let size = Buffer.byteLength(prefix) + 2;
      for (const event of this.events.values()) {
        const part = JSON.stringify(event);
        size += Buffer.byteLength(part) + (parts.length ? 1 : 0);
        if (keys.length === BATCH_SIZE || size > BODY_LIMIT) break;
        parts.push(part);
        keys.push(event.key);
      }
      if (!keys.length) throw new Error("Token event too large");
      const signal = this.stopped.signal;
      const auth = await this.options.authorize();
      signal.throwIfAborted();
      const response = await fetch(new URL("v1/tokens", this.options.broker), {
        method: "POST", headers: { ...auth.headers, "content-type": "application/json" },
        body: prefix + parts.join(",") + "]}", redirect: "error", unix: this.options.socket,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (response.status === 401) auth.invalidate?.();
      if (response.status === 409) {
        if ((await response.text()).includes(PINNED)) {
          this.stop(true);
          this.options.onPinned();
          return;
        }
      } else {
        await response.body?.cancel();
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      for (const key of keys) this.events.delete(key);
      if (this.events.size < CAPACITY) this.overflowed = false;
      this.persist();
      this.delay = RETRY_MIN;
      this.failed = false;
    } catch {
      if (!this.stopped.signal.aborted) {
        if (!this.failed) this.options.log("Could not post token usage. Retrying queued events.");
        this.failed = true;
        wait = this.delay;
        this.delay = Math.min(this.delay * 2, RETRY_MAX);
      }
    } finally {
      this.posting = false;
      this.schedule(wait);
    }
  }
}
