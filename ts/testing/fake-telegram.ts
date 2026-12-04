// A fake Telegram Bot API for tests (never call api.telegram.org from a test). Serve it, point
// BotApi at `base` (or TICKET_TELEGRAM_API at it for a broker subprocess) and script it:
// bots by token, queued updates for getUpdates, and failures per method.
export type FakeCall = { token: string; method: string; params: any };
export type FakeReply = { status: number; body: unknown; delayMs?: number };

export class FakeTelegram {
  readonly calls: FakeCall[] = [];
  /** token -> the bot getMe returns; other tokens get 401. */
  readonly bots = new Map<string, { id: number; username: string }>();
  private updates: any[] = [];
  private nextUpdateId = 1000;
  private waiters: (() => void)[] = [];
  private failures = new Map<string, FakeReply[]>();
  /** Replies used for every call of a method until cleared (after the queued failures). */
  readonly always = new Map<string, FakeReply>();
  private server: ReturnType<typeof Bun.serve>;

  constructor(private pollHoldMs = 300) {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => this.handle(request) });
  }

  get base() { return `http://127.0.0.1:${this.server.port}`; }

  stop() { for (const wake of this.waiters.splice(0)) wake(); this.server.stop(true); }

  addBot(token: string, id: number, username: string) { this.bots.set(token, { id, username }); }

  /** Queue replies for the next calls of `method` (then normal behaviour resumes). */
  fail(method: string, ...replies: FakeReply[]) {
    this.failures.set(method, [...(this.failures.get(method) ?? []), ...replies]);
  }

  /** Queue an update with a message; returns its update_id. */
  pushMessage(text: string, chat: Record<string, unknown>) {
    const update_id = this.nextUpdateId++;
    this.updates.push({ update_id, message: { message_id: update_id, date: Math.floor(Date.now() / 1000), chat, text,
      from: { id: Number(chat.id) > 0 ? chat.id : 42, is_bot: false, first_name: "Owner" } } });
    for (const wake of this.waiters.splice(0)) wake();
    return update_id;
  }

  sent(method = "sendMessage") { return this.calls.filter(c => c.method === method); }

  private async handle(request: Request): Promise<Response> {
    const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(new URL(request.url).pathname);
    if (!m) return Response.json({ ok: false, error_code: 404, description: "Not Found" }, { status: 404 });
    const [, token, method] = m;
    let params: any = {};
    try { params = await request.json(); } catch { /* no body */ }
    this.calls.push({ token, method, params });
    const queued = this.failures.get(method);
    const scripted = queued?.length ? queued.shift() : this.always.get(method);
    if (scripted) {
      if (scripted.delayMs) await Bun.sleep(scripted.delayMs);
      return Response.json(scripted.body, { status: scripted.status });
    }
    const bot = this.bots.get(token);
    if (!bot) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
    if (method === "getMe") return ok({ id: bot.id, is_bot: true, first_name: "Bot", username: bot.username });
    if (method === "sendMessage") {
      if (!params.chat_id || typeof params.text !== "string") return bad("Bad Request: message text is empty");
      return ok({ message_id: this.calls.length, chat: { id: params.chat_id }, text: params.text });
    }
    if (method === "getUpdates") {
      const offset = Number(params.offset ?? 0);
      this.updates = this.updates.filter(u => u.update_id >= offset);
      if (!this.updates.length && Number(params.timeout) > 0) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, this.pollHoldMs);
          this.waiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
      return ok(this.updates.filter(u => u.update_id >= offset));
    }
    return bad("Bad Request: method not found");
  }
}

const ok = (result: unknown) => Response.json({ ok: true, result });
const bad = (description: string) => Response.json({ ok: false, error_code: 400, description }, { status: 400 });
export const reply = (status: number, description = "error", extra: Record<string, unknown> = {}): FakeReply =>
  ({ status, body: { ok: false, error_code: status, description, ...extra } });
