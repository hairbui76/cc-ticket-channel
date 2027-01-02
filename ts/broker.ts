import type { Server } from "bun";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { CHAT_BODY_MAX, Chats } from "./chats";
import { Auth, Identity, RequestError, coordinatorId, coordinatorLabel, provision, provisionApp, provisionCi } from "./auth";
import { Broker, type Watcher, accountHeader, capabilitiesHeader, clientKind, parseReleaseBody, pinAccessMcp, pinAccessV1,
  sessionId, sessionKind, startWriteQueueMetrics, describeError, ticketId } from "./core";
import { Dashboard, clientAddress, forwardedClient, socketClient, trustedProxies } from "./dashboard";
import { connect, databaseUrl, holdBrokerLock, migrate } from "./db";
import { CLI_ACTOR, IdentityReloader, backfillOwner, deleteIdentity, describeIdentities, issueIdentity, loadIdentities, revokeIdentity, rotateIdentity } from "./identities";
import { handleMcp } from "./mcp";
import { migrateSqlite } from "./migrate-sqlite";
import { setPassword, validatePassword, warmDummyHash } from "./passwords";
import { PasswordLimiter } from "./password-limiter";
import { readUsage, USAGE_MAX_BYTES } from "./usage";
import { MODEL_CONFIG_MAX_BYTES, readModelConfig } from "./model-config";
import { readTokens, TOKENS_MAX_BYTES } from "./tokens";
import { errorBody } from "./leases";
import { OAuthServer, PublicWriteGate, SCOPE, validPublicUrl } from "./oauth";
import { Notifier, normalizeNotifySettings } from "./notify";
import { TelegramService, type TelegramFileConfig, readTelegramConfig } from "./telegram";
import { defaultFilesDir, MAX_FILE_BYTES, validateFileName } from "./ticket-files";
import { WriteQueue } from "./write-queue";

type RemoteOptions = {
  filesDir?: string;
  publicUrl?: string; allowOrigins: string[]; coordinatorLabel?: string;
  /** --telegram-config, already read and checked. */
  telegramFile?: TelegramFileConfig | null;
  /** --trusted-proxy: peers whose X-Forwarded-For names the client (see forwardedClient). */
  trustedProxies?: ReadonlySet<string>;
};

/** Shutdown: how long the write queue may take to commit the accepted jobs (TimeoutStopSec must exceed it). */
const SHUTDOWN_DRAIN_MS = 20_000;
/** Shutdown: how long the requests in flight then have to send their answers before connections are closed. */
const SHUTDOWN_ANSWER_MS = 2_000;
/** Shutdown: how long Telegram's polling may take to stop, after the connections are closed. */
const SHUTDOWN_TELEGRAM_MS = 3_000;
/** Shutdown: how long the connect replays and post-commit pushes still running may take before the pool closes. */
const SHUTDOWN_QUIESCE_MS = 5_000;

const BODY_MAX = 128 * 1024;
// 12,000 Unicode code points can occupy 144,000 bytes in escaped JSON.
const LONG_TEXT_BODY_MAX = 192 * 1024;
// 200 price rows, each with a 100-character model and an optional long-context tier.
const PRICE_BODY_MAX = 384 * 1024;

const workerFilesPath = /^\/v1\/tickets\/([^/]+)\/files(?:\/([0-9]+))?$/;

function requestBodyLimit(method: string, path: string): number | undefined {
  // These route handlers read and limit their bodies after authentication.
  if (method === "POST" && ["/api/files", "/v1/usage", "/v1/model-config", "/v1/tokens"].includes(path)) return;
  if (method === "PUT" && path === "/api/token-prices") return PRICE_BODY_MAX;
  if (method === "POST" && ["/mcp", "/api/messages", "/v1/tools/finish_task", "/v1/tools/reply",
    "/v1/tools/message_ticket"].includes(path)) {
    return LONG_TEXT_BODY_MAX;
  }
  return BODY_MAX;
}

/** Apply the route limit to chunked bodies too. */
async function limitedRequest(request: Request, max: number, message = "Request body too large"): Promise<Request> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > max) throw new RequestError(413, message);
  if (declared !== null || !request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        throw new RequestError(413, message);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return new Request(request, { body: Buffer.concat(chunks, size) });
}

/** The per-process session id that /v1 clients send on every request. */
function v1Session(headers: Headers): string {
  const value = headers.get("x-ticket-session");
  if (value === null || !sessionId.test(value)) {
    throw new RequestError(400, "Send X-Ticket-Session with this process's session id");
  }
  return value;
}

