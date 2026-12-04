import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBroker } from "./testing/fake-broker";
import { TokenQueue, type TokenEvent } from "./token-queue";

function event(key: string): TokenEvent {
  return { key, at: "2026-12-04T11:00:00Z", model: null, input: 4, cached_input: 0,
    cache_creation: null, output: 2, reasoning: null };
}

const posted = (broker: FakeBroker) => broker.tokens.flatMap(post => post.body.events as TokenEvent[]);
const options = (broker: FakeBroker) => ({
  broker: new URL(broker.url), billing: null, authorize: () => ({ headers: {} }), onPinned: () => {}, log: () => {},
});

test("token queue drops the oldest at 5000 events and drains in order in bounded batches", async () => {
  const broker = new FakeBroker();
  const warnings: string[] = [];
  const queue = new TokenQueue({ ...options(broker), log: warning => warnings.push(warning) });
  try {
    for (let i = 0; i <= 5000; i++) queue.enqueue(event(String(i)));
    expect(broker.tokens).toEqual([]);
    queue.start();
    await broker.until(() => posted(broker).length >= 5000, 8000, "the queue to drain");
    expect(posted(broker).map(item => item.key)).toEqual(Array.from({ length: 5000 }, (_, i) => String(i + 1)));
    expect(broker.tokens.every(post => (post.body.events as unknown[]).length <= 500)).toBe(true);
    expect(warnings).toEqual([expect.stringContaining("Dropping the oldest")]);
  } finally {
    queue.stop();
    broker.stop();
  }
});

test("unacknowledged events survive an ordinary restart with identical keys and payloads", async () => {
  const broker = new FakeBroker();
  const dir = mkdtempSync(join(tmpdir(), "ticket-token-test-"));
  const config = { ...options(broker), billing: "api_key" as const, costSource: "client" as const,
    state: { path: join(dir, "thread"), actor: "test" } };
  const cost = { ...event("thread:cost:5"), input: 0, output: 0, cost_usd: 0.000005 };
  const first = new TokenQueue(config);
  let resumed: TokenQueue | undefined;
  try {
    broker.tokensHandler = () => broker.tokens.length === 1 ? { status: 500, json: {} } : undefined;
    first.enqueue(cost);
    first.start();
    await broker.until(() => broker.tokens.length === 1, 4000, "first attempt");
    first.stop();
    resumed = new TokenQueue(config);
    resumed.start();
    await broker.until(() => broker.tokens.length === 2, 4000, "resumed attempt");
    expect(broker.tokens[0].body).toEqual({ billing: "api_key", cost_source: "client", events: [cost] });
    expect(broker.tokens[1].body).toEqual(broker.tokens[0].body);
  } finally {
    resumed?.stop();
    first.stop();
    broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pinned-out tokens response stops retries and new sends", async () => {
  const broker = new FakeBroker();
  const pinned = Promise.withResolvers<void>();
  broker.tokensHandler = () => ({ status: 409, json: { error: "B is pinned to another session" } });
  const queue = new TokenQueue({ ...options(broker), onPinned: () => pinned.resolve() });
  try {
    queue.enqueue(event("first"));
    queue.start();
    await pinned.promise;
    queue.enqueue(event("second"));
    queue.start();
    await Bun.sleep(1150);
    expect(posted(broker).map(item => item.key)).toEqual(["first"]);
  } finally {
    queue.stop();
    broker.stop();
  }
});

test("the fake broker rejects a cost without client provenance", async () => {
  const broker = new FakeBroker();
  try {
    const response = await fetch(broker.url + "/v1/tokens", { method: "POST", body: JSON.stringify({
      billing: "api_key", cost_source: null, events: [{ ...event("missing-source"), cost_usd: 0.01 }],
    }) });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: string }).error).toContain("cost_usd");
    expect(broker.tokens).toEqual([]);
  } finally { broker.stop(); }
});
