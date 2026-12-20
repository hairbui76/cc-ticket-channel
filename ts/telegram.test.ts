// Telegram transport, storage, pairing and the /api/notifications routes, against a fake Bot API.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, migrate, type Sql } from "./db";
import {
  BotApi, CONNECTED_TEXT, LOG_KEEP_ROWS, PAIRING_TTL_MS, TEST_TEXT, TelegramError, TelegramService,
  chatTitle, readTelegramConfig, redact, startCode, tokenHint,
} from "./telegram";
import { DEFAULT_NOTIFY_SETTINGS, EVENT_SEVERITIES, normalizeNotifySettings } from "./notify";
import { FakeTelegram, reply } from "./testing/fake-telegram";
import { brokerEnv, createTestDatabase, dropTestDatabase, freePort, provisionAdmin, root, spawnListening, TEST_ADMIN_TOKEN } from "./testing";

const token = () => `${100000 + Math.floor(Math.random() * 1e6)}:AA${randomBytes(24).toString("base64url")}`;
const TOKEN = token();
const OTHER = token();
const dir = mkdtempSync(join(tmpdir(), "ticket-telegram-"));
let dbUrl = "";
let sql: Sql;
let fake: FakeTelegram;
const sleeps: number[] = [];
const logs: string[] = [];
const services: TelegramService[] = [];

function service(options: ConstructorParameters<typeof TelegramService>[1] = {}) {
  const tg = new TelegramService(sql, { api: { base: fake.base, backoffMs: 1, sleep: async ms => { sleeps.push(ms); } },
    pollRetryMs: 20, normalizeSettings: normalizeNotifySettings, log: line => logs.push(line), ...options });
  services.push(tg);
  return tg;
}

async function waitFor<T>(check: () => T | Promise<T>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

type Row = { chat_id: number; title: string; chat_type: string; source: string };
const recipients = async (): Promise<Row[]> => (await sql`SELECT chat_id, title, chat_type, source FROM telegram_recipients ORDER BY id`)
  .map((r: any) => ({ chat_id: Number(r.chat_id), title: r.title, chat_type: r.chat_type, source: r.source }));
const codeOf = (url: string) => new URL(url).searchParams.get("start") ?? new URL(url).searchParams.get("startgroup")!;

beforeAll(async () => {
  dbUrl = await createTestDatabase("telegram");
  sql = connect(dbUrl, 4);
  await migrate(sql);
  fake = new FakeTelegram();
  fake.addBot(TOKEN, 777001, "TicketTestBot");
  fake.addBot(OTHER, 777002, "OtherTestBot");
});
afterAll(async () => {
  for (const tg of services) await tg.stop();
  fake?.stop();
  await sql?.close();
  await dropTestDatabase(dbUrl);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const tg of services.splice(0)) await tg.stop();
  await sql`DELETE FROM telegram_bot`;
  await sql`DELETE FROM telegram_recipients`;
  await sql`DELETE FROM telegram_pairing`;
  await sql`DELETE FROM notify_settings`;
  await sql`DELETE FROM notify_log`;
  fake.calls.length = 0;
  fake.always.clear();
  sleeps.length = 0;
  logs.length = 0;
});

describe("Bot API client", () => {
  const api = (t = TOKEN) => new BotApi(t, { base: fake.base, backoffMs: 100, sleep: async ms => { sleeps.push(ms); } });

  test("getMe with a valid and an invalid token", async () => {
    expect(await api().getMe()).toMatchObject({ id: 777001, username: "TicketTestBot" });
    const bad = token();
    const error = await api(bad).getMe().catch(e => e);
    expect(error).toBeInstanceOf(TelegramError);
    expect(error.status).toBe(401);
    expect(error.attempts).toBe(1);
    expect(error.message).not.toContain(bad);
  });

  test("retries 500 with backoff, 429 after retry_after (capped), and not 400", async () => {
    fake.fail("sendMessage", reply(500), reply(502));
    const a = api();
    expect(await a.sendMessage(5, "hi")).toMatchObject({ text: "hi" });
    expect(a.lastAttempts).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    sleeps.length = 0;
    fake.fail("sendMessage", reply(429, "Too Many Requests: retry after 3", { parameters: { retry_after: 3 } }),
      reply(429, "Too Many Requests", { parameters: { retry_after: 9999 } }));
    await a.sendMessage(5, "hi");
    expect(sleeps).toEqual([3000, 30_000]);
    sleeps.length = 0;
    fake.calls.length = 0;
    fake.fail("sendMessage", reply(400, "Bad Request: chat not found"));
    const error = await a.sendMessage(5, "hi").catch(e => e);
    expect(error.status).toBe(400);
    expect(error.message).toContain("chat not found");
    expect(fake.sent()).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("gives up after 4 attempts; a network error never shows the token", async () => {
    fake.fail("sendMessage", reply(500), reply(500), reply(500), reply(500));
    const error = await api().sendMessage(5, "x").catch(e => e);
    expect(error.status).toBe(500);
    expect(error.attempts).toBe(4);
    // A listener that drops each connection: a network error on a port no other process can take.
    const dropper = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: socket => { socket.end(); }, data() {} } });
    const closed = new BotApi(TOKEN, { base: `http://127.0.0.1:${dropper.port}`, backoffMs: 1 });
    const network = await closed.getMe().catch(e => e).finally(() => dropper.stop(true));
    expect(network).toBeInstanceOf(TelegramError);
    expect(network.status).toBe(0);
    expect(network.attempts).toBe(4);
    expect(network.message).not.toContain(TOKEN);
    expect(network.message).not.toContain(TOKEN.split(":")[1]);
  });

  test("a network error names its class and redacts a bot-token URL in its message", async () => {
    const leaky = (async () => { throw new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/getMe`); }) as unknown as typeof fetch;
    const error = await new BotApi(TOKEN, { base: fake.base, backoffMs: 1, sleep: async () => {}, fetch: leaky }).getMe().catch(e => e);
    expect(error).toBeInstanceOf(TelegramError);
    expect(error.message).toContain("network error (TypeError: fetch failed");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(TOKEN.split(":")[1]);
  });

  test("times out a hung attempt", async () => {
    fake.fail("getMe", { status: 200, body: { ok: true, result: { id: 1, username: "x" } }, delayMs: 1000 });
    const slow = new BotApi(TOKEN, { base: fake.base, timeoutMs: 100, backoffMs: 1 });
    expect(await slow.getMe()).toMatchObject({ id: 777001 });
    expect(slow.lastAttempts).toBe(2);
  });

  test("redact, tokenHint, startCode, chatTitle", () => {
    expect(redact(`fetch https://x/bot${TOKEN}/getMe failed`)).toBe("fetch https://x/bot<redacted>/getMe failed");
    expect(redact(`value ${TOKEN} here`, TOKEN)).toBe("value <redacted> here");
    expect(tokenHint(TOKEN)).toBe("••••" + TOKEN.slice(-4));
    expect(startCode("/start abc_DEF-1", "Bot")).toBe("abc_DEF-1");
    expect(startCode("/start@TicketBot abc", "ticketbot")).toBe("abc");
    expect(startCode("/start abc@TicketBot", "TicketBot")).toBe("abc");
    expect(startCode("/start@OtherBot abc", "TicketBot")).toBeNull();
    expect(startCode("/start", "TicketBot")).toBeNull();
    expect(startCode("/start a b", "TicketBot")).toBeNull();
    expect(startCode("/start " + "a".repeat(65), "TicketBot")).toBeNull();
    expect(startCode("hello /start abc", "TicketBot")).toBeNull();
    expect(chatTitle({ id: -5, title: "Ops‮ room" })).toBe("Ops  room");
    expect(chatTitle({ id: 5, username: "owner", first_name: "O" })).toBe("@owner");
    expect(chatTitle({ id: 5, first_name: "Olga" })).toBe("Olga");
    expect(chatTitle({ id: 5 })).toBe("chat 5");
  });
});

describe("token and settings", () => {
  test("PUT token: format, getMe, hint; the token never appears in the view", async () => {
    const tg = service();
    await expect(tg.setToken("nope")).rejects.toMatchObject({ status: 400 });
    await expect(tg.setToken(token())).rejects.toMatchObject({ status: 400, message: "Telegram rejected this token" });
    const view = await tg.setToken(` ${TOKEN} `);
    expect(view.telegram).toEqual({ configured: true, bot_username: "TicketTestBot", token_hint: tokenHint(TOKEN),
      source: "dashboard", polling: false, last_error: null });
    expect(JSON.stringify(view)).not.toContain(TOKEN.split(":")[1]);
    fake.fail("getMe", reply(500), reply(500), reply(500), reply(500));
    await expect(tg.setToken(OTHER)).rejects.toMatchObject({ status: 502 });
    expect((await tg.view()).telegram.bot_username).toBe("TicketTestBot");
  });

  test("a new bot drops the dashboard's recipients; DELETE token removes token, recipients and codes", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (11,'a','private','dashboard')`;
    await tg.setToken(TOKEN);
    expect(await recipients()).toHaveLength(1);
    await tg.setToken(OTHER);
    expect(await recipients()).toHaveLength(0);
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (12,'b','private','dashboard')`;
    await tg.createPairing();
    const view = await tg.deleteToken();
    expect(view.telegram).toMatchObject({ configured: false, token_hint: null, source: null, polling: false });
    expect(view.recipients).toEqual([]);
    expect(view.pairing).toBeNull();
    expect((await sql`SELECT count(*)::int AS n FROM telegram_pairing`)[0].n).toBe(0);
    expect((await sql`SELECT count(*)::int AS n FROM telegram_bot`)[0].n).toBe(0);
  });

  test("settings: defaults, normalized PUT, 400", async () => {
    const tg = service();
    expect(await tg.settings()).toEqual(DEFAULT_NOTIFY_SETTINGS);
    const five = { ...DEFAULT_NOTIFY_SETTINGS, cooldown_minutes: 5 };
    expect(await tg.putSettings({ cooldown_minutes: 5 })).toEqual(five);
    expect(await tg.settings()).toEqual(five);
    await expect(tg.putSettings({ max_per_minute: 61 })).rejects.toMatchObject({ status: 400 });
    await expect(tg.putSettings({ nope: 1 })).rejects.toMatchObject({ status: 400, message: "Unknown setting: nope" });
    await expect(tg.putSettings([])).rejects.toMatchObject({ status: 400 });
    expect((await tg.view()).settings_source).toBe("dashboard");
  });
});