async function serve(auth: Auth, url: string, address: { unix: string } | { hostname: string; port: number },
                     remote: RemoteOptions = { allowOrigins: [] }) {
  const sql = connect(url);
  await migrate(sql);
  // Held until exit: rename-actor refuses while any broker holds it (see BROKER_LOCK).
  const brokerLock = await holdBrokerLock(sql);
  // Under the lock, so a rename-actor cannot run between them and the start: coordinator tickets
  // without an owner belong to the --coordinator actor (migration 20, idempotent), and the DB
  // identities join the file tokens (a clash with a file actor refuses to start).
  await backfillOwner(sql, auth.defaultCoordinator);
  const identities = await loadIdentities(sql);
  auth.applyIdentities(identities.rows, identities.revoked);
  // The dummy argon2 hash of the refusals: built now, so the first unknown-ID refusal costs what later ones do.
  await warmDummyHash();
  auth.defaultCoordinatorLabel = remote.coordinatorLabel;
  // TICKET_USAGE_REFRESH_WAIT_MS shortens the refresh wait, for tests only (100..5000).
  const refreshWait = Number(process.env.TICKET_USAGE_REFRESH_WAIT_MS);
  // TICKET_TOKENS_EVENT_MS shortens the SSE "tokens" debounce, for tests only (100..5000).
  const tokensEvent = Number(process.env.TICKET_TOKENS_EVENT_MS);
  // The process's single write queue (ts/write-queue.ts): every broker write, one transaction at a
  // time. Reads (and startup migrate() above) stay outside it.
  // TICKET_WRITE_QUEUE_LIMIT lowers the queue's waiting-job limit, for tests only (1..999): a test
  // can then fill the queue with two blocked jobs.
  const queueLimit = Number(process.env.TICKET_WRITE_QUEUE_LIMIT);
  const queue = new WriteQueue(sql, Number.isInteger(queueLimit) && queueLimit >= 1 && queueLimit < 1000 ? { limit: queueLimit } : {});
  const stopMetrics = startWriteQueueMetrics(queue);
  const broker = new Broker(sql, auth, undefined, {
    queue, filesDir: remote.filesDir,
    ...(Number.isInteger(refreshWait) && refreshWait >= 100 && refreshWait <= 5000 ? { usageRefreshWaitMs: refreshWait } : {}),
    ...(Number.isInteger(tokensEvent) && tokensEvent >= 100 && tokensEvent <= 5000 ? { tokensEventMs: tokensEvent } : {}),
  });
  // Identity changes (CLI or dashboard) commit with NOTIFY identities_changed. Each one reloads the
  // DB identities into Auth and disconnects the actors whose key vanished or changed. Reloads run
  // one at a time. A row that clashes with a file actor or key is left out (logged), never the
  // whole reload: a revocation always takes effect. A failed read is retried with backoff until it
  // succeeds (IdentityReloader), and a full reload also runs every minute (a lost NOTIFY).
  // A password set, changed or reset in any process (the CLI's set-password too) reaches this broker
  // as a reload whose markers changed: that ID's failure limit is cleared (and, once the dashboard
  // exists, the streams of the sessions it ended close).
  const passwordLimiter = new PasswordLimiter();
  let passwordsChanged = (actors: readonly string[]) => { for (const actor of actors) passwordLimiter.clear(actor); };
  const reloader = new IdentityReloader(() => loadIdentities(sql), ({ rows, revoked }) => {
    const { dropped, skipped, passwords, removed } = auth.applyIdentities(rows, revoked, { skipClashes: true });
    if (skipped.length) console.error(`identities: left out (clash with a file, ci, app or OAuth-config actor or key; revoke them): ${skipped.join(", ")}`);
    broker.disconnectActors(dropped);
    broker.forgetActors(removed);
    passwordsChanged(passwords);
  });
  const reloadIdentities = () => reloader.request();
  reloader.start();
  // A dedicated connection. Bun's listen() reconnects after a drop and LISTENs again, calling its
  // third callback each time (the first time too): a full reload then also covers what changed
  // while the connection was down, and the first one what changed since the load above.
  const listener = connect(url, 1);
  // Bun's SQL has listen() at runtime, but its type declarations lack it.
  await (listener as unknown as { listen(channel: string, onNotify: () => void, onListen: () => void): Promise<unknown> })
    .listen("identities_changed", reloadIdentities, reloadIdentities);
  // The unauthenticated writes (OAuth, dashboard sign-in) pass one admission gate before the queue.
  // Password failures on the consent page and the dashboard's sign-in count in one limit.
  const gate = new PublicWriteGate();
  const oauth = remote.publicUrl ? new OAuthServer(sql, auth, remote.publicUrl, passwordLimiter, queue, gate) : undefined;
  if (oauth) {
    await oauth.purge();
    setInterval(() => oauth.purge().catch(() => console.error("OAuth purge failed")), 60 * 60 * 1000).unref();
  }
  // Telegram delivery never blocks a broker operation: sends run outside requests (except the test send).
  const telegram = new TelegramService(sql, { file: remote.telegramFile ?? null, publicUrl: remote.publicUrl ?? null,
    normalizeSettings: normalizeNotifySettings, queue });
  await telegram.start();
  // The notifier's cooldown survives restarts through the delivery log (successful sends only).
  // TICKET_NOTIFY_MINUTE_MS shortens the notifier's minute, scans and wake-ups, for tests only (200..60000).
  const minute = Number(process.env.TICKET_NOTIFY_MINUTE_MS);
  const scaled = Number.isInteger(minute) && minute >= 200 && minute < 60_000
    ? { minuteMs: minute, intervalMs: minute / 2, wakeMs: Math.min(1000, minute / 10) } : {};
  // last_seen of every connected watcher stays at most a minute old, also across a broker restart.
  broker.startHeartbeat();
  const notifier = new Notifier({ sql, broker, publicUrl: remote.publicUrl ?? null, coordinatorLabel: remote.coordinatorLabel,
    settings: () => telegram.settings(), deliver: notice => telegram.sendNotice(notice),
    lastSent: await telegram.recentKeys(Date.now() - 7 * 24 * 3600e3), ...scaled });
  await notifier.start();
  // TICKET_CHAT_GRACE_MS shortens the time a worker has to come back to its answer, for tests only (100..60000).
  const chatGrace = Number(process.env.TICKET_CHAT_GRACE_MS);
  const chats = new Chats(broker, Number.isInteger(chatGrace) && chatGrace >= 100 && chatGrace <= 60_000 ? { graceMs: chatGrace } : {});
  await chats.start();
  const dashboard = new Dashboard(broker, passwordLimiter, remote.publicUrl?.startsWith("https:") ?? false, undefined,
    { coordinatorLabel: remote.coordinatorLabel, telegram, gate, reloadIdentities, chats });
  passwordsChanged = actors => dashboard.passwordsChanged(actors);
  const trusted = remote.trustedProxies ?? new Set<string>();
  const onSocket = "unix" in address;
  if (onSocket) {
    console.error("Unix socket: the client address of the sign-in and OAuth limits is the proxy's CF-Connecting-IP or "
      + "X-Forwarded-For; a request with neither (a local client) has no per-client password limit");
  }
  const allowedOrigins = new Set([...(oauth ? [oauth.issuer] : []), ...remote.allowOrigins]);
  const dispatch = (identity: Identity, op: string, args: unknown) => broker.dispatch(identity, op, args);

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
      const isStatic = !!token && !!auth.staticKey(token);
      const viaOAuth = token && oauth && !isStatic ? await oauth.verifyAccess(token) : undefined;
      if (viaOAuth) identity = { ...viaOAuth, session: "mcp:" + viaOAuth.family };
      else {
        const credentials = auth.identify(request.headers);
        const found = credentials instanceof Promise ? await credentials : credentials;
        identity = { ...found, session: isStatic ? "mcp:static" : "mcp:external" };
      }
      // Coordinators and workers only (the consent page grants no other role); by role, never by ID.
      const role = auth.roleOf(identity.actor);
      if (role !== "coordinator" && role !== "worker") throw new RequestError(403, "Only coordinators and workers use /mcp");
      // Only a pure read (initialize, tools/list, a read tool) may be admitted by the cold pin
      // check; the body is read from a copy, handleMcp parses the same bytes. The pin also records
      // the actor's /mcp activity (mcpSeen), which makes an /mcp-only owner reachable for ask_master.
      const access = pinAccessMcp(await request.clone().json().catch(() => undefined));
      await broker.pin(identity.actor, identity.session!, "mcp", access);
      // A revoke or rotate reloaded while the pin waited: refused, and the pin row it may have re-inserted removed.
      if (!await broker.stillAuthorized(identity.actor, identity.session!, identity.keyDigest)) {
        throw new RequestError(401, "Invalid bearer token");
      }
      return await handleMcp(request, identity, dispatch, cors, { role, label: auth.labelOf(identity.actor) });
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) return challenge(error.message, cors);
      if (error instanceof RequestError) return Response.json(errorBody(error), { status: error.status, headers: cors });
      throw error;
    }
  }

  async function workerChat(request: Request, path: string): Promise<Response> {
    const { actor, keyDigest } = await auth.identify(request.headers);
    const session = v1Session(request.headers);
    const m = /^\/v1\/chat\/turns\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/(transcript|delta|end))?$/.exec(path);
    const post = m?.[2] === "delta" || m?.[2] === "end";
    if (!m || request.method !== (post ? "POST" : "GET") || auth.roleOf(actor) !== "worker") throw new RequestError(404, "Unknown endpoint");
    let body: unknown;
    if (post) {
      const limited = await limitedRequest(request, CHAT_BODY_MAX);
      try { body = await limited.json(); } catch { throw new RequestError(400, "Invalid JSON"); }
    }
    // The body took a while to arrive: the key may have been revoked or rotated meanwhile.
    if (!auth.holdsKey(actor, keyDigest)) throw new RequestError(401, "Unauthorized");
    const answer = m[2] === "delta" ? chats.delta(actor, session, m[1], body) : m[2] === "end" ? await chats.end(actor, session, m[1], body)
      : m[2] === "transcript" ? await chats.transcript(actor, session, m[1]) : await chats.question(actor, session, m[1]);
    return Response.json(answer, { headers: { "cache-control": "no-store" } });
  }

  async function workerFiles(request: Request, url: URL, ticket: string, fileId?: string): Promise<Response> {
    const { actor } = await auth.identify(request.headers);
    try { ticket = decodeURIComponent(ticket); }
    catch { throw new RequestError(404, "Ticket not found"); }
    if (!ticketId.test(ticket) || auth.roleOf(actor) !== "worker") throw new RequestError(404, "Ticket not found");
    const headers = { "cache-control": "no-store" };
    if (request.method === "GET") {
      if (fileId !== undefined) {
        const { blob, headers: download } = await broker.readFile(ticket, Number(fileId), { worker: actor });
        return new Response(blob, { headers: { ...headers, ...download } });
      }
      if (url.searchParams.get("direction") !== "in") throw new RequestError(404, "Unknown endpoint");
      return Response.json({ files: await broker.listFiles(ticket, { worker: actor }) }, { headers });
    }
    await broker.checkFileUpload(actor, ticket);
    const name = validateFileName(url.searchParams.get("name") ?? "");
    const body = await limitedRequest(request, MAX_FILE_BYTES, "File exceeds 15 MB");
    const file = await broker.uploadFile(actor, ticket, name, new Uint8Array(await body.arrayBuffer()));
    return Response.json(file, { status: 201, headers });
  }

  // HTTP requests being handled, so shutdown lets them answer before it closes the connections.
  let inFlight = 0;
  const app = Bun.serve<Watcher>({
    ...address,
    // The upload reader enforces the exact raw file limit; leave room to return its 413.
    maxRequestBodySize: MAX_FILE_BYTES + 1024,
    async fetch(request, server): Promise<Response | undefined> {
      inFlight++;
      try { return await handle(request, server); }
      finally { inFlight--; }
    },
    websocket: {
      maxPayloadLength: 4096,
      idleTimeout: 60,
      sendPings: true,
      open(ws) { void broker.opened(ws); },
      close(ws) { void broker.closed(ws); },
      message(ws) { ws.close(1003, "Use HTTP for commands"); },
    },
  });

  async function handle(request: Request, server: Server<Watcher>): Promise<Response | undefined> {
    try {
      const url = new URL(request.url);
      // An app bearer is exclusive, even on requests that also carry an operator cookie.
      const credential = auth.appCredential(request.headers);
      if (credential) {
        try { return await dashboard.handleApp(request, url, server, credential, req => limitedRequest(req, BODY_MAX)); }
        catch (error) {
          if (error instanceof RequestError) {
            return Response.json(errorBody(error), { status: error.status, headers: { "cache-control": "no-store" } });
          }
          throw error;
        }
      }
      // The client's address, for the public writes' per-address limits. Resolved before the body
      // may be rebuilt (limitedRequest): a rebuilt request has no socket, so no peer address. On the
      // Unix socket only local processes connect (the proxy): its CF-Connecting-IP or X-Forwarded-For.
      const ip = onSocket ? socketClient(request.headers, trusted)
        : forwardedClient(clientAddress(server, request), request.headers.get("x-forwarded-for"), trusted);
      const files = workerFilesPath.exec(url.pathname);
      const workerUpload = request.method === "POST" && files !== null && files[2] === undefined;
      const limit = workerUpload ? undefined : requestBodyLimit(request.method, url.pathname);
      if (limit !== undefined) request = await limitedRequest(request, limit);
      if (oauth) {
        const handled = await oauth.handle(request, url, ip);
        if (handled) return handled;
      }
      if (url.pathname === "/mcp") return await mcpRoute(request);
      const page = await dashboard.handle(request, url, server, ip);
      if (page) return page;
      // Who am I: needs only the bearer key (no session header, no pin), so a client can learn
      // its role and the coordinator's ID before it connects. Older brokers answer 404.
      if (url.pathname === "/v1/me") {
        if (request.method !== "GET") throw new RequestError(405, "Use GET");
        const ci = auth.ciActor(request.headers);
        if (ci) return Response.json({ actor: ci, coordinator: auth.defaultCoordinator, label: remote.coordinatorLabel ?? auth.defaultCoordinator,
          role: "ci" }, { headers: { "cache-control": "no-store" } });
        const found = auth.identify(request.headers);
        const { actor } = found instanceof Promise ? await found : found;
        // label: the caller's own display name (a coordinator's names it in its instructions).
        return Response.json({ actor, coordinator: auth.defaultCoordinator, label: auth.labelOf(actor),
          role: auth.roleOf(actor) }, { headers: { "cache-control": "no-store" } });
      }
      // Goal 20: the CI runner's posts (docs/ci.md). Only a ci token (add-ci) may post: a worker's or
      // the coordinator's valid token is 403. No session header and no pin: the runner is no agent.
      if (url.pathname === "/v1/ci/runs") {
        if (request.method !== "POST") throw new RequestError(405, "Use POST");
        const ci = auth.ciActor(request.headers);
        if (!ci) {
          const found = auth.identify(request.headers);
          if (found instanceof Promise) await found;
          throw new RequestError(403, "Only the ci role may post CI runs");
        }
        let body: unknown;
        try { body = await request.json(); }
        catch { throw new RequestError(400, "Invalid JSON"); }
        return Response.json(await broker.postCiRun(ci, body));
      }
      if (files && (request.method === "GET" || workerUpload)) {
        return await workerFiles(request, url, files[1], files[2]);
      }
      // A worker's chat lane (the protocol: ts/chats.ts). No pin: the worker's live socket is the proof.
      if (url.pathname.startsWith("/v1/chat/")) return await workerChat(request, url.pathname);
      const isSocket = request.method === "GET" && url.pathname === "/v1/events";
      const tool = request.method === "POST" && /^\/v1\/tools\/([a-z_]+)$/.exec(url.pathname);
      // Usage reports share /v1's auth, session header and pin rules, but are no tool.
      const usage = request.method === "POST" && url.pathname === "/v1/usage";
      // So are model-config reports (ts/model-config.ts).
      const modelConfig = request.method === "POST" && url.pathname === "/v1/model-config";
      // And token events (ts/tokens.ts), from workers and the coordinator alike.
      const tokens = request.method === "POST" && url.pathname === "/v1/tokens";
      const release = request.method === "POST" && url.pathname === "/v1/session/release";
      if (!isSocket && !tool && !usage && !modelConfig && !tokens && !release) throw new RequestError(404, "Unknown endpoint");
      const credentials = auth.identify(request.headers);
      const identity = credentials instanceof Promise ? await credentials : credentials;
      const session = v1Session(request.headers);
      // Reject oversized reports before pinning: a rejected report must not claim the actor's session.
      if (usage) request = await limitedRequest(request, USAGE_MAX_BYTES, "Usage report too large");
      if (modelConfig) request = await limitedRequest(request, MODEL_CONFIG_MAX_BYTES, "Model config report too large");
      if (tokens) request = await limitedRequest(request, TOKENS_MAX_BYTES, "Token report too large");
      if (release) return Response.json(await broker.releaseSession(identity.actor, session, parseReleaseBody(await request.text())));
      const client = clientKind(request.headers.get("x-ticket-client"));
      // Only a read tool whose body parses may be admitted by the cold pin check (the body is read
      // from a copy); a malformed body, the WebSocket upgrade, the reports and every other tool
      // take the queued pin.
      const access = tool && pinAccessV1(tool[1]) === "read"
        && await request.clone().json().then(() => true, () => false) ? "read" : "write";
      await broker.pin(identity.actor, session, sessionKind(client), access);
      // A revoke or rotate reloaded while the pin waited (disconnectActors found no socket yet):
      // refused, and the pin row it may have re-inserted removed. Broker.opened checks once more.
      if (!await broker.stillAuthorized(identity.actor, session, identity.keyDigest)) {
        throw new RequestError(401, "Invalid bearer token");
      }
      if (isSocket) {
        if (broker.connected.has(identity.actor)) throw new RequestError(409, "This identity already has a watcher");
        broker.connected.set(identity.actor, null);
        const account = accountHeader(request.headers.get("x-ticket-account"));
        const capabilities = capabilitiesHeader(request.headers.get("x-ticket-capabilities"));
        if (server.upgrade(request, { data: { ...identity, session, client, account, capabilities, sent: new Set<number>(), replaying: true, backlog: [] } })) return;
        broker.connected.delete(identity.actor);
        throw new RequestError(400, "Expected a WebSocket upgrade");
      }
      if (usage) return Response.json(await broker.reportUsage(identity.actor, await readUsage(request), session));
      if (modelConfig) return Response.json(await broker.reportModelConfig(identity.actor, await readModelConfig(request), session));
      if (tokens) return Response.json(await broker.reportTokens(identity.actor, await readTokens(request), session));
      let args: unknown;
      try { args = await request.json(); }
      catch { throw new RequestError(400, "Invalid JSON"); }
      // A tool call may declare capabilities itself (X-Ticket-Capabilities), as the watcher's upgrade does.
      return Response.json(await broker.dispatch(identity, tool ? tool[1] : "", args, session,
        capabilitiesHeader(request.headers.get("x-ticket-capabilities"))));
    } catch (error) {
      if (error instanceof RequestError) return Response.json(errorBody(error), { status: error.status });
      console.error(`Ticket broker request failed: ${describeError(error)}`);
      return Response.json({ error: "Internal broker error" }, { status: 500 });
    }
  }
  const socket = "unix" in address ? address.unix : undefined;
  const info = socket ? lstatSync(socket) : undefined;
  if (socket) chmodSync(socket, 0o600);
  async function shutdown() {
    // 1. No new background work: the heartbeat, the notifier and the metrics timer stop; no new
    //    connect replay starts and a running one stops at its next step.
    broker.stopHeartbeat();
    broker.beginShutdown();
    chats.stop();
    notifier.stop();
    stopMetrics();
    // 2. No new connections (HTTP or WebSocket); the requests in flight go on and get their answers.
    const stopped = app.stop(false);
    // 3. The queue refuses new jobs (503) and commits the accepted ones; their callers are still
    //    connected, so each one hears how its write ended. Then the requests still answering finish.
    let drained = true;
    try {
      await queue.drain({ timeoutMs: SHUTDOWN_DRAIN_MS });
    } catch (error) {
      drained = false;
      console.error(error instanceof Error ? error.message : "write-queue: drain failed");
    }
    const answered = Date.now() + SHUTDOWN_ANSWER_MS;
    while (inFlight > 0 && Date.now() < answered) await Bun.sleep(10);
    // 4. Whatever is still open (watcher sockets, a request that did not finish) is closed.
    await app.stop(true);
    await stopped;
    if (socket && info) {
      const current = lstatSync(socket, { throwIfNoEntry: false });
      if (current && current.dev === info.dev && current.ino === info.ino) unlinkSync(socket);
    }
    // 5. Telegram's polling, after the connections, with its own bound: a send in flight (up to
    //    MAX_ATTEMPTS slow calls) must not hold the shutdown.
    let telegramTimer: ReturnType<typeof setTimeout> | undefined;
    const telegramStopped = await Promise.race([telegram.stop().then(() => true),
      new Promise<false>(resolve => { telegramTimer = setTimeout(() => resolve(false), SHUTDOWN_TELEGRAM_MS); })]);
    clearTimeout(telegramTimer);
    if (!telegramStopped) console.error(`telegram: still stopping after ${SHUTDOWN_TELEGRAM_MS} ms; exiting without it`);
    // 6. The pool closes only under no running job. A job still running after the drain timeout
    //    keeps its connection: the process exits and the database aborts that open transaction, so
    //    no job is ever half closed under its caller.
    const running = queue.stats().running;
    if (!drained && running) {
      console.error(`write-queue: exiting with ${running.label} still running; the database aborts its transaction`);
      process.exit(1);
    }
    // The connect replays, pushes and presence writes still running end (bounded) before the pool
    // closes; what is cut off logs a "skipped: the broker is shutting down" line.
    await broker.quiesce(SHUTDOWN_QUIESCE_MS);
    brokerLock.release();
    await listener.close();
    await reloader.stop();
    await sql.close();
    // Telegram's call still in flight would keep the process alive until it times out.
    if (!telegramStopped) process.exit(0);
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  if (socket) console.log("Listening on Unix socket");
  else if ("hostname" in address) console.log(`Listening on ${app.url.host || address.hostname + ":" + app.port}`);
}

