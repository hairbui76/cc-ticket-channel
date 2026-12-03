import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { actorId, coordinator, isObject, RequestError } from "./auth";
import { executeTicket } from "./codex-app-server";

type Credential = {
  renewable: boolean;
  get: () => Promise<string>;
  invalidate: (key: string) => void;
};

function oauthCredential(path: string): Credential {
  const config: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isObject(config)) throw new Error("Invalid OAuth configuration");
  const { token_url, client_id, client_secret, scope, audience } = config;
  if (typeof token_url !== "string" || typeof client_id !== "string" || !client_id.trim()
      || typeof client_secret !== "string" || !client_secret.trim() || typeof scope !== "string" || !scope.trim()
      || (audience !== undefined && typeof audience !== "string")) {
    throw new Error("Expected token_url, client_id, client_secret, scope and an optional audience");
  }
  const url = new URL(token_url);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("OAuth token_url must be HTTPS without credentials or a fragment");
  }
  const formEncode = (value: string) => new URLSearchParams([["", value]]).toString().slice(1);
  const basic = Buffer.from(`${formEncode(client_id)}:${formEncode(client_secret)}`).toString("base64");
  const body = new URLSearchParams({ grant_type: "client_credentials", scope });
  if (typeof audience === "string") body.set("audience", audience);
  let cached: { key: string; refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;
  async function refresh() {
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: "Basic " + basic }, body,
      redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`OAuth token endpoint returned HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!isObject(data) || typeof data.access_token !== "string" || !/^[!-~]+$/.test(data.access_token)
        || typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer"
        || typeof data.expires_in !== "number" || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      throw new Error("Expected a Bearer access token and a positive expires_in");
    }
    const refreshAt = performance.now() + (data.expires_in - Math.min(30, data.expires_in / 2)) * 1000;
    cached = { key: data.access_token, refreshAt };
    return cached.key;
  }
  return {
    renewable: true,
    get() {
      if (cached && cached.refreshAt > performance.now()) return Promise.resolve(cached.key);
      return pending ??= refresh().finally(() => { pending = undefined; });
    },
    invalidate(key) { if (cached?.key === key) cached = undefined; },
  };
}

type Options = {
  actor: string;
  broker: URL;
  socket?: string;
  cwd: string;
  timeout: number;
  codex: string;
  credential: Credential;
};

const report = (message: string) => console.error(`[ticket-codex] ${message}`);

function config(): Options | undefined {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
    actor: { type: "string", default: process.env.TICKET_ACTOR },
    broker: { type: "string", default: process.env.TICKET_BROKER ?? "http://127.0.0.1:8765" },
    "token-file": { type: "string", default: process.env.TICKET_TOKEN_FILE },
    "oauth-config": { type: "string", default: process.env.TICKET_OAUTH_CONFIG },
    socket: { type: "string", default: process.env.TICKET_SOCKET },
    cwd: { type: "string" }, codex: { type: "string", default: "codex" },
    timeout: { type: "string", default: "1800" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: bun run codex-worker --actor ID --cwd PROJECT [--broker URL] [--token-file PATH | --oauth-config PATH] [--socket PATH] [--codex COMMAND] [--timeout SECONDS]");
    return;
  }
  const { actor } = values;
  if (!actor || !actorId.test(actor) || actor === coordinator) throw new Error("Set a registered worker ID, for example B");
  const broker = new URL(values.socket ? "http://localhost" : values.broker);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(broker.hostname);
  if ((broker.protocol !== "https:" && !(broker.protocol === "http:" && loopback)) ||
      broker.username || broker.password || broker.search || broker.hash) {
    throw new Error("Use a local HTTP or remote HTTPS broker without credentials, query or fragment");
  }
  broker.pathname = broker.pathname.replace(/\/+$/, "") + "/";
  const codex = Bun.which(values.codex);
  const timeout = Number(values.timeout);
  if (!values.cwd || !statSync(values.cwd).isDirectory() || !codex ||
      !Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483) {
    throw new Error("Provide an existing --cwd, a valid timeout and an installed Codex CLI");
  }
  if (values["oauth-config"] && values["token-file"]) {
    throw new Error("Choose either --oauth-config or --token-file");
  }
  let credential: Credential;
  if (values["oauth-config"]) {
    credential = oauthCredential(values["oauth-config"]);
  } else {
    const key = readFileSync(values["token-file"] ?? join(homedir(), ".ticket-channel", actor + ".token"), "ascii").trim();
    if (!/^[!-~]+$/.test(key)) throw new Error("Expected a nonempty Bearer token");
    credential = { renewable: false, get: async () => key, invalidate() {} };
  }
  return { actor, broker, socket: values.socket, cwd: realpathSync(values.cwd), timeout, codex, credential };
}

class Worker {
  private queue: string[] = [];
  private pending = new Set<string>();
  private processing?: Promise<void>;
  /** One session per process: the broker pins this actor to it (reset from the dashboard). */
  private session = randomUUID();

  constructor(private options: Options, private signal: AbortSignal) {}

  private headers(key: string) {
    return { Authorization: "Bearer " + key, "X-Ticket-Actor": this.options.actor, "X-Ticket-Session": this.session };
  }

  private async operation(tool: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    let delay = 1000;
    while (true) {
      this.signal.throwIfAborted();
      try {
        const key = await this.options.credential.get();
        const response = await fetch(new URL("v1/tools/" + tool, this.options.broker), {
          method: "POST", headers: { ...this.headers(key), "content-type": "application/json" },
          body: JSON.stringify(payload), redirect: "error", unix: this.options.socket,
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(15000)]),
        });
        if (response.status === 401) this.options.credential.invalidate(key);
        if (!response.ok) {
          await response.body?.cancel();
          const renew = response.status === 401 && this.options.credential.renewable;
          if (!renew && ![408, 429].includes(response.status) && response.status < 500) {
            throw new RequestError(response.status, `Broker returned HTTP ${response.status}`);
          }
          throw new Error(`Broker returned HTTP ${response.status}`);
        }
        const data: unknown = await response.json();
        if (!isObject(data)) throw new Error("Invalid broker response");
        return data;
      } catch (error) {
        if (error instanceof RequestError) throw error;
        this.signal.throwIfAborted();
        report(`${tool} for ${payload.id} interrupted. Retrying.`);
      }
      await sleep(delay, undefined, { signal: this.signal });
      delay = Math.min(delay * 2, 20000);
    }
  }

  private async processQueue() {
    while (this.queue.length && !this.signal.aborted) {
      const id = this.queue.shift()!;
      try {
        const claim = await this.operation("claim_task", { id });
        if (claim.claimed_now !== true || typeof claim.body !== "string") {
          report(`Ticket ${id} was already claimed or finished`);
          continue;
        }
        const { codex, cwd, timeout } = this.options;
        const outcome = await executeTicket(codex, cwd, timeout, id, claim.body, this.signal);
        await this.operation("finish_task", {
          id, status: outcome.status, result: Array.from(outcome.result.trim()).slice(0, 12000).join(""),
        });
        report(`Reported ticket ${id} as ${outcome.status}`);
      } catch (error) {
        if (this.signal.aborted) break;
        report(`Ticket ${id}: ${error instanceof Error ? error.message : "worker error"}`);
      } finally {
        this.pending.delete(id);
      }
    }
  }

  private consume(ws: WebSocket, message: WebSocket.RawData) {
    let event: unknown;
    try { event = JSON.parse(message.toString()); } catch { return; }
    if (!isObject(event) || event.worker !== this.options.actor || typeof event.id !== "string"
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(event.id) || this.pending.has(event.id)) return;
    if (event.kind === "recover") {
      report(`Ticket ${event.id} was already claimed. Inspect the previous run before retrying.`);
    } else if (event.kind === "assigned") {
      if (this.queue.length >= 128) {
        ws.close(1013, "Reconnect to replay queued events");
        return;
      }
      this.pending.add(event.id);
      this.queue.push(event.id);
      this.processing ??= this.processQueue().finally(() => { this.processing = undefined; });
    }
  }

  private async connect(): Promise<void> {
    const key = await this.options.credential.get();
    this.signal.throwIfAborted();
    const url = new URL("v1/events", this.options.broker);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socketPath = this.options.socket;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: this.headers(key), handshakeTimeout: 15000, maxPayload: 16384,
        ...(socketPath ? { createConnection: () => createConnection(socketPath) } : {}),
      });
      const stop = () => ws.terminate();
      this.signal.addEventListener("abort", stop, { once: true });
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let waitingForPong = false;
      ws.on("open", () => {
        report(`Connected as ${this.options.actor}`);
        heartbeat = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (waitingForPong) ws.terminate();
          else {
            waitingForPong = true;
            ws.ping();
          }
        }, 20000);
      });
      ws.on("pong", () => { waitingForPong = false; });
      ws.on("message", data => this.consume(ws, data));
      ws.on("unexpected-response", (_request, response) => {
        if (response.statusCode === 401) this.options.credential.invalidate(key);
        response.destroy();
        ws.terminate();
        reject(new Error(`Broker connection returned HTTP ${response.statusCode}`));
      });
      ws.on("error", reject);
      ws.on("close", () => {
        clearInterval(heartbeat);
        this.signal.removeEventListener("abort", stop);
        resolve();
      });
    });
  }

  async run() {
    let delay = 1000;
    try {
      while (!this.signal.aborted) {
        const started = performance.now();
        try { await this.connect(); }
        catch (error) { if (!this.signal.aborted) report(error instanceof Error ? error.message : "Broker disconnected"); }
        if (performance.now() - started > 20000) delay = 1000;
        await sleep(delay, undefined, { signal: this.signal });
        delay = Math.min(delay * 2, 20000);
      }
    } finally {
      await this.processing;
    }
  }
}

try {
  const options = config();
  if (options) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try { await new Worker(options, abort.signal).run(); }
    catch (error) { if (!abort.signal.aborted) throw error; }
    finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
} catch (error) {
  report(error instanceof Error ? error.message : "Worker failed");
  process.exitCode = 1;
}