/**
 * Goal 11's normalizeNotifySettings (ts/notify.ts at wip/g11-wire-1), copied: what a rollback reads
 * the stored settings JSON with. It throws on anything it does not know (the broker then falls back
 * to the defaults).
 */
const G11_EVENTS = ["ticket_failed", "operator_message", "worker_availability", "assign_forced", "long_running", "unacked_result", "worker_offline"];
const G11_TIMED = ["long_running", "unacked_result", "worker_offline"];
function goal11Normalize(input: unknown): any {
  const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const integer = (value: unknown, name: string, min: number, max: number) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer ${min}..${max}`);
    return value;
  };
  const result: any = {
    events: { ticket_failed: { enabled: true }, operator_message: { enabled: true }, worker_availability: { enabled: true },
      assign_forced: { enabled: true }, long_running: { enabled: true, minutes: 60 },
      unacked_result: { enabled: true, minutes: 30 }, worker_offline: { enabled: true, minutes: 5 } },
    severities: { error: true, warning: true, info: true }, cooldown_minutes: 30, max_per_minute: 20,
  };
  if (input === undefined || input === null) return result;
  if (!isPlain(input)) throw new Error("Notification settings must be a JSON object");
  for (const key of Object.keys(input)) {
    if (!["events", "severities", "cooldown_minutes", "max_per_minute"].includes(key)) throw new Error(`Unknown setting: ${key}`);
  }
  if (input.events !== undefined) {
    if (!isPlain(input.events)) throw new Error("events must be an object");
    for (const [name, value] of Object.entries(input.events)) {
      if (!G11_EVENTS.includes(name)) throw new Error(`Unknown event: ${name}`);
      if (!isPlain(value)) throw new Error(`events.${name} must be an object`);
      for (const [field, fieldValue] of Object.entries(value)) {
        if (field === "enabled") {
          if (typeof fieldValue !== "boolean") throw new Error(`events.${name}.enabled must be a boolean`);
          result.events[name].enabled = fieldValue;
        } else if (field === "minutes" && G11_TIMED.includes(name)) {
          result.events[name].minutes = integer(fieldValue, `events.${name}.minutes`, 1, 10080);
        } else throw new Error(`Unknown setting: events.${name}.${field}`);
      }
    }
  }
  if (input.severities !== undefined) {
    if (!isPlain(input.severities)) throw new Error("severities must be an object");
    for (const [name, value] of Object.entries(input.severities)) {
      if (!["info", "warning", "error"].includes(name)) throw new Error(`Unknown severity: ${name}`);
      if (typeof value !== "boolean") throw new Error(`severities.${name} must be a boolean`);
      result.severities[name] = value;
    }
  }
  if (input.cooldown_minutes !== undefined) result.cooldown_minutes = integer(input.cooldown_minutes, "cooldown_minutes", 1, 1440);
  if (input.max_per_minute !== undefined) result.max_per_minute = integer(input.max_per_minute, "max_per_minute", 1, 60);
  return result;
}

describe("settings across a rollback to Goal 11", () => {
  test("the stored settings JSON keeps Goal 11's shape: its parser reads it without falling back; Goal 12's events are kept apart", async () => {
    const tg = service();
    const custom = {
      events: { ticket_failed: { enabled: false }, long_running: { enabled: true, minutes: 90 }, worker_offline: { minutes: 12 },
        worker_model_set: { enabled: false }, sandbox_off: { enabled: false }, worker_question: { enabled: false } },
      severities: { info: false }, cooldown_minutes: 7, max_per_minute: 3,
    };
    const saved = await tg.putSettings(custom);
    expect(saved).toMatchObject({ cooldown_minutes: 7, events: { worker_model_set: { enabled: false }, sandbox_off: { enabled: false } } });
    expect(await tg.settings()).toEqual(saved);
    // Goal 11 reads the settings column: no error (no fallback to the defaults), and exactly the custom values.
    const [{ settings }] = await sql`SELECT settings FROM notify_settings`;
    const { worker_model_set: _m, sandbox_off: _s, worker_question: _q, ...goal11Events } = saved.events;
    expect((await sql`SELECT extra_events FROM notify_settings`)[0].extra_events)
      .toEqual({ worker_model_set: { enabled: false }, sandbox_off: { enabled: false }, worker_question: { enabled: false } });
    expect(goal11Normalize(settings)).toEqual({ ...saved, events: goal11Events });
    // A PUT still replaces every setting (here back to the defaults but one), and the JSON stays Goal 11's.
    expect(await tg.putSettings({ cooldown_minutes: 8 })).toMatchObject({ cooldown_minutes: 8, events: { sandbox_off: { enabled: true } } });
    const [again] = await sql`SELECT settings FROM notify_settings`;
    expect(goal11Normalize(again.settings)).toMatchObject({ cooldown_minutes: 8 });
    await tg.putSettings(custom);
    // Goal 11 writes its own JSON while rolled back (an upsert of the settings column): Goal 12 then
    // reads it with the new events as Goal 12 last stored them.
    await sql`INSERT INTO notify_settings(singleton,settings,updated_at) VALUES (true,${goal11Normalize({ cooldown_minutes: 9 })},now())
      ON CONFLICT (singleton) DO UPDATE SET settings=EXCLUDED.settings, updated_at=now()`;
    expect(await service().settings()).toMatchObject({ cooldown_minutes: 9,
      events: { ticket_failed: { enabled: true }, worker_model_set: { enabled: false }, sandbox_off: { enabled: false },
        worker_question: { enabled: false } } });
    // An event a later version keeps in extra_events (after a rollback to this one) is ignored, not a reason to fall back.
    await sql`UPDATE notify_settings SET extra_events = extra_events || '{"later_event": {"enabled": false, "x": 1}}'::jsonb`;
    expect(await service().settings()).toMatchObject({ cooldown_minutes: 9, events: { sandbox_off: { enabled: false } } });
    expect(logs.filter(line => line.includes("invalid"))).toEqual([]);
  });
});

describe("pairing", () => {
  test("a valid code in a private chat adds the recipient once and replies", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    const pairing = await tg.createPairing();
    expect(pairing.url).toMatch(/^https:\/\/t\.me\/TicketTestBot\?start=[A-Za-z0-9_-]{24}$/);
    expect(pairing.group_url).toBe(pairing.url.replace("?start=", "?startgroup="));
    expect(Date.parse(pairing.expires_at) - Date.now()).toBeGreaterThan(PAIRING_TTL_MS - 5000);
    const code = codeOf(pairing.url);
    // Only the digest is stored.
    expect((await sql`SELECT count(*)::int AS n FROM telegram_pairing WHERE code_digest=${code}`)[0].n).toBe(0);
    expect((await tg.view()).pairing).toEqual(pairing);
    expect((await tg.view()).telegram.polling).toBe(true);
    const polls = await waitFor(() => fake.sent("getUpdates").length ? fake.sent("getUpdates") : null);
    expect(polls![0].params).toEqual({ offset: 0, timeout: 25, allowed_updates: ["message"] });
    fake.pushMessage("/start nope-unknown", { id: 501, type: "private", first_name: "Eve" });
    const last = fake.pushMessage(`/start ${code}`, { id: 502, type: "private", username: "owner", first_name: "O" });
    await waitFor(async () => (await recipients()).length === 1);
    expect(await recipients()).toEqual([{ chat_id: 502, title: "@owner", chat_type: "private", source: "dashboard" }]);
    await waitFor(() => fake.sent().length === 1);
    expect(fake.sent()[0].params).toMatchObject({ chat_id: 502, text: CONNECTED_TEXT });
    // The used code ends polling; the offset is kept.
    await waitFor(async () => !(await tg.view()).telegram.polling);
    expect(Number((await sql`SELECT update_offset FROM telegram_bot`)[0].update_offset)).toBe(last + 1);
    expect((await tg.view()).pairing).toBeNull();
    // Reused: a fresh code starts polling again, but the old one adds nothing.
    const again = await tg.createPairing();
    fake.pushMessage(`/start ${code}`, { id: 503, type: "private", first_name: "Mallory" });
    fake.pushMessage(`/start ${codeOf(again.url)}`, { id: 504, type: "private", first_name: "Owner2" });
    await waitFor(async () => (await recipients()).length === 2);
    expect((await recipients()).map(r => r.chat_id)).toEqual([502, 504]);
    expect(fake.sent().map(c => c.params.chat_id)).toEqual([502, 504]);
    await waitFor(async () => Number((await sql`SELECT update_offset FROM telegram_bot`)[0].update_offset) === last + 3);
  });

  test("group syntax: /start@Bot CODE and /start CODE@Bot; another bot's mention is ignored", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    let code = codeOf((await tg.createPairing()).group_url);
    fake.pushMessage(`/start@OtherBot ${code}`, { id: -100200, type: "supergroup", title: "Wrong" });
    fake.pushMessage(`/start@TicketTestBot ${code}`, { id: -100300, type: "supergroup", title: "Ops room" });
    await waitFor(async () => (await recipients()).length === 1);
    expect(await recipients()).toEqual([{ chat_id: -100300, title: "Ops room", chat_type: "supergroup", source: "dashboard" }]);
    code = codeOf((await tg.createPairing()).url);
    fake.pushMessage(`/start ${code}@tickettestbot`, { id: -400, type: "group", title: "Small group" });
    await waitFor(async () => (await recipients()).length === 2);
    // Pairing the same chat again updates it.
    code = codeOf((await tg.createPairing()).url);
    fake.pushMessage(`/start ${code}`, { id: -400, type: "supergroup", title: "Small group, upgraded" });
    await waitFor(async () => (await recipients()).some(r => r.title === "Small group, upgraded"));
    expect((await recipients()).find(r => r.chat_id === -400)).toMatchObject({ chat_type: "supergroup" });
  });

  test("an expired code and a replaced code are ignored", async () => {
    let now = Date.now();
    const tg = service({ now: () => now });
    await tg.setToken(TOKEN);
    const first = codeOf((await tg.createPairing()).url);
    const second = codeOf((await tg.createPairing()).url);
    fake.pushMessage(`/start ${first}`, { id: 601, type: "private", first_name: "A" });
    await waitFor(() => fake.sent("getUpdates").length >= 2);
    now += PAIRING_TTL_MS + 1000;
    fake.pushMessage(`/start ${second}`, { id: 602, type: "private", first_name: "B" });
    await waitFor(async () => !(await tg.view()).telegram.polling);
    expect(await recipients()).toEqual([]);
    expect(fake.sent()).toEqual([]);
    expect((await tg.view()).pairing).toBeNull();
  });

  test("401 stops polling (token rejected); 409 backs off with a clear error", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    fake.always.set("getUpdates", reply(409, "Conflict: terminated by other getUpdates request"));
    await tg.createPairing();
    await waitFor(async () => /409 Conflict/.test((await tg.view()).telegram.last_error ?? ""));
    expect((await tg.view()).telegram.polling).toBe(true);
    fake.always.set("getUpdates", reply(401, "Unauthorized"));
    await waitFor(async () => (await tg.view()).telegram.last_error === "token rejected", 8000);
    await waitFor(async () => !(await tg.view()).telegram.polling);
    expect(logs.join("\n")).not.toContain(TOKEN.split(":")[1]);
  });

  test("POST pairing without a token is 409; a stopped service stops polling", async () => {
    const tg = service();
    await expect(tg.createPairing()).rejects.toMatchObject({ status: 409 });
    await tg.setToken(TOKEN);
    await tg.createPairing();
    expect((await tg.view()).telegram.polling).toBe(true);
    await tg.stop();
    expect((await tg.view()).telegram.polling).toBe(false);
    // A restarted broker resumes polling for a code still active.
    const next = service();
    await next.start();
    expect((await next.view()).telegram.polling).toBe(true);
  });
});

describe("delivery", () => {
  test("sendMessage to 2 recipients, logged per recipient; recentKeys", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (701,'one','private','dashboard'), (-702,'two','group','dashboard')`;
    const result = await tg.sendNotice({ key: "ticket_failed:t1", event: "ticket_failed", severity: "error", text: "❌ t1 failed\nhttps://x/dashboard/#tickets/t1" });
    expect(result).toEqual({ sent: 2, failed: 0 });
    expect(fake.sent().map(c => c.params)).toEqual([701, -702].map(chat_id => ({ chat_id,
      text: "❌ t1 failed\nhttps://x/dashboard/#tickets/t1", link_preview_options: { is_disabled: true }, disable_web_page_preview: true })));
    const log = await tg.deliveryLog(50);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ event: "ticket_failed", key: "ticket_failed:t1", ok: true, attempts: 1, error: null });
    const keys = await tg.recentKeys(Date.now() - 60_000);
    expect([...keys.keys()]).toEqual(["ticket_failed:t1"]);
    expect(keys.get("ticket_failed:t1")).toBeGreaterThan(Date.now() - 60_000);
    expect((await tg.recentKeys(Date.now() + 60_000)).size).toBe(0);
  });

  test("a blocked chat (403) fails alone and sets last_error; retries are logged", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (801,'Blocker','private','dashboard'), (802,'Fine','private','dashboard')`;
    fake.fail("sendMessage", reply(403, "Forbidden: bot was blocked by the user"), reply(500), reply(429, "slow", { parameters: { retry_after: 1 } }));
    expect(await tg.sendNotice({ key: "k", event: "operator_message", severity: "info", text: "hello" })).toEqual({ sent: 1, failed: 1 });
    const log = await tg.deliveryLog(10);
    expect(log.map(r => [r.ok, r.attempts])).toEqual([[true, 3], [false, 1]]);
    expect(log[1].error).toContain("403");
    expect((await tg.view()).telegram.last_error).toBe('Chat "Blocker" blocked the bot or removed it (403)');
    expect(sleeps).toEqual([1, 1000]);
    // The key counts as sent: one recipient got it.
    expect((await tg.recentKeys(0)).get("k")).toBeNumber();
  });

  test("never throws: no token, no recipients, Telegram down, database gone", async () => {
    const tg = service();
    expect(await tg.sendNotice({ key: "k", event: "test", severity: "info", text: "x" })).toEqual({ sent: 0, failed: 0 });
    await tg.setToken(TOKEN);
    expect(await tg.sendNotice({ key: "k", event: "test", severity: "info", text: "x" })).toEqual({ sent: 0, failed: 0 });
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (901,'x','private','dashboard')`;
    fake.always.set("sendMessage", reply(500));
    expect(await tg.sendNotice({ key: "k", event: "test", severity: "info", text: "x" })).toEqual({ sent: 0, failed: 1 });
    expect((await tg.deliveryLog(1))[0]).toMatchObject({ ok: false, attempts: 4 });
    const closedSql = connect(dbUrl, 1);
    await closedSql.close();
    const broken = new TelegramService(closedSql, { log: line => logs.push(line) });
    expect(await broken.sendNotice({ key: "k", event: "test", severity: "info", text: "x" })).toEqual({ sent: 0, failed: 0 });
    expect(logs.at(-1)).toContain("sending a notice failed");
  });

  test("the test notice carries the dashboard link", async () => {
    const tg = service({ publicUrl: "https://tickets.example.test" });
    await expect(tg.test()).rejects.toMatchObject({ status: 409 });
    await tg.setToken(TOKEN);
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (950,'x','private','dashboard')`;
    expect(await tg.test()).toEqual({ sent: 1, failed: 0 });
    expect(fake.sent()[0].params.text).toBe(`🔵 ${TEST_TEXT}\nhttps://tickets.example.test/dashboard/`);
    expect((await tg.deliveryLog(1))[0].event).toBe("test");
  });

  test("prune keeps 30 days and at most 10k rows", async () => {
    const tg = service();
    await sql`INSERT INTO notify_log(at,event,key,ok,attempts) VALUES (now() - interval '31 days','x','old',true,1)`;
    await sql`INSERT INTO notify_log(event,key,ok,attempts) SELECT 'x', 'k' || g, true, 1 FROM generate_series(1, ${LOG_KEEP_ROWS + 5}) g`;
    await tg.prune();
    const [{ n, old }] = await sql`SELECT count(*)::int AS n, count(*) FILTER (WHERE key='old')::int AS old FROM notify_log`;
    expect([n, old]).toEqual([LOG_KEEP_ROWS, 0]);
    expect((await sql`SELECT count(*)::int AS n FROM notify_log WHERE key IN ('k1','k5')`)[0].n).toBe(0);
  });
});

