import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { parseArgs } from "node:util";
import { getQuickJS } from "quickjs-emscripten";
import { Auth, Identity, RequestError, coordinator, isObject, provision } from "./auth";
import { executeCode } from "./code-mode";
import { handleMcp } from "./mcp";
import { OAuthServer, SCOPE, validPublicUrl } from "./oauth";

const schema = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=1000;
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY, worker TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', result TEXT,
  acknowledged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS worker_pending ON tickets(worker) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS result_pending ON tickets(acknowledged) WHERE status IN ('done','failed');
`;
const ticketId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
type Status = "queued" | "running" | "done" | "failed";
type EventRow = { id: string; worker: string; status: Status };
type Ticket = EventRow & { body: string; result: string | null; acknowledged: number };
type Delivery = EventRow & { kind: "assigned" | "recover" | "result" };
type Watcher = Identity & { expiryTimer?: ReturnType<typeof setTimeout> };

const allTools = new Set(["list_tasks", "get_task", "list_workers", "assign_task", "claim_task", "finish_task", "ack_result"]);
const aTools = new Set(["list_tasks", "get_task", "list_workers", "assign_task", "ack_result"]);
const workerTools = new Set(["list_tasks", "get_task", "claim_task", "finish_task"]);
const missing = () => new RequestError(404, "Ticket not found");

function delivery({ id, worker, status }: EventRow): Delivery {
  return { id, worker, status, kind: status === "queued" ? "assigned" : status === "running" ? "recover" : "result" };
}

function requiredText(args: Record<string, unknown>, name: string, max: number): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim() || [...value].length > max) {
    throw new RequestError(400, "Invalid or missing text field");
  }
  return value;
}

type RemoteOptions = { publicUrl?: string; allowOrigins: string[] };

async function serve(auth: Auth, path: string, address: { unix: string } | { hostname: string; port: number },
                     remote: RemoteOptions = { allowOrigins: [] }) {
  const engine = await getQuickJS();
  const db = new Database(path, { strict: true });
  db.exec(schema);
  const oauth = remote.publicUrl ? new OAuthServer(db, auth, remote.publicUrl) : undefined;
  if (oauth) setInterval(() => oauth.purge(), 60 * 60 * 1000).unref();
  const allowedOrigins = new Set([...(oauth ? [oauth.issuer] : []), ...remote.allowOrigins]);
  const lookup = db.query<Ticket, [string]>("SELECT id,worker,body,status,result,acknowledged FROM tickets WHERE id=?");
  const insert = db.query("INSERT INTO tickets(id,worker,body) VALUES (?,?,?)");
  const claim = db.query("UPDATE tickets SET status='running' WHERE id=?");
  const finish = db.query("UPDATE tickets SET status=?,result=? WHERE id=?");
  const ack = db.query("UPDATE tickets SET acknowledged=1 WHERE id=?");
  const listAll = db.query("SELECT id,worker,status,acknowledged FROM tickets ORDER BY rowid DESC LIMIT ? OFFSET ?");
  const listWorker = db.query("SELECT id,worker,status,acknowledged FROM tickets WHERE worker=? ORDER BY rowid DESC LIMIT ? OFFSET ?");
  const pendingResults = db.query<EventRow, []>("SELECT id,worker,status FROM tickets WHERE status IN ('done','failed') AND acknowledged=0 ORDER BY rowid");
  const pendingWorker = db.query<EventRow, [string]>("SELECT id,worker,status FROM tickets WHERE worker=? AND status IN ('queued','running') ORDER BY rowid");
  const connected = new Map<string, ServerWebSocket<Watcher> | null>();

  function operate(actor: string, op: string, args: unknown, events: Delivery[]) {
    const lead = actor === coordinator;
    if (!isObject(args)) throw new RequestError(400, "Expected a JSON object");
    if (!allTools.has(op)) throw new RequestError(404, "Unknown operation");
    if (op === "list_workers") {
      if (!lead) throw new RequestError(403, "Coordinator only");
      return { workers: [...auth.actors].filter(id => id !== coordinator).sort()
        .map(id => ({ id, online: !!connected.get(id) })) };
    }
    if (op === "list_tasks") {
      const limit = args.limit === undefined ? 30 : args.limit;
      const offset = args.offset === undefined ? 0 : args.offset;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100
          || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new RequestError(400, "Expected limit 1..100 and a nonnegative safe integer offset");
      }
      return { tasks: lead ? listAll.all(limit, offset) : listWorker.all(actor, limit, offset) };
    }
    const { id } = args;
    if (typeof id !== "string" || !ticketId.test(id)) throw new RequestError(400, "Expected a short ASCII ticket ID");
    const row = lookup.get(id);
    if (op === "assign_task") {
      if (!lead) throw new RequestError(403, "Coordinator only");
      const { worker } = args;
      if (typeof worker !== "string" || worker === coordinator || !auth.actors.has(worker)) {
        throw new RequestError(400, "Unknown worker ID");
      }
      const body = requiredText(args, "body", 8000);
      if (row) {
        if (row.worker !== worker || row.body !== body) {
          throw new RequestError(409, "ID already belongs to a different assignment");
        }
        return row;
      }
      insert.run(id, worker, body);
      events.push(delivery({ id, worker, status: "queued" }));
      return { id, worker, body, status: "queued", result: null, acknowledged: 0 };
    }
    if (!row || (!lead && row.worker !== actor)) throw missing();
    if (op === "get_task") return row;
    if (op === "ack_result") {
      if (!lead) throw new RequestError(403, "Coordinator only");
      if (row.status !== "done" && row.status !== "failed") throw new RequestError(409, "No result yet");
      ack.run(id);
      return { ...row, acknowledged: 1 };
    }
    if (row.worker !== actor) throw new RequestError(403, "Assigned worker only");
    if (op === "claim_task") {
      if (row.status !== "queued") return { claimed_now: false, status: row.status };
      claim.run(id);
      return { claimed_now: true, status: "running", body: row.body };
    }
    const { status } = args;
    if (status !== "done" && status !== "failed") throw new RequestError(400, "Expected done or failed");
    const result = requiredText(args, "result", 12000);
    if (row.status === "running") {
      finish.run(status, result, id);
      events.push(delivery({ id, worker: row.worker, status }));
      return { ...row, status, result };
    }
    if (row.status !== status || row.result !== result) {
      throw new RequestError(409, "Claim the ticket first; a final result is immutable");
    }
    return row;
  }

  const batch = db.transaction((actor: string, source: unknown, events: Delivery[]) =>
    executeCode(engine, source, actor === coordinator ? aTools : workerTools,
      (op, args) => operate(actor, op, args, events)));

  /** The single write path for /v1/tools/* and MCP tools/call: run, then push events to watchers. */
  function dispatch(identity: Identity, op: string, args: unknown) {
    if (identity.expires !== undefined && identity.expires <= Date.now()) {
      throw new RequestError(401, "Access token expired");
    }
    const events: Delivery[] = [];
    const response = op === "execute"
      ? batch.immediate(identity.actor, isObject(args) ? args.code : undefined, events)
      : operate(identity.actor, op, args, events);
    for (const event of events) {
      const watcher = connected.get(event.kind === "result" ? coordinator : event.worker);
      if (watcher) send(watcher, event);
    }
    return response;
  }

  function challenge(message: string, headers: Record<string, string>) {
    const value = oauth
      ? `Bearer resource_metadata="${oauth.resourceMetadataUrl}", scope="${SCOPE}"`
      : `Bearer realm="ticket-channel"`;
    return Response.json({ error: message }, { status: 401, headers: { ...headers, "www-authenticate": value } });
  }

  async function mcpRoute(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    const cors: Record<string, string> = {};
    if (origin !== null) {
      // DNS-rebinding protection required by the MCP transport spec.
      if (!allowedOrigins.has(origin)) return Response.json({ error: "Origin not allowed" }, { status: 403 });
      Object.assign(cors, { "access-control-allow-origin": origin, vary: "Origin",
        "access-control-expose-headers": "www-authenticate, mcp-protocol-version" });
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "POST",
        "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
        "access-control-max-age": "600" } });
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...cors, allow: "POST" } });
    let identity: Identity;
    try {
      const header = request.headers.get("authorization");
      const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
      const viaOAuth = token && oauth && !auth.staticKey(token) ? oauth.verifyAccess(token) : undefined;
      if (viaOAuth) identity = viaOAuth;
      else {
        const credentials = auth.identify(request.headers);
        identity = credentials instanceof Promise ? await credentials : credentials;
      }
      return await handleMcp(request, identity, dispatch, cors);
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) return challenge(error.message, cors);
      if (error instanceof RequestError) return Response.json({ error: error.message }, { status: error.status, headers: cors });
      throw error;
    }
  }

  function send(ws: ServerWebSocket<Watcher>, event: Delivery) {
    if (ws.data.expires !== undefined && ws.data.expires <= Date.now()) {
      ws.close(1008, "Access token expired");
      return false;
    }
    // Disconnect a slow recipient. Its still-pending events will replay from SQLite.
    if (ws.send(JSON.stringify(event)) <= 0) {
      ws.close(1013, "Reconnect to replay queued events");
      return false;
    }
    return true;
  }

  const app = Bun.serve<Watcher>({
    ...address,
    maxRequestBodySize: 128 * 1024,
    async fetch(request, server) {
      try {
        const url = new URL(request.url);
        if (oauth) {
          const handled = await oauth.handle(request, url);
          if (handled) return handled;
        }
        if (url.pathname === "/mcp") return await mcpRoute(request);
        const isSocket = request.method === "GET" && url.pathname === "/v1/events";
        const tool = request.method === "POST" && /^\/v1\/tools\/([a-z_]+)$/.exec(url.pathname);
        if (!isSocket && !tool) throw new RequestError(404, "Unknown endpoint");
        const credentials = auth.identify(request.headers);
        const identity = credentials instanceof Promise ? await credentials : credentials;
        if (isSocket) {
          if (connected.has(identity.actor)) throw new RequestError(409, "This identity already has a watcher");
          connected.set(identity.actor, null);
          if (server.upgrade(request, { data: identity })) return;
          connected.delete(identity.actor);
          throw new RequestError(400, "Expected a WebSocket upgrade");
        }
        let args: unknown;
        try { args = await request.json(); }
        catch { throw new RequestError(400, "Invalid JSON"); }
        return Response.json(dispatch(identity, tool ? tool[1] : "", args));
      } catch (error) {
        if (error instanceof RequestError) return Response.json({ error: error.message }, { status: error.status });
        console.error("Ticket broker request failed", error instanceof Error ? error.name : "Unknown error");
        return Response.json({ error: "Internal broker error" }, { status: 500 });
      }
    },
    websocket: {
      maxPayloadLength: 4096,
      idleTimeout: 60,
      sendPings: true,
      open(ws) {
        connected.set(ws.data.actor, ws);
        if (ws.data.expires !== undefined) {
          const scheduleExpiry = () => {
            const remaining = ws.data.expires! - Date.now();
            if (remaining <= 0) ws.close(1008, "Access token expired");
            else ws.data.expiryTimer = setTimeout(scheduleExpiry, Math.min(remaining, 2_147_483_647));
          };
          scheduleExpiry();
        }
        const rows = ws.data.actor === coordinator ? pendingResults.all() : pendingWorker.all(ws.data.actor);
        for (const row of rows) if (!send(ws, delivery(row))) break;
      },
      close(ws) {
        clearTimeout(ws.data.expiryTimer);
        if (connected.get(ws.data.actor) === ws) connected.delete(ws.data.actor);
      },
      message(ws) { ws.close(1003, "Use HTTP for commands"); },
    },
  });
  const socket = "unix" in address ? address.unix : undefined;
  const info = socket ? lstatSync(socket) : undefined;
  if (socket) chmodSync(socket, 0o600);
  async function shutdown() {
    await app.stop(true);
    db.close();
    if (socket && info) {
      const current = lstatSync(socket, { throwIfNoEntry: false });
      if (current && current.dev === info.dev && current.ino === info.ino) unlinkSync(socket);
    }
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  if (socket) console.log("Listening on Unix socket");
  else if ("hostname" in address) console.log(`Listening on ${app.url.host || address.hostname + ":" + app.port}`);
}

const [command, ...args] = Bun.argv.slice(2);
const { values } = parseArgs({ args, options: {
  keys: { type: "string" }, worker: { type: "string", multiple: true },
  "oauth-config": { type: "string" }, db: { type: "string", default: "tickets.sqlite3" },
  host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8765" },
  socket: { type: "string" }, help: { type: "boolean" },
  "public-url": { type: "string" }, "mcp-allow-origin": { type: "string", multiple: true },
} });
if (values.help || !command || command === "help" || command === "--help") {
  console.log("Usage: ticket-broker-ts init|add-worker|serve --keys PATH [--worker ID] [--db PATH] [--host HOST] [--port PORT] [--socket PATH] [--oauth-config PATH] [--public-url URL] [--mcp-allow-origin ORIGIN]");
} else if (command === "init" || command === "add-worker") {
  const workers = values.worker ?? (command === "init" ? ["B", "C"] : []);
  if (!values.keys || !workers.length) throw new Error("Specify --keys and at least one worker");
  provision(values.keys, workers, command === "add-worker");
} else if (command === "serve") {
  const auth = new Auth(values.keys, values["oauth-config"]);
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port < 0 || port > 65535) throw new Error("Invalid port");
  if (values.socket && lstatSync(values.socket, { throwIfNoEntry: false })) throw new Error("Socket path already exists");
  const allowOrigins = (values["mcp-allow-origin"] ?? []).map(origin => {
    if (new URL(origin).origin !== origin) throw new Error("--mcp-allow-origin expects an origin like https://example.com");
    return origin;
  });
  const publicUrl = values["public-url"] ? validPublicUrl(values["public-url"]) : undefined;
  await serve(auth, values.db, values.socket ? { unix: values.socket } : { hostname: values.host, port },
    { publicUrl, allowOrigins });
} else {
  throw new Error("Expected init, add-worker or serve");
}
