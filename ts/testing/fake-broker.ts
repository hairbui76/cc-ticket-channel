// A small stand-in for the broker's /v1 surface, used by client tests. It records every request
// and lets a test push events to connected watchers. It does not implement the real store.
import type { ServerWebSocket } from "bun";
import { RequestError } from "../auth";
import { readModelConfig } from "../model-config";
import { readTokens } from "../tokens";

export type Recorded = { tool: string; body: Record<string, unknown>; headers: Record<string, string>; at: number };
export type Connection = { headers: Record<string, string>; socket: ServerWebSocket<{ headers: Record<string, string> }> };
type Answer = { status?: number; json: unknown } | undefined;
type Handler = (tool: string, body: Record<string, unknown>) => Answer | Promise<Answer>;

const headerNames = ["authorization", "x-ticket-actor", "x-ticket-client", "x-ticket-session", "x-ticket-account",
  "x-ticket-capabilities"];

function pick(request: Request) {
  return Object.fromEntries(headerNames.flatMap(name => {
    const value = request.headers.get(name);
    return value === null ? [] : [[name, value]];
  }));
}

export class FakeBroker {
  readonly calls: Recorded[] = [];
  /** Every POST /v1/usage, kept apart from tool calls. */
  readonly usage: Recorded[] = [];
  /** Every POST /v1/model-config, kept apart from tool calls. */
  readonly modelConfigs: Recorded[] = [];
  /** Every POST /v1/session/release, separate from ticket operations. */
  readonly releases: Recorded[] = [];
  /** Every POST /v1/tokens, including retry attempts. */
  readonly tokens: Recorded[] = [];
  tokensHandler?: (body: Record<string, unknown>, post: Recorded) => Answer | Response | Promise<Answer | Response>;
  /** When set, answers POST /v1/usage instead of {ok: true}. */
  usageHandler?: (body: Record<string, unknown>) => Answer | Promise<Answer>;
  readonly connections: Connection[] = [];
  /** Every WebSocket upgrade attempt, accepted or not. */
  readonly upgrades: Record<string, string>[] = [];
  /** When set, GET /v1/me answers this; unset, it is 404 like a broker from before /v1/me. */
  me?: { status?: number; json: unknown };
  /** Every GET /v1/me. */
  readonly meCalls: Record<string, string>[] = [];
  /** When set, upgrades are refused with this status and JSON body. */
  rejectUpgrade?: { status: number; json: unknown };
  /** paths and continue_of are what list_tasks tells. run: the claim answer's run (Goal 12); a ticket without one is claimed as an older broker does, with no run. */
  readonly tickets = new Map<string, { body: string; status: string; run?: unknown; paths?: string[]; continue_of?: string }>();
  private waiters: { test: () => boolean; resolve: () => void }[] = [];
  private nextMessage = 1;
  private readonly pongs = new Map<string, { socket: Connection["socket"]; received: () => void }>();
  handler?: Handler;
  server = Bun.serve<{ headers: Record<string, string> }>({
    port: 0, hostname: "127.0.0.1",
    fetch: async (request, server) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/events") {
        this.upgrades.push(pick(request));
        this.notify();
        if (this.rejectUpgrade) return Response.json(this.rejectUpgrade.json, { status: this.rejectUpgrade.status });
        if (server.upgrade(request, { data: { headers: pick(request) } })) return;
        return new Response("upgrade required", { status: 426 });
      }
      if (url.pathname === "/v1/me" && request.method === "GET") {
        this.meCalls.push(pick(request));
        if (!this.me) return Response.json({ error: "Unknown endpoint" }, { status: 404 });
        return Response.json(this.me.json, { status: this.me.status ?? 200 });
      }
      if (url.pathname === "/v1/usage" && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        this.usage.push({ tool: "usage", body, headers: pick(request), at: performance.now() });
        this.notify();
        const custom = await this.usageHandler?.(body);
        return Response.json(custom?.json ?? { ok: true }, { status: custom?.status ?? 200 });
      }
      if (url.pathname === "/v1/model-config" && request.method === "POST") {
        try { await readModelConfig(request.clone()); }
        catch (error) {
          if (error instanceof RequestError) return Response.json({ error: error.message }, { status: error.status });
          throw error;
        }
        const body = await request.json() as Record<string, unknown>;
        this.modelConfigs.push({ tool: "model-config", body, headers: pick(request), at: performance.now() });
        this.notify();
        return Response.json({ ok: true });
      }
      if (url.pathname === "/v1/session/release" && request.method === "POST") {
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        this.releases.push({ tool: "session/release", body, headers: pick(request), at: performance.now() });
        this.notify();
        return Response.json({ released: true });
      }
      if (url.pathname === "/v1/tokens" && request.method === "POST") {
        try { await readTokens(request.clone()); }
        catch (error) {
          if (error instanceof RequestError) return Response.json({ error: error.message }, { status: error.status });
          throw error;
        }
        const body = await request.json() as Record<string, unknown>;
        const post = { tool: "tokens", body, headers: pick(request), at: performance.now() };
        this.tokens.push(post);
        this.notify();
        const custom = await this.tokensHandler?.(body, post);
        if (custom instanceof Response) return custom;
        return Response.json(custom?.json ?? { accepted: Array.isArray(body.events) ? body.events.length : 0,
          duplicates: 0, unattributed: 0 }, { status: custom?.status ?? 200 });
      }
      const match = url.pathname.match(/^\/v1\/tools\/([a-z_]+)$/);
      if (!match || request.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });
      const body = await request.json() as Record<string, unknown>;
      this.calls.push({ tool: match[1], body, headers: pick(request), at: performance.now() });
      this.notify();
      const custom = await this.handler?.(match[1], body);
      if (custom) return Response.json(custom.json, { status: custom.status ?? 200 });
      return Response.json(this.answer(match[1], body));
    },
    websocket: {
      open: socket => {
        this.connections.push({ headers: socket.data.headers, socket });
        // Wake waiting tests on a later tick, not inside Bun's open handler: a test that runs on from
        // there and makes the client send a request at once can leave that request's body unread.
        setTimeout(() => this.notify(), 0);
      },
      message() {},
      pong: (socket, data) => {
        const waiter = this.pongs.get(data.toString());
        if (waiter?.socket === socket) waiter.received();
      },
      close: socket => {
        const index = this.connections.findIndex(connection => connection.socket === socket);
        if (index >= 0) this.connections.splice(index, 1);
        this.notify();
      },
    },
  });

  get url() { return `http://127.0.0.1:${this.server.port}`; }

  private answer(tool: string, body: Record<string, unknown>) {
    const id = String(body.id ?? "");
    const ticket = this.tickets.get(id);
    switch (tool) {
      case "claim_task":
        if (ticket?.status !== "queued") return { claimed_now: false, status: ticket?.status ?? "missing" };
        ticket.status = "running";
        return { claimed_now: true, status: "running", body: ticket.body, ...(ticket.run !== undefined ? { run: ticket.run } : {}) };
      case "finish_task":
        if (ticket) ticket.status = String(body.status);
        return { id, status: body.status };
      case "list_tasks": {
        // Without a ticket it is any tool call, as for the channel tests.
        if (!this.tickets.size) return { ok: true };
        const offset = Number(body.offset ?? 0);
        return { tasks: [...this.tickets].reverse().slice(offset, offset + Number(body.limit ?? 50)).map(([id, { status, paths, continue_of }]) =>
          ({ id, status, paths: paths ?? [], continue_of: continue_of ?? null })) };
      }
      case "reply":
        return { id: this.nextMessage++, at: new Date().toISOString() };
      default:
        return { ok: true };
    }
  }

  private notify() {
    this.waiters = this.waiters.filter(waiter => {
      if (!waiter.test()) return true;
      waiter.resolve();
      return false;
    });
  }

  /** Resolves when the condition holds, checked after every request or connection change. */
  until(test: () => boolean, milliseconds = 15000, what = "condition"): Promise<void> {
    if (test()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), milliseconds);
      this.waiters.push({ test, resolve: () => { clearTimeout(timer); resolve(); } });
    });
  }

  call(tool: string, test: (call: Recorded) => boolean = () => true, milliseconds?: number): Promise<Recorded> {
    const find = () => this.calls.find(call => call.tool === tool && test(call));
    return this.until(() => Boolean(find()), milliseconds, `a ${tool} call`).then(() => find()!);
  }

  connected(milliseconds?: number) {
    return this.until(() => this.connections.length > 0, milliseconds, "a WebSocket connection");
  }

  /** Sends an event to every connected client. */
  push(event: Record<string, unknown>) {
    for (const { socket } of this.connections) socket.send(JSON.stringify(event));
  }

  /** Wait until the client has read all WebSocket frames sent before this ping. */
  async roundTrip() {
    const connection = this.connections[0];
    if (!connection || this.connections.length !== 1) throw new Error("Expected one connected WebSocket");
    const id = crypto.randomUUID();
    const pong = Promise.withResolvers<void>();
    const timer = setTimeout(() => pong.reject(new Error("Timed out waiting for the fake broker's WebSocket pong")), 3000);
    this.pongs.set(id, { socket: connection.socket, received: pong.resolve });
    try {
      connection.socket.ping(id);
      await pong.promise;
    } finally {
      clearTimeout(timer);
      this.pongs.delete(id);
    }
  }

  refreshUsage(request_id: string = crypto.randomUUID()) {
    this.push({ kind: "usage_refresh", request_id });
  }

  assign(worker: string, id: string, body: string, run?: unknown, listed: { paths?: string[]; continue_of?: string } = {}) {
    this.tickets.set(id, { body, status: "queued", ...(run !== undefined ? { run } : {}), ...listed });
    this.push({ kind: "assigned", id, worker, status: "queued" });
  }

  /** from and sender_label are left out unless given, as an older broker sends the event. */
  message(peer: string, body: string, options: { ticket_id?: string; note?: boolean; sender?: string; from?: string; sender_label?: string } = {}) {
    const message_id = this.nextMessage++;
    this.push({ kind: "message", message_id, peer, sender: options.sender ?? "operator", body,
      ticket_id: options.ticket_id ?? null, note: options.note ?? false, at: new Date().toISOString(),
      ...options.from !== undefined ? { from: options.from } : {},
      ...options.sender_label !== undefined ? { sender_label: options.sender_label } : {} });
    return message_id;
  }

  stopTicket(ticket_id: string) {
    this.push({ kind: "stop", ticket_id, message_id: this.nextMessage++ });
  }

  /** Closes every connected WebSocket with this close code, as a session reset does. */
  closeAll(code: number, reason = "") {
    for (const { socket } of this.connections) socket.close(code, reason);
  }

  stop() { this.server.stop(true); }
}