describe("severities", () => {
  test("a notice goes only to recipients whose minimum it meets; the count reflects that", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source,min_severity) VALUES
      (6001,'all','private','dashboard','info'), (-6002,'ops group','group','dashboard','error'), (6003,'mid','private','dashboard','warning')`;
    const send = (severity: any) => tg.sendNotice({ key: `k-${severity}`, event: "ticket_failed", severity, text: "x" });
    expect(await send("error")).toEqual({ sent: 3, failed: 0 });
    expect(await send("warning")).toEqual({ sent: 2, failed: 0 });
    expect(await send("info")).toEqual({ sent: 1, failed: 0 });
    expect(fake.sent().map(c => c.params.chat_id)).toEqual([6001, -6002, 6003, 6001, 6003, 6001]);
    // The group on error only got the error alone.
    expect(fake.sent().filter(c => c.params.chat_id === -6002)).toHaveLength(1);
    // Nobody at all (everyone above the notice): 0/0, which the notifier does not record.
    await sql`UPDATE telegram_recipients SET min_severity='error'`;
    expect(await send("info")).toEqual({ sent: 0, failed: 0 });
  });

  test("the test notice: each severity's prefix, the recipients' minimum, never the master switches", async () => {
    const tg = service();
    await tg.setToken(TOKEN);
    await tg.putSettings({ severities: { error: false, warning: false, info: false } });
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source,min_severity) VALUES (7001,'a','private','dashboard','info'), (7002,'b','private','dashboard','warning')`;
    expect(await tg.test()).toEqual({ sent: 1, failed: 0 });
    expect(fake.sent().at(-1)!.params.text).toBe(`🔵 ${TEST_TEXT}`);
    expect(await tg.test("warning")).toEqual({ sent: 2, failed: 0 });
    expect(fake.sent().at(-1)!.params.text).toBe(`🟠 ${TEST_TEXT}`);
    expect(await tg.test("error")).toEqual({ sent: 2, failed: 0 });
    expect(fake.sent().at(-1)!.params.text).toBe(`🔴 ${TEST_TEXT}`);
    await expect(tg.test("fatal")).rejects.toMatchObject({ status: 400, message: "severity must be one of info, warning, error" });
  });

  test("setRecipient: min_severity validated, file recipients too, unknown 404", async () => {
    const tg = service();
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (8001,'d','private','dashboard'), (8002,'f','group','file')`;
    const [d, f] = (await tg.view()).recipients;
    expect([d.min_severity, f.min_severity]).toEqual(["info", "info"]);
    expect(await tg.setRecipient(d.id, { min_severity: "error" })).toMatchObject({ id: d.id, min_severity: "error" });
    expect((await tg.setRecipient(f.id, { min_severity: "warning" })).min_severity).toBe("warning");
    await expect(tg.setRecipient(d.id, { min_severity: "loud" })).rejects.toMatchObject({ status: 400 });
    await expect(tg.setRecipient(d.id, { min_severity: "info", title: "x" })).rejects.toMatchObject({ status: 400, message: "Unknown field: title" });
    await expect(tg.setRecipient(999999, { min_severity: "info" })).rejects.toMatchObject({ status: 404 });
  });

  test("migration 7 keeps existing settings and recipients; old settings read with the default switches", async () => {
    const { migrations } = await import("./db");
    const url = await createTestDatabase("sev_migrate");
    const db = connect(url, 2);
    try {
      // A database at schema 5 (before severities), with settings and a recipient.
      await db.begin(async tx => {
        await tx`CREATE TABLE schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
        for (const m of migrations.filter(m => m.version <= 5)) {
          await tx.unsafe(m.sql);
          await tx`INSERT INTO schema_migrations(version) VALUES (${m.version})`;
        }
      });
      const oldSettings: Record<string, unknown> = { cooldown_minutes: 12, events: { long_running: { enabled: false } } };
      await db`INSERT INTO notify_settings(singleton,settings) VALUES (true, ${oldSettings})`;
      await db`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (9001,'old','private','dashboard')`;
      await migrate(db);
      const [{ settings }] = await db`SELECT settings FROM notify_settings`;
      expect(settings).toEqual({ cooldown_minutes: 12, events: { long_running: { enabled: false } }, severities: { error: true, warning: true, info: true } });
      expect(normalizeNotifySettings(settings)).toMatchObject({ cooldown_minutes: 12, severities: { error: true, warning: true, info: true } });
      expect([...await db`SELECT chat_id::int AS chat_id, title, min_severity FROM telegram_recipients`] as unknown[]).toEqual([{ chat_id: 9001, title: "old", min_severity: "info" }]);
      await expect(db`UPDATE telegram_recipients SET min_severity='loud'`).rejects.toThrow();
      // Old settings without severities (a file, or JSON stored before) read as all on.
      expect(normalizeNotifySettings({ cooldown_minutes: 5 }).severities).toEqual({ error: true, warning: true, info: true });
    } finally {
      await db.close();
      await dropTestDatabase(url);
    }
  }, 30000);
});

