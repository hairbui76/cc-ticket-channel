// A chat worker without a model: it follows the WORKER PROTOCOL in ts/chats.ts and nothing else (no
// tickets, no tools). The tests drive it in process; scripts/chat-smoke.ts runs it as a process, with
// the real workers' environment: TICKET_BROKER, TICKET_ACTOR, TICKET_TOKEN_FILE.
//
// Its answer repeats every message of the user it knows of in that session, so a reader sees whether the
// conversation came along. A message with "count" in it gets a long answer, one number per step.
import { readFileSync } from "node:fs";
import WebSocket from "ws";

type Turn = { turn: string; chat: string; session_id: string | null; transcript: boolean; model: string | null; effort: string | null; offset: number };
type Job = Turn & { text: string; whole: string | null; stopped: boolean; wake?: () => void };
export type FakeChatWorkerOptions = {
  broker: string; actor: string; token: string; capabilities?: string[];
  /** Milliseconds between two pieces of text. */
  stepMs?: number; account?: string;
  models?: { id: string; label: string; efforts: string[]; default_effort: string | null }[];
};
export const FAKE_MODELS = [
  { id: "claude-sonnet-5-6", label: "Sonnet", efforts: ["low", "medium", "high"], default_effort: "high" },
  { id: "claude-opus-5-6", label: "Opus", efforts: ["low", "medium", "high"], default_effort: "high" },
];

export class FakeChatWorker {
  /** Every chat push, as it came. */
  readonly pushes: any[] = [];
  readonly session = crypto.randomUUID();
  /** What each agent session heard from the user. */
  readonly sessions = new Map<string, string[]>();
  private readonly jobs = new Map<string, Job>();
  private ws?: WebSocket;
  private closed = false;

  constructor(private readonly options: FakeChatWorkerOptions) {}

  private headers() {
    return { Authorization: `Bearer ${this.options.token}`, "X-Ticket-Session": this.session, "X-Ticket-Client": "claude-worker",
      "X-Ticket-Capabilities": (this.options.capabilities ?? ["web-chat", "web-chat-lane.2"]).join(","),
      ...(this.options.account ? { "X-Ticket-Account": this.options.account } : {}) };
  }

  /** One request to the broker: its status and JSON body. */
  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const response = await fetch(new URL(path, this.options.broker), { method, headers: { ...this.headers(), "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  /** Connect once; the promise settles when the socket is open. */
  async connect() {
    const url = new URL("v1/events", this.options.broker);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url, { headers: this.headers() });
    this.ws = ws;
    ws.on("message", data => {
      const event = JSON.parse(String(data));
      if (typeof event.kind !== "string" || !event.kind.startsWith("chat_")) return;
      this.pushes.push(event);
      this.onPush(event);
    });
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    ws.on("error", () => {});
    const reported = await this.call("POST", "v1/model-config", { current: { model: "claude-opus-5-6", effort: "high" }, models: this.options.models ?? FAKE_MODELS,
      applies: "next_turn", applied_request_id: null, observed_at: new Date().toISOString() });
    if (reported.status !== 200) throw new Error(`model-config: ${reported.status} ${JSON.stringify(reported.body)}`);
  }

  /** The socket goes, the process stays: its answers wait for the next connect(). */
  async disconnect() {
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => { ws.once("close", () => resolve()); ws.close(); });
  }

  async close() {
    this.closed = true;
    for (const job of this.jobs.values()) job.wake?.();
    await this.disconnect();
  }

  /** What a push does; a test that answers by hand replaces it. */
  onPush = (event: any) => {
    if (event.kind === "chat_turn") {
      // Known: the running answer goes on from where the broker is.
      const known = this.jobs.get(event.turn);
      if (known) { known.offset = event.offset; return; }
      const job: Job = { ...event, offset: 0, text: "", whole: null, stopped: false };
      this.jobs.set(job.turn, job);
      void this.answer(job).catch(error => console.error(`fake chat worker: ${error}`)).finally(() => this.jobs.delete(job.turn));
    } else if (event.kind === "chat_stop") {
      const job = this.jobs.get(event.turn);
      if (job) { job.stopped = true; job.wake?.(); }
    }
  };

  private async answer(job: Job) {
    const path = `v1/chat/turns/${job.turn}`, asked = await this.call("GET", path);
    if (asked.status !== 200) return;
    const session = job.session_id ?? crypto.randomUUID(), heard = this.sessions.get(session) ?? [];
    if (job.transcript) {
      const before = await this.call("GET", `${path}/transcript`);
      if (before.status !== 200) return;
      heard.push(...before.body.messages.filter((m: any) => m.role === "user").map((m: any) => m.text));
    }
    heard.push(asked.body.text);
    this.sessions.set(session, heard);
    const pieces = /\bcount\b/i.test(asked.body.text) ? Array.from({ length: 400 }, (_, i) => `${i + 1}\n`)
      : `You said: ${heard.join(" | ")}`.match(/\S+\s*/g)!;
    for (let next = 0; next < pieces.length || job.offset < job.text.length; ) {
      if (this.closed) return;
      if (job.stopped) break;
      if (next < pieces.length) job.text += pieces[next++];
      const sent = await this.send(job, `${path}/delta`, { offset: job.offset, text: job.text.slice(job.offset) });
      if (sent === null) return;
      job.offset = Math.min(sent.offset, job.text.length);
      if (sent.stop) job.stopped = true;
      await new Promise<void>(resolve => { job.wake = resolve; setTimeout(resolve, this.options.stepMs ?? 20); });
    }
    for (;;) {
      const ended = await this.send(job, `${path}/end`, { state: job.stopped ? "stopped" : "done", length: job.text.length, session_id: session,
        tokens: { input: 100, cached_input: 0, cache_creation: 0, output: job.text.length } });
      if (ended === null || ended.ended) return;
      await this.send(job, `${path}/delta`, { offset: ended.offset, text: job.text.slice(ended.offset) });
    }
  }

  /** Post until the broker takes it (503: later); null when the turn is not this worker's any more. */
  private async send(job: Job, path: string, body: unknown): Promise<any> {
    while (!this.closed) {
      const reply = await this.call("POST", path, body).catch(() => ({ status: 503, body: null }));
      if (reply.status === 200) return reply.body;
      if (reply.status !== 503) return null;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
  }
}

if (import.meta.main) {
  const { TICKET_BROKER, TICKET_ACTOR, TICKET_TOKEN_FILE } = process.env;
  if (!TICKET_BROKER || !TICKET_ACTOR || !TICKET_TOKEN_FILE) throw new Error("Set TICKET_BROKER, TICKET_ACTOR and TICKET_TOKEN_FILE");
  const worker = new FakeChatWorker({ broker: TICKET_BROKER, actor: TICKET_ACTOR, token: readFileSync(TICKET_TOKEN_FILE, "utf8").trim(), stepMs: 30 });
  await worker.connect();
  console.log(`Connected as ${TICKET_ACTOR}`);
}