const [command, ...args] = Bun.argv.slice(2);
// rename-actor parses its own options and runs alone (ts/rename-actor.ts).
if (command === "rename-actor") process.exit(await (await import("./rename-actor")).main(args));
/** The identity commands: DB writes the running brokers reload on NOTIFY (ts/identities.ts). */
const IDENTITY_COMMANDS = new Set(["add-admin", "add-coordinator", "rotate", "revoke", "delete-identity", "list-identities", "set-password"]);

/**
 * The password for set-password and add-admin/add-coordinator --password: with --stdin the first line
 * of standard input (its line ending removed, nothing trimmed), else typed twice at the terminal
 * without echo. Prompts go to stderr; the password is never printed.
 */
async function readNewPassword(fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const text = await Bun.stdin.text();
    const end = text.indexOf("\n");
    return validatePassword((end === -1 ? text : text.slice(0, end)).replace(/\r$/, ""));
  }
  if (!process.stdin.isTTY) throw new RequestError(400, "No terminal to read the password from: pass --stdin");
  const { createInterface } = await import("node:readline");
  const reader = createInterface({ input: process.stdin, terminal: false });
  const lines = reader[Symbol.asyncIterator]();
  const echo = (on: boolean) => Bun.spawnSync(["stty", on ? "echo" : "-echo"], { stdin: "inherit" });
  const restore = () => { echo(true); process.exit(130); };
  process.once("SIGINT", restore);
  const ask = async (prompt: string) => {
    process.stderr.write(prompt);
    echo(false);
    try { return (await lines.next()).value as string | undefined; }
    finally { echo(true); process.stderr.write("\n"); }
  };
  try {
    const first = await ask("New password (8 to 256 characters): ");
    if (first === undefined) throw new RequestError(400, "No password entered");
    const password = validatePassword(first);
    const again = await ask("Repeat it: ");
    if (again?.normalize("NFC") !== password) throw new RequestError(400, "The passwords do not match");
    return password;
  } finally {
    process.off("SIGINT", restore);
    await lines.return?.();
    // Release the terminal: a stdin still read from keeps the process alive after the command ends.
    reader.close();
    process.stdin.pause();
    process.stdin.destroy();
  }
}
const { values, positionals } = parseArgs({ args, allowPositionals: command === "add-app" || IDENTITY_COMMANDS.has(command), options: {
  keys: { type: "string" }, worker: { type: "string", multiple: true }, workers: { type: "string" }, id: { type: "string" },
  "files-dir": { type: "string" }, "oauth-config": { type: "string" }, "database-url-file": { type: "string" }, db: { type: "string" },
  host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8765" },
  socket: { type: "string" }, help: { type: "boolean" },
  "public-url": { type: "string" }, "mcp-allow-origin": { type: "string", multiple: true },
  "coordinator-label": { type: "string" }, coordinator: { type: "string" },
  "telegram-config": { type: "string" }, "trusted-proxy": { type: "string", multiple: true }, label: { type: "string" },
  password: { type: "boolean" }, stdin: { type: "boolean" },
} });
if (values.help || !command || command === "help" || command === "--help") {
  console.log("Usage:\n"
    + "  ticket-broker-ts init|add-worker --keys PATH [--worker ID] [--coordinator ID]\n"
    + "  ticket-broker-ts add-ci --keys PATH [--id ci] [--coordinator ID]   (a CI runner's token: it may only post CI runs)\n"
    + "  ticket-broker-ts add-app NAME --keys PATH --workers a,b [--coordinator ID]\n"
    + "  ticket-broker-ts serve --keys PATH [--database-url-file PATH] [--files-dir PATH] [--host HOST] [--port PORT] [--socket PATH]\n"
    + "                   [--oauth-config PATH] [--public-url URL] [--mcp-allow-origin ORIGIN]\n"
    + "                   [--coordinator ID] [--coordinator-label NAME] [--telegram-config PATH]\n"
    + "                   [--trusted-proxy IP ...]\n"
    + "  ticket-broker-ts add-admin ID [--password] | add-coordinator ID [--label NAME] [--password] | rotate ID | revoke ID\n"
    + "                   | delete-identity ID | list-identities | set-password ID [--stdin]\n"
    + "                   --keys PATH [--database-url-file PATH] [--oauth-config PATH] [--coordinator ID]\n"
    + "  ticket-broker-ts migrate-sqlite --db OLD.sqlite3 [--database-url-file PATH]\n"
    + "  ticket-broker-ts rename-actor --from ID --to ID [--database-url-file PATH | --database-url URL]\n"
    + "                   [--dry-run] [--ignore-other-connections]   (stop the broker first; --help for details)\n"
    + "The database URL comes from --database-url-file or TICKET_DATABASE_URL, and the public URL from\n"
    + "--public-url or TICKET_PUBLIC_URL. --coordinator (or TICKET_COORDINATOR, default A) is the coordinator's\n"
    + "actor ID; <keys>/<ID>.token must exist and every other actor is a worker. --coordinator-label (or\n"
    + "TICKET_COORDINATOR_LABEL, default the coordinator ID) is the name the dashboard and the /mcp\n"
    + "instructions show for it. init creates <keys>/<coordinator>.token; add-worker requires it.\n"
    + "add-app prints its Bearer token once. App credentials load at startup. To revoke one, delete\n"
    + "<keys>/NAME.token and <keys>/NAME.app.json, then restart the broker.\n"
    + "--files-dir defaults to ticket-files under the data directory.\n"
    + "Telegram notifications are set up on the dashboard (Settings > Notifications), or read-only from\n"
    + "--telegram-config (or TICKET_TELEGRAM_CONFIG): a mode-600 JSON file {\"bot_token\": \"...\",\n"
    + "\"chat_ids\": [123], \"settings\": {...}} whose token, chats and settings the dashboard cannot change.\n"
    + "--trusted-proxy IP (repeatable, default none) names a reverse proxy: only for a request from it does\n"
    + "the broker read X-Forwarded-For, and the client is its right-most entry that is no trusted proxy.\n"
    + "That address keys the per-address limits of the public writes (OAuth, dashboard sign-in).\n"
    + "Identities: add-admin and add-coordinator issue an identity in the database and print its token once\n"
    + "(nothing is written to <keys>); rotate prints a new token for the same ID; revoke ends an identity or a\n"
    + "file-token worker (its file is then ignored; delete it by hand) with its OAuth grants, dashboard sessions\n"
    + "and pin. Running brokers apply each change at once, no restart. The --coordinator actor can be neither\n"
    + "revoked nor rotated, nor can the last admin be revoked. delete-identity deletes a revoked issued identity\n"
    + "that has no tickets, messages, events or usage, which frees its ID. They take serve's --keys, --oauth-config and\n"
    + "--coordinator (to check IDs against the file actors) and its database URL, and migrate the database first.\n"
    + "set-password sets or resets an admin's or coordinator's password (workers have none; the --coordinator\n"
    + "actor may have one) and ends the dashboard sessions and OAuth grants opened with the old one. It reads\n"
    + "the password twice from the terminal without echo, or its first line from stdin with --stdin;\n"
    + "add-admin and add-coordinator --password set an initial one the same way. Passwords are 8 to 256 characters.");
} else if (command === "init" || command === "add-worker") {
  const workers = values.worker ?? (command === "init" ? ["B", "C"] : []);
  if (!values.keys || !workers.length) throw new Error("Specify --keys and at least one worker");
  provision(values.keys, workers, command === "add-worker", coordinatorId(values.coordinator ?? process.env.TICKET_COORDINATOR));
} else if (command === "add-ci") {
  if (!values.keys) throw new Error("Specify --keys");
  provisionCi(values.keys, values.id ?? "ci", coordinatorId(values.coordinator ?? process.env.TICKET_COORDINATOR));
} else if (command === "add-app") {
  if (!values.keys || !values.workers || positionals.length !== 1) throw new Error("Specify NAME, --keys and --workers");
  console.log(provisionApp(values.keys, positionals[0], values.workers.split(",").map(worker => worker.trim()),
    coordinatorId(values.coordinator ?? process.env.TICKET_COORDINATOR)));
} else if (command === "serve") {
  if (values.db) throw new Error("--db was removed from serve; use --database-url-file (see migrate-sqlite)");
  const url = databaseUrl(values["database-url-file"]);
  const dataDir = dirname(values["database-url-file"] ?? values.keys ?? "./keys");
  const auth = new Auth(values.keys, values["oauth-config"], coordinatorId(values.coordinator ?? process.env.TICKET_COORDINATOR));
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port < 0 || port > 65535) throw new Error("Invalid port");
  if (values.socket && lstatSync(values.socket, { throwIfNoEntry: false })) throw new Error("Socket path already exists");
  const allowOrigins = (values["mcp-allow-origin"] ?? []).map(origin => {
    if (new URL(origin).origin !== origin) throw new Error("--mcp-allow-origin expects an origin like https://example.com");
    return origin;
  });
  // TICKET_PUBLIC_URL lets Compose set the public URL optionally; an empty value means none.
  const publicUrlValue = values["public-url"] ?? (process.env.TICKET_PUBLIC_URL?.trim() || undefined);
  const publicUrl = publicUrlValue ? validPublicUrl(publicUrlValue) : undefined;
  const label = coordinatorLabel(values["coordinator-label"] ?? process.env.TICKET_COORDINATOR_LABEL,
    [...auth.actors, ...auth.ciActors], auth.defaultCoordinator);
  const telegramPath = values["telegram-config"] ?? (process.env.TICKET_TELEGRAM_CONFIG?.trim() || undefined);
  const telegramFile = telegramPath ? readTelegramConfig(telegramPath) : null;
  await serve(auth, url, values.socket ? { unix: values.socket } : { hostname: values.host, port },
    { filesDir: values["files-dir"] ?? defaultFilesDir(dataDir),
      publicUrl, allowOrigins, coordinatorLabel: label, telegramFile, trustedProxies: trustedProxies(values["trusted-proxy"] ?? []) });
} else if (IDENTITY_COMMANDS.has(command)) {
  if (!values.keys || positionals.length !== (command === "list-identities" ? 0 : 1)) {
    throw new Error(command === "list-identities" ? "Specify --keys" : "Specify ID and --keys");
  }
  if (values.label !== undefined && command !== "add-coordinator") throw new Error("--label goes with add-coordinator only");
  if (values.password && command !== "add-admin" && command !== "add-coordinator") throw new Error("--password goes with add-admin and add-coordinator only");
  if (values.stdin && command !== "set-password" && !values.password) throw new Error("--stdin goes with set-password or --password only");
  const auth = new Auth(values.keys, values["oauth-config"], coordinatorId(values.coordinator ?? process.env.TICKET_COORDINATOR));
  const sql = connect(databaseUrl(values["database-url-file"]), 2);
  try {
    // Read before any database work, so a refused password changes nothing.
    const password = command === "set-password" || values.password ? await readNewPassword(values.stdin === true) : null;
    // Migrations 20 and 21 exist before any identity is written (and before a new broker starts on them).
    await migrate(sql);
    const { rows, revoked } = await loadIdentities(sql);
    // revoke, delete-identity and list-identities go on past a clashing row (so it can be seen and revoked); issue
    // and rotate refuse while one exists.
    // set-password too: it is how a locked-out admin recovers.
    const lenient = command === "revoke" || command === "delete-identity" || command === "list-identities" || command === "set-password";
    const { skipped } = auth.applyIdentities(rows, revoked, { skipClashes: lenient });
    if (skipped.length) console.error(`warning: these identities clash with a file, ci, app or OAuth-config actor or key: ${skipped.join(", ")}`);
    const id = positionals[0];
    if (command === "add-admin") console.log(await issueIdentity(sql, auth, id, "admin", null, CLI_ACTOR, password));
    else if (command === "add-coordinator") console.log(await issueIdentity(sql, auth, id, "coordinator", values.label ?? null, CLI_ACTOR, password));
    else if (command === "set-password") {
      await setPassword(sql, auth, id, password!, CLI_ACTOR);
      console.error(`set-password: password set for ${id}`);
    }
    else if (command === "rotate") console.log(await rotateIdentity(sql, auth, id, CLI_ACTOR));
    else if (command === "revoke") await revokeIdentity(sql, id, CLI_ACTOR, auth);
    else if (command === "delete-identity") {
      await deleteIdentity(sql, auth, id, CLI_ACTOR);
      console.error(`delete-identity: ${id} deleted`);
    }
    else console.log(describeIdentities(auth, rows));
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    console.error(`${command}: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await sql.close();
  }
} else if (command === "migrate-sqlite") {
  if (!values.db) throw new Error("Specify --db OLD.sqlite3");
  const summary = await migrateSqlite(values.db, databaseUrl(values["database-url-file"]));
  console.log(JSON.stringify(summary));
} else {
  throw new Error("Expected init, add-worker, add-ci, add-app, serve, migrate-sqlite, rename-actor or an identity command (see --help)");
}