describe("--telegram-config", () => {
  const write = (name: string, body: unknown, mode = 0o600) => {
    const path = join(dir, name);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    chmodSync(path, mode);
    return path;
  };

  test("refuses a group- or world-readable file and invalid contents, without echoing the token", () => {
    for (const mode of [0o640, 0o604, 0o620]) {
      expect(() => readTelegramConfig(write("open.json", { bot_token: TOKEN }, mode))).toThrow("chmod 600");
    }
    expect(() => readTelegramConfig(write("bad.json", "{"))).toThrow("not valid JSON");
    expect(() => readTelegramConfig(write("extra.json", { bot_token: TOKEN, chat: 1 }))).toThrow("unknown keys: chat");
    expect(() => readTelegramConfig(write("tok.json", { bot_token: "x" + TOKEN }))).toThrow("bot_token");
    expect(() => readTelegramConfig(write("ids.json", { bot_token: TOKEN, chat_ids: [1.5] }))).toThrow("chat_ids");
    try { readTelegramConfig(write("tok2.json", { bot_token: TOKEN + "!" })); } catch (e) { expect(String(e)).not.toContain(TOKEN); }
    expect(readTelegramConfig(write("ok.json", { bot_token: TOKEN, chat_ids: [5, "-100", 5] })))
      .toEqual({ token: TOKEN, chatIds: [5, -100], settings: undefined });
  });

  test("the file's token, recipients and settings are read-only", async () => {
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (99,'stale','private','file'), (98,'paired','private','dashboard')`;
    const file = readTelegramConfig(write("cfg.json", { bot_token: TOKEN, chat_ids: [1001, -1002], settings: { cooldown_minutes: 3 } }));
    const tg = service({ file });
    await tg.start();
    await waitFor(async () => (await tg.view()).telegram.bot_username === "TicketTestBot");
    const view = await tg.view();
    expect(view.telegram).toMatchObject({ configured: true, source: "file", token_hint: tokenHint(TOKEN), last_error: null });
    expect(view.settings).toEqual({ ...DEFAULT_NOTIFY_SETTINGS, cooldown_minutes: 3 });
    expect(view.settings_source).toBe("file");
    expect(view.recipients.map(r => [r.title, r.source])).toEqual([["paired", "dashboard"], ["chat 1001", "file"], ["chat -1002", "file"]]);
    await expect(tg.setToken(OTHER)).rejects.toMatchObject({ status: 409 });
    await expect(tg.deleteToken()).rejects.toMatchObject({ status: 409 });
    await expect(tg.putSettings({})).rejects.toMatchObject({ status: 409 });
    await expect(tg.removeRecipient(view.recipients[1].id)).rejects.toMatchObject({ status: 409 });
    expect(await tg.removeRecipient(view.recipients[0].id)).toEqual({ ok: true });
    await expect(tg.removeRecipient(view.recipients[0].id)).rejects.toMatchObject({ status: 404 });
    expect(await tg.sendNotice({ key: "f", event: "test", severity: "info", text: "x" })).toEqual({ sent: 2, failed: 0 });
    // Pairing works with the file's bot too (its offset lives in memory).
    const code = codeOf((await tg.createPairing()).url);
    fake.pushMessage(`/start ${code}`, { id: 1003, type: "private", first_name: "Extra" });
    await waitFor(async () => (await recipients()).some(r => r.chat_id === 1003));
  });

  test("Goal 12 events in the file are accepted, with one rollback warning at start", async () => {
    const warning = (line: string) => line.includes("telegram-config contains Goal 12 events");
    // Without them: no warning.
    logs.length = 0;
    await service({ file: readTelegramConfig(write("g11.json", { bot_token: TOKEN, settings: { events: { long_running: { minutes: 9 } } } })) }).start();
    expect(logs.filter(warning)).toEqual([]);
    const file = readTelegramConfig(write("g12.json", { bot_token: TOKEN, chat_ids: [1001],
      settings: { events: { sandbox_off: { enabled: false }, long_running: { minutes: 9 }, worker_model_set: { enabled: true } } } }));
    const tg = service({ file });
    await tg.start();
    expect(logs.filter(warning)).toEqual(["Telegram: WARNING: --telegram-config contains Goal 12 events "
      + "worker_model_set, sandbox_off; remove them before rolling back to Goal 11"]);
    expect(logs.join("\n")).not.toContain(TOKEN.split(":")[1]);
    const view = await tg.view();
    expect(view.settings.events).toMatchObject({ sandbox_off: { enabled: false }, worker_model_set: { enabled: true }, long_running: { minutes: 9 } });
    // Once: only at start, not on later reads.
    await tg.view();
    expect(logs.filter(warning)).toHaveLength(1);
  });

  test("a rejected file token is logged and the service keeps going", async () => {
    const bad = token();
    const tg = service({ file: readTelegramConfig(write("bad-token.json", { bot_token: bad, chat_ids: [5] })) });
    await tg.start();
    await waitFor(async () => (await tg.view()).telegram.last_error === "token rejected");
    expect(logs.join("\n")).toContain("token rejected");
    expect(logs.join("\n")).not.toContain(bad.split(":")[1]);
    expect(await tg.sendNotice({ key: "x", event: "test", severity: "info", text: "x" })).toEqual({ sent: 0, failed: 1 });
    expect(JSON.stringify(await tg.deliveryLog(5))).not.toContain(bad.split(":")[1]);
  });
});

// ---------- the HTTP routes, through a broker process ----------

describe("/api/notifications routes", () => {
  const keys = join(dir, "keys");
  let base = "";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let output = () => "";
  let cookie = "";
  const bodies: string[] = [];

  beforeAll(async () => {
    expect(Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", keys, "--worker", "B"], { cwd: root }).exitCode).toBe(0);
    const urlFile = join(dir, "database-url");
    writeFileSync(urlFile, dbUrl + "\n", { mode: 0o600 });
    // The dashboard signs in with an admin token: serve loads the admin identity at start.
    await provisionAdmin(dbUrl);
    // --public-url needs the port before the spawn: freePort(), retried when taken in the gap.
    const server = await spawnListening(port => Bun.spawn(["bun", "ts/broker.ts", "serve", "--keys", keys,
      "--database-url-file", urlFile, "--port", String(port), "--public-url", `http://127.0.0.1:${port}`],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: brokerEnv({ TICKET_TELEGRAM_API: fake.base }) }), freePort, { timeoutMs: 10_000 });
    ({ base, child } = server);
    output = server.output;
    const r = await fetch(base + "/api/session", { method: "POST", headers: { "content-type": "application/json", "x-ticket-dashboard": "1" },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN }) });
    cookie = r.headers.get("set-cookie")!.split(";")[0];
  });
  afterAll(async () => { child?.kill(); await child?.exited; });

  async function call(method: string, path: string, body?: unknown, expected = 200, headers: Record<string, string> = {}) {
    const r = await fetch(base + path, { method, headers: { cookie, ...(method === "GET" ? {} : { "x-ticket-dashboard": "1" }),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    bodies.push(text);
    expect({ path, status: r.status, text }).toMatchObject({ status: expected });
    return JSON.parse(text);
  }

  test("auth and CSRF", async () => {
    for (const [method, path] of [["GET", "/api/notifications"], ["GET", "/api/notifications/log"], ["PUT", "/api/notifications/token"],
      ["DELETE", "/api/notifications/token"], ["POST", "/api/notifications/pairing"], ["PUT", "/api/notifications/settings"],
      ["POST", "/api/notifications/test"], ["DELETE", "/api/notifications/recipients/1"]]) {
      expect((await fetch(base + path, { method, headers: { "x-ticket-dashboard": "1" } })).status).toBe(401);
      if (method !== "GET") {
        const r = await fetch(base + path, { method, headers: { cookie, "content-type": "application/json" }, body: "{}" });
        expect(r.status).toBe(403);
      }
    }
    await call("GET", "/api/notifications/nope", undefined, 404);
    await call("POST", "/api/notifications", {}, 404);
  });

  test("every route end to end; Telegram failures never break the API", async () => {
    let view = await call("GET", "/api/notifications");
    expect(view).toEqual({ telegram: { configured: false, bot_username: null, token_hint: null, source: null, polling: false, last_error: null },
      recipients: [], event_severities: EVENT_SEVERITIES, settings: DEFAULT_NOTIFY_SETTINGS, settings_source: "dashboard", pairing: null });
    await call("POST", "/api/notifications/pairing", undefined, 409);
    await call("POST", "/api/notifications/test", undefined, 409);
    expect((await call("PUT", "/api/notifications/token", { token: "garbage" }, 400)).error).toBeString();
    await call("PUT", "/api/notifications/token", { token: token() }, 400);
    await call("PUT", "/api/notifications/token", "x", 400);
    view = await call("PUT", "/api/notifications/token", { token: TOKEN });
    expect(view.telegram).toMatchObject({ configured: true, bot_username: "TicketTestBot", token_hint: tokenHint(TOKEN), source: "dashboard" });
    const pairing = await call("POST", "/api/notifications/pairing");
    expect(pairing.url).toStartWith("https://t.me/TicketTestBot?start=");
    expect((await call("GET", "/api/notifications")).pairing).toEqual(pairing);
    fake.pushMessage(`/start ${codeOf(pairing.url)}`, { id: 4242, type: "private", first_name: "Owner" });
    await waitFor(async () => (await call("GET", "/api/notifications")).recipients.length === 1);
    const [recipient] = (await call("GET", "/api/notifications")).recipients;
    expect(recipient).toMatchObject({ title: "Owner", chat_type: "private", source: "dashboard" });
    const quiet = { ...DEFAULT_NOTIFY_SETTINGS, cooldown_minutes: 7 };
    expect(await call("PUT", "/api/notifications/settings", { settings: { cooldown_minutes: 7 } })).toEqual(quiet);
    expect((await call("PUT", "/api/notifications/settings", { settings: { a: 1 } }, 400)).error).toBe("Unknown setting: a");
    await call("PUT", "/api/notifications/settings", { settings: 5 }, 400);
    expect((await call("GET", "/api/notifications")).settings).toEqual(quiet);
    expect(await call("POST", "/api/notifications/test")).toEqual({ sent: 1, failed: 0 });
    expect(fake.sent().at(-1)!.params.text).toBe(`🔵 ${TEST_TEXT}\n${base}/dashboard/`);
    // Telegram refusing every send: the test reports it, the rest of the API is untouched.
    fake.always.set("sendMessage", reply(400, "Bad Request: chat not found"));
    expect(await call("POST", "/api/notifications/test")).toEqual({ sent: 0, failed: 1 });
    fake.always.clear();
    expect((await call("POST", "/api/tickets", { id: "tg-route-1", worker: "B", body: "x", force: true })).status).toBe("queued");
    const log = await call("GET", "/api/notifications/log?limit=2");
    expect(log.map((r: any) => [r.event, r.ok, r.recipient_id])).toEqual([["test", false, recipient.id], ["test", true, recipient.id]]);
    await call("GET", "/api/notifications/log?limit=0", undefined, 400);
    await call("DELETE", "/api/notifications/recipients/abc", undefined, 400);
    await call("DELETE", "/api/notifications/recipients/999999", undefined, 404);
    // min_severity through the API; the test notice takes {severity}.
    expect(recipient.min_severity).toBe("info");
    expect((await call("PUT", `/api/notifications/recipients/${recipient.id}`, { min_severity: "warning" })).min_severity).toBe("warning");
    await call("PUT", `/api/notifications/recipients/${recipient.id}`, { min_severity: "nope" }, 400);
    await call("PUT", "/api/notifications/recipients/999999", { min_severity: "info" }, 404);
    expect(await call("POST", "/api/notifications/test", { severity: "info" })).toEqual({ sent: 0, failed: 0 });
    expect(await call("POST", "/api/notifications/test", { severity: "error" })).toEqual({ sent: 1, failed: 0 });
    expect(fake.sent().at(-1)!.params.text).toStartWith("🔴 🔔 Test notification");
    await call("POST", "/api/notifications/test", { severity: "loud" }, 400);
    expect(await call("DELETE", `/api/notifications/recipients/${recipient.id}`)).toEqual({ ok: true });
    view = await call("DELETE", "/api/notifications/token");
    expect(view.telegram.configured).toBe(false);
  });

  test("the token is absent from API bodies, SSE, broker output, the log, events and messages", async () => {
    await call("PUT", "/api/notifications/token", { token: TOKEN });
    await call("POST", "/api/notifications/pairing");
    fake.fail("sendMessage", reply(400, `boom bot${TOKEN} and ${TOKEN}`));
    await sql`INSERT INTO telegram_recipients(chat_id,title,chat_type,source) VALUES (31337,'x','private','dashboard') ON CONFLICT DO NOTHING`;
    await call("POST", "/api/notifications/test");
    const sse = await fetch(base + "/api/stream", { headers: { cookie } });
    const reader = sse.body!.getReader();
    await call("PUT", "/api/notifications/settings", { settings: { max_per_minute: 2 } });
    const first = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const secret = TOKEN.split(":")[1];
    const tables = await sql`SELECT (SELECT coalesce(json_agg(l), '[]')::text FROM notify_log l) AS log,
      (SELECT coalesce(json_agg(e), '[]')::text FROM events e) AS events,
      (SELECT coalesce(json_agg(m), '[]')::text FROM messages m) AS messages,
      (SELECT coalesce(json_agg(s), '[]')::text FROM notify_settings s) AS settings`;
    const haystack = [bodies.join("\n"), first, output(), ...Object.values(tables[0])].join("\n");
    expect(haystack.length).toBeGreaterThan(1000);
    expect(haystack).toContain("<redacted>");
    expect(haystack).not.toContain(secret);
    expect(haystack).not.toContain(TOKEN);
    // The database keeps it only in telegram_bot.
    expect((await sql`SELECT token FROM telegram_bot`)[0].token).toBe(TOKEN);
  });
});

// ---------- notifications end to end: a real broker, the notifier and the fake Telegram ----------

describe("notifications end to end", () => {
  const e2eDir = mkdtempSync(join(tmpdir(), "ticket-notify-e2e-"));
  const e2eKeys = join(e2eDir, "keys");
  const CHAT = 777_555;
  let e2eDb = "";
  let base = "";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let output = () => "";
  let cookie = "";
  const tokens: Record<string, string> = {};
  const sessions: Record<string, string> = { A: crypto.randomUUID(), B: crypto.randomUUID(), C: crypto.randomUUID() };
  const bodies: string[] = [];

  beforeAll(async () => {
    expect(Bun.spawnSync(["bun", "ts/broker.ts", "init", "--keys", e2eKeys, "--worker", "B", "--worker", "C"], { cwd: root }).exitCode).toBe(0);
    for (const actor of ["A", "B", "C"]) tokens[actor] = readFileSync(join(e2eKeys, `${actor}.token`), "utf-8").trim();
    e2eDb = await createTestDatabase("notify_e2e");
    const urlFile = join(e2eDir, "database-url");
    writeFileSync(urlFile, e2eDb + "\n", { mode: 0o600 });
    await provisionAdmin(e2eDb);
    // --public-url needs the port before the spawn: freePort(), retried when taken in the gap.
    const server = await spawnListening(port => Bun.spawn(["bun", "ts/broker.ts", "serve", "--keys", e2eKeys,
      "--database-url-file", urlFile, "--port", String(port), "--public-url", `http://127.0.0.1:${port}`],
      { cwd: root, stdout: "pipe", stderr: "pipe",
        env: brokerEnv({ TICKET_TELEGRAM_API: fake.base, TICKET_NOTIFY_MINUTE_MS: "1000" }) }), freePort, { timeoutMs: 10_000 });
    ({ base, child } = server);
    output = server.output;
    const r = await fetch(base + "/api/session", { method: "POST", headers: { "content-type": "application/json", "x-ticket-dashboard": "1" },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN }) });
    cookie = r.headers.get("set-cookie")!.split(";")[0];
  });
  afterAll(async () => {
    child?.kill();
    await child?.exited;
    if (e2eDb) await dropTestDatabase(e2eDb);
    rmSync(e2eDir, { recursive: true, force: true });
  });

  async function call(method: string, path: string, body?: unknown, expected = 200) {
    const r = await fetch(base + path, { method, headers: { cookie, ...(method === "GET" ? {} : { "x-ticket-dashboard": "1" }),
      ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    bodies.push(text);
    expect({ path, status: r.status, text }).toMatchObject({ status: expected });
    return JSON.parse(text);
  }
  async function tool(actor: string, op: string, args: unknown, expected = 200) {
    const r = await fetch(`${base}/v1/tools/${op}`, { method: "POST", body: JSON.stringify(args), headers: {
      authorization: "Bearer " + tokens[actor], "x-ticket-session": sessions[actor], "content-type": "application/json" } });
    const text = await r.text();
    bodies.push(text);
    expect({ op, status: r.status, text }).toMatchObject({ status: expected });
    return JSON.parse(text);
  }
  let observed = Date.now() - 60 * 60_000;
  async function usage(actor: string, blocked: unknown) {
    observed += 1000;
    const r = await fetch(`${base}/v1/usage`, { method: "POST", headers: { authorization: "Bearer " + tokens[actor],
      "x-ticket-session": sessions[actor], "content-type": "application/json" },
      body: JSON.stringify({ source: "codex-app-server", observed_at: new Date(observed).toISOString(), windows: [], blocked }) });
    expect(r.status).toBe(200);
  }
  /** A watcher for the actor's session (a pinned worker that is connected while it is open). */
  async function watcher(actor: string) {
    const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: { authorization: "Bearer " + tokens[actor],
      "x-ticket-session": sessions[actor], "x-ticket-client": "claude-channel" } } as any);
    const closed = new Promise(resolve => { ws.onclose = resolve; });
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    return { close: async () => { ws.close(); await closed; } };
  }
  const texts = () => fake.sent().filter(c => c.params.chat_id === CHAT).map(c => String(c.params.text));
  const withPrefix = (prefix: string) => texts().filter(t => t.startsWith(prefix));
  const arrives = (match: (text: string) => boolean, what: string) =>
    waitFor(() => texts().find(match), 10000).catch(() => { throw new Error(`no Telegram message: ${what}\n${texts().join("\n")}`); });

  test("pairing, then ❌ ⚠️ 💬 📴 🔌, the cap summary and the cooldown; the token never leaks", async () => {
    // Pair a chat by its /start code.
    await call("PUT", "/api/notifications/token", { token: TOKEN });
    const pairing = await call("POST", "/api/notifications/pairing");
    fake.pushMessage(`/start ${codeOf(pairing.url)}`, { id: CHAT, type: "private", first_name: "Owner" });
    await waitFor(async () => (await call("GET", "/api/notifications")).recipients.length === 1);
    await call("PUT", "/api/notifications/settings", { settings: { cooldown_minutes: 3, max_per_minute: 20,
      events: { worker_offline: { minutes: 1 }, long_running: { enabled: false }, unacked_result: { enabled: false } } } });
    let b = await watcher("B");

    // ❌ a failed ticket, with its dashboard link.
    await tool("A", "assign_task", { id: "e2e-fail", worker: "B", body: "x" });
    await tool("B", "claim_task", { id: "e2e-fail" });
    await tool("B", "finish_task", { id: "e2e-fail", status: "failed", result: "compile error\nsecond line" });
    const failed = await arrives(t => t.startsWith("🔴 ❌"), "ticket failed");
    expect(failed).toBe(`🔴 ❌ Ticket e2e-fail failed on B: compile error\n${base}/dashboard/#tickets/e2e-fail`);

    // ⚠️ a forced assignment (C never connected).
    await tool("A", "assign_task", { id: "e2e-forced", worker: "C", body: "x" }, 409);
    await tool("A", "assign_task", { id: "e2e-forced", worker: "C", body: "x", force: true });
    expect(await arrives(t => t.startsWith("🟠 ⚠️"), "forced")).toBe(
      `🟠 ⚠️ Forced assignment: e2e-forced to C by A (offline)\n${base}/dashboard/#tickets/e2e-forced`);

    // 💬 the coordinator's reply to the operator.
    await tool("A", "reply", { body: "Need a decision on e2e-forced" });
    expect(await arrives(t => t.startsWith("🔵 💬"), "reply")).toBe(`🔵 💬 A: Need a decision on e2e-forced\n${base}/dashboard/#chat/A`);

    // 📴 a pinned worker that disconnects with queued work, after the threshold; 🔌 when it is back.
    await tool("A", "assign_task", { id: "e2e-queued", worker: "B", body: "x" });
    await b.close();
    expect(await arrives(t => t.startsWith("🔴 📴 B"), "B offline")).toMatch(/^🔴 📴 B offline for \d+ min with 1 queued, 0 running\n.*#workers$/);
    b = await watcher("B");
    expect(await arrives(t => t.startsWith("🔵 🔌 B"), "B back")).toBe(`🔵 🔌 B back online\n${base}/dashboard/#workers`);

    // The cap: at most 1 per minute, then one summary of what it held back.
    await call("PUT", "/api/notifications/settings", { settings: { cooldown_minutes: 3, max_per_minute: 1,
      events: { worker_offline: { minutes: 1 }, long_running: { enabled: false }, unacked_result: { enabled: false } } } });
    await Bun.sleep(1200);
    const before = withPrefix("🔴 ❌").length;
    for (const id of ["e2e-cap-1", "e2e-cap-2", "e2e-cap-3"]) {
      await tool("A", "assign_task", { id, worker: "B", body: "x" });
      await tool("B", "claim_task", { id });
      await tool("B", "finish_task", { id, status: "failed", result: "x" });
    }
    const summary = await arrives(t => t.startsWith("🔴 📦"), "summary");
    const shown = withPrefix("🔴 ❌").length - before;
    expect(summary).toBe(`🔴 📦 ${3 - shown} more notification${3 - shown === 1 ? "" : "s"} suppressed (limit 1/min)\n${base}/dashboard/`);
    expect(shown).toBeLessThan(3);
    await call("PUT", "/api/notifications/settings", { settings: { cooldown_minutes: 3, max_per_minute: 20,
      events: { worker_offline: { minutes: 1 }, long_running: { enabled: false }, unacked_result: { enabled: false } } } });

    // The cooldown: the same condition again within 3 minutes is not sent again; after it, it is.
    const since = new Date(Date.now() - 60_000).toISOString();
    const blocked = { reason: "credits", message: "out of credits", since };
    await usage("B", blocked);
    await arrives(t => t.startsWith("🔴 ⛔ B"), "B blocked");
    await usage("B", null);
    await arrives(t => t.startsWith("🔵 ✅ B"), "B available");
    await usage("B", blocked);
    await Bun.sleep(800);
    expect(withPrefix("🔴 ⛔ B")).toHaveLength(1);
    await Bun.sleep(2600);
    await usage("B", null);
    await waitFor(() => withPrefix("🔵 ✅ B").length === 2, 5000);
    await usage("B", blocked);
    await waitFor(() => withPrefix("🔴 ⛔ B").length === 2, 5000);
    expect(withPrefix("🔴 ⛔ B")[0]).toBe(`🔴 ⛔ B unavailable: out of credits\n${base}/dashboard/#workers`);
    await b.close();

    // Every delivery is in the log; the token is in none of the API bodies, the broker's output or notify_log.
    const log = await call("GET", "/api/notifications/log?limit=200");
    expect(log.filter((r: any) => r.ok).map((r: any) => r.event)).toEqual(expect.arrayContaining(
      ["ticket_failed", "assign_forced", "operator_message", "worker_offline", "summary", "worker_availability"]));
    const db = connect(e2eDb, 1);
    const rows = await db`SELECT coalesce(json_agg(l), '[]')::text AS log FROM notify_log l`;
    await db.close();
    const haystack = [bodies.join("\n"), output(), rows[0].log].join("\n");
    expect(haystack).not.toContain(TOKEN.split(":")[1]);
  }, 60_000);
});
