// The web chat from end to end: a broker of its own on a throwaway database, two chat workers, and an
// admin's page. It starts a chat, reads it as it is written, stops an answer, continues, kills the worker
// in the middle of an answer and sees the other one go on.
//
//   TEST_DATABASE_URL=... bun scripts/chat-smoke.ts                     the fake workers
//   TEST_DATABASE_URL=... bun scripts/chat-smoke.ts -- COMMAND ARGS...  real ones
//
// COMMAND is started twice, for the workers B and C, with TICKET_BROKER, TICKET_ACTOR and
// TICKET_TOKEN_FILE set, in a process group of its own (the kill goes to the group). It must offer the
// web-chat capability. Two short answers, two long ones that are cut off and one more are written.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "../ts/auth";
import { createTestDatabase, dropTestDatabase, provisionAdmin, startBroker, TEST_ADMIN_SIGN_IN, waitFor } from "../ts/testing";

const split = Bun.argv.indexOf("--");
const command = split < 0 ? ["bun", "ts/testing/fake-chat-worker.ts"] : Bun.argv.slice(split + 1);
const LONG = "Count from 1 to 400, one number per line, digits only, without any tool.";
const began = Date.now();
const step = (text: string) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
function check(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(`Failed: ${what}`); step(`ok: ${what}`); }

const dir = mkdtempSync(join(tmpdir(), "chat-smoke-")), database = await createTestDatabase("chat_smoke");
const workers = new Map<string, Bun.Subprocess>();
const kill = (id: string) => { try { process.kill(-workers.get(id)!.pid, "SIGKILL"); } catch { /* gone */ } };
let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
let stream: AbortController | undefined;
let answered: unknown = null;
try {
  const keys = join(dir, "keys");
  provision(keys, ["B", "C"], false);
  await provisionAdmin(database);
  broker = await startBroker(keys, database, dir, [], { TICKET_CHAT_GRACE_MS: "2000" });
  const { base } = broker;
  let cookie = "";
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { cookie, "x-ticket-dashboard": "1", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const json: any = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
    answered = json;
    cookie ||= response.headers.get("set-cookie")?.split(";")[0] ?? "";
    return json;
  };
  await api("POST", "/session", TEST_ADMIN_SIGN_IN);
  check((await fetch(`${base}/api/chats`, { headers: { cookie } })).status === 404, "switched off, the chat does not exist");
  await api("PUT", "/chat-settings", { enabled: true });

  // The page: it follows the events as C2's page will, and fetches the chat when told to or at a gap.
  const page = { chat: "", texts: new Map<number, string>(), pieces: 0, gaps: 0 };
  stream = new AbortController();
  const events = await fetch(`${base}/api/stream`, { headers: { cookie }, signal: stream.signal });
  check(events.ok && events.body, "the page listens");
  void (async () => {
    let buffer = "";
    for await (const chunk of events.body!.pipeThrough(new TextDecoderStream() as any) as any) {
      buffer += chunk;
      for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (!/^event: chat$/m.test(block)) continue;
        const event = JSON.parse(block.match(/^data: (.*)$/m)![1]);
        if (event.type !== "delta" || event.chat !== page.chat) continue;
        page.pieces++;
        const text = event.reset ? "" : page.texts.get(event.message) ?? "";
        if (event.offset > text.length) { page.gaps++; continue; }
        page.texts.set(event.message, text.slice(0, event.offset) + event.text);
      }
    }
  })().catch(() => {});

  for (const id of ["B", "C"]) {
    workers.set(id, Bun.spawn(command, { detached: true, stdin: "ignore", stdout: "inherit", stderr: "inherit",
      env: { ...process.env, TICKET_BROKER: base, TICKET_ACTOR: id, TICKET_TOKEN_FILE: join(keys, `${id}.token`) } }));
  }
  await waitFor(async () => (await api("GET", "/chats/workers")).workers.filter((w: any) => w.lane.free && w.models.length).length === 2,
    "both workers offer the chat", { timeoutMs: 30_000, intervalMs: 200 });
  step("both workers offer the chat");

  const read = () => api("GET", `/chats/${page.chat}`);
  const last = (chat: any) => chat.messages.at(-1);
  const ended = async () => {
    await waitFor(async () => !["waiting", "writing"].includes(last(await read()).state), "the answer ends", { timeoutMs: 180_000, intervalMs: 100 });
    return read();
  };
  const writing = async (least: number) => {
    await waitFor(async () => { const m = last(await read()); return m.state === "writing" && m.text.length >= least; },
      "the answer is being written", { timeoutMs: 120_000, intervalMs: 50 });
    return read();
  };

  let chat = await api("POST", "/chats", { text: "The code word is PAPAYA. Confirm it in one short sentence.", who: { level: "auto" } });
  page.chat = chat.chat.id;
  chat = await ended();
  check(last(chat).state === "done" && last(chat).text, `${last(chat).worker} answered a new chat with ${last(chat).model} ${last(chat).effort}`);

  await api("POST", `/chats/${page.chat}/messages`, { text: LONG });
  chat = await writing(20);
  check(page.pieces > 0, "the page reads the answer while it is written");
  await api("POST", `/chats/${page.chat}/stop`, {});
  chat = await ended();
  check(last(chat).state === "stopped" && last(chat).text.length >= 20, "a stopped answer keeps its text");
  // The last pieces may come only with the "changed" event, for which a page fetches the chat.
  check(last(chat).text.startsWith(page.texts.get(last(chat).id) || "?"), "what the page heard is the stored text");

  await api("POST", `/chats/${page.chat}/messages`, { text: "What was the code word? Answer with the word." });
  chat = await ended();
  const first = last(chat).worker;
  check(last(chat).state === "done" && last(chat).text.includes("PAPAYA"), `${first} goes on in the same conversation`);

  await api("POST", `/chats/${page.chat}/messages`, { text: LONG });
  await writing(20);
  kill(first);
  step(`killed ${first}`);
  await waitFor(async () => last(await read()).worker === (first === "B" ? "C" : "B"), "the other worker takes over", { timeoutMs: 60_000, intervalMs: 100 });
  chat = await read();
  check(chat.messages.some((m: any) => m.state === "failed" && m.worker === first && m.text), "the cut-off text stays, marked as failed");
  check(chat.messages.some((m: any) => m.role === "notice"), `a notice: ${chat.messages.findLast((m: any) => m.role === "notice").text}`);
  await writing(20);
  await api("POST", `/chats/${page.chat}/stop`, {});
  await ended();
  await api("POST", `/chats/${page.chat}/messages`, { text: "What was the code word? Answer with the word." });
  chat = await ended();
  check(last(chat).text.includes("PAPAYA") && last(chat).worker !== first, `${last(chat).worker} knows the conversation`);

  await api("DELETE", `/chats/${page.chat}`);
  check((await api("GET", "/chats")).chats.length === 0, "the deleted chat is gone from the list");
  console.log(`\nAll good: ${page.pieces} pieces of text, ${page.gaps} gaps.`);
} catch (error) {
  console.error(`The last answer of the API: ${JSON.stringify(answered).slice(0, 4000)}`);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  stream?.abort();
  for (const id of workers.keys()) kill(id);
  await Promise.all([...workers.values()].map(worker => worker.exited));
  await broker?.stop();
  await dropTestDatabase(database).catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
process.exit();
