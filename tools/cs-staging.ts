#!/usr/bin/env bun
/**
 * M0 staging check for ticket files against a THROWAWAY broker (never the production one).
 *
 * A scripted fake worker runs one app ticket: it reads the staged input, uploads two images while the
 * ticket is running (the second is JPEG bytes named .png), then finishes. The script checks that the
 * app's /api/stream delivers a ticket_file event for each image before the ticket finishes, that the
 * downloads carry the sniffed mime, that another app and the app itself (for a coordinator ticket)
 * get 404s, that the app ticket is acknowledged on finish and that the coordinator's watcher gets
 * nothing about it.
 *
 *   bun tools/cs-staging.ts --broker http://127.0.0.1:PORT --keys DIR --app NAME --other-app NAME2 \
 *     --worker ID [--coordinator A] [--database-url-file PATH]
 *
 * DIR holds NAME.token, NAME2.token (add-app), ID.token and the coordinator's token. With
 * --database-url-file it also reads acknowledged/acked_at of the app ticket. Exit 0 when all pass.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import WebSocket from "ws";

const { values: opt } = parseArgs({ options: {
  broker: { type: "string" }, keys: { type: "string" }, app: { type: "string" }, "other-app": { type: "string" },
  worker: { type: "string" }, coordinator: { type: "string", default: "A" }, "database-url-file": { type: "string" },
  timeout: { type: "string", default: "20000" },
} });
for (const key of ["broker", "keys", "app", "other-app", "worker"] as const) {
  if (!opt[key]) { console.error(`Missing --${key}`); process.exit(2); }
}
const base = opt.broker!.replace(/\/$/, "");
if (/:8765$/.test(base)) { console.error("Refusing port 8765: run this against a throwaway broker"); process.exit(2); }
const token = (actor: string) => readFileSync(join(opt.keys!, `${actor}.token`), "utf8").trim();
const app = opt.app!, other = opt["other-app"]!, worker = opt.worker!, coordinator = opt.coordinator!;
const limitMs = Number(opt.timeout);
const run = Date.now().toString(36);
const ticket = `${app}-stage-${run}`;
const goal = `${app}-stage`;

const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44);
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9);
const brief = new TextEncoder().encode(JSON.stringify({ brief: "spike", marker: "FILES: out" }));

let failures = 0;
function check(ok: boolean, what: string, detail: unknown = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok || detail === "" ? "" : ` (${JSON.stringify(detail)})`}`);
  if (!ok) failures++;
}

/** Waits for a condition pushed by the broker; fails after --timeout instead of sleeping a fixed time. */
const waiters = new Set<() => void>();
const poke = () => { for (const wake of [...waiters]) wake(); };
async function until<T>(what: string, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, Math.max(1, deadline - Date.now()));
      function done() { clearTimeout(timer); waiters.delete(done); resolve(); }
      waiters.add(done);
    });
  }
}

function appCall(credential: string, path: string, body?: BodyInit) {
  return fetch(base + path, { method: body === undefined ? "GET" : "POST", body,
    headers: { authorization: `Bearer ${credential}` } });
}

const sessions = new Map<string, string>();
function actorHeaders(actor: string) {
  if (!sessions.has(actor)) sessions.set(actor, crypto.randomUUID());
  return { authorization: `Bearer ${token(actor)}`, "x-ticket-session": sessions.get(actor)!,
    "x-ticket-client": actor === coordinator ? "claude-channel" : "codex-worker",
    "x-ticket-capabilities": actor === coordinator ? "questions" : "ask-master" };
}
async function tool(actor: string, name: string, args: object) {
  const response = await fetch(`${base}/v1/tools/${name}`, { method: "POST", headers: actorHeaders(actor), body: JSON.stringify(args) });
  if (!response.ok) throw new Error(`${actor} ${name}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<any>;
}

// The app's live stream: every SSE frame in arrival order.
type Frame = { kind: string; data: any };
const frames: Frame[] = [];
async function readStream(credential: string, abort: AbortSignal) {
  const response = await fetch(base + "/api/stream", { headers: { authorization: `Bearer ${credential}` }, signal: abort });
  if (!response.ok || !response.body) throw new Error(`app stream: ${response.status}`);
  const decoder = new TextDecoder();
  let buffer = "";
  frames.push({ kind: "open", data: null });
  poke();
  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const kind = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (kind && data !== undefined) { frames.push({ kind, data: JSON.parse(data) }); poke(); }
      }
    }
  } catch (error) { if (!abort.aborted) throw error; }
}

// The fake worker is online (its watcher connected) before the app assigns, as a real adapter is.
const workerSocket = new WebSocket(base.replace(/^http/, "ws") + "/v1/events", { headers: actorHeaders(worker) });
await new Promise<void>((resolve, reject) => { workerSocket.once("open", () => resolve()); workerSocket.once("error", reject); });

const appToken = token(app), otherToken = token(other);
const abort = new AbortController();
const streaming = readStream(appToken, abort.signal);
await until("the app stream to open", () => frames.length ? true : undefined);

// The coordinator's watcher: it must receive nothing that names the app ticket.
const socket = new WebSocket(base.replace(/^http/, "ws") + "/v1/events", { headers: actorHeaders(coordinator) });
const coordinatorFrames: string[] = [];
socket.on("message", message => coordinatorFrames.push(message.toString()));
await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });

try {
  // App: stage the brief and create the ticket with it bound as input.
  const staged = await appCall(appToken, "/api/files?name=brief.json", brief);
  check(staged.status === 201, "app stages brief.json", staged.status);
  const input = (await staged.json()) as { id: number; mime: string };
  check(input.mime === "application/json", "staged brief is application/json", input);
  const created = await appCall(appToken, "/api/tickets", JSON.stringify({
    id: ticket, worker, goal, size: "S", files: [input.id], body: "Spike brief: draw two thumbnails.\nFILES: out" }));
  check(created.status === 200, `app creates ${ticket}`, created.status === 200 ? "" : await created.text());

  // Fake worker: claim, read the input, upload two images while running.
  await tool(worker, "list_tasks", {});
  const claimed = await tool(worker, "claim_task", { id: ticket });
  check(claimed.claimed_now === true, "fake worker claims the ticket", claimed);
  const workerGet = (path: string) => fetch(base + path, { headers: actorHeaders(worker) });
  const inputs = await (await workerGet(`/v1/tickets/${ticket}/files?direction=in`)).json() as any;
  check(inputs.files?.length === 1 && inputs.files[0].name === "brief.json", "worker lists the bound input", inputs);
  const inputBytes = new Uint8Array(await (await workerGet(`/v1/tickets/${ticket}/files/${inputs.files[0].id}`)).arrayBuffer());
  check(Buffer.from(inputBytes).equals(Buffer.from(brief)), "worker downloads the input bytes");

  const outputs = [
    { name: "thumb-1.png", bytes: png, mime: "image/png" },
    { name: "thumb-2.png", bytes: jpeg, mime: "image/jpeg" }, // JPEG data under a .png name (Review Focus 2)
  ];
  const seen: { id: number; name: string; mime: string; at: number }[] = [];
  for (const out of outputs) {
    const uploaded = await fetch(`${base}/v1/tickets/${ticket}/files?name=${out.name}`,
      { method: "POST", headers: actorHeaders(worker), body: out.bytes });
    check(uploaded.status === 201, `worker uploads ${out.name}`, uploaded.status);
    const index = await until(`ticket_file ${out.name}`, () => {
      const at = frames.findIndex(f => f.kind === "ticket_file" && f.data.ticket_id === ticket && f.data.file?.name === out.name);
      return at >= 0 ? at : undefined;
    });
    const { file } = frames[index].data;
    seen.push({ ...file, at: index });
    check(file.mime === out.mime && file.bytes === out.bytes.byteLength, `ticket_file ${out.name} carries mime ${out.mime}`, file);
    const view = await (await appCall(appToken, `/api/tickets/${ticket}`)).json() as any;
    check(view.ticket?.status === "running", `ticket still running when ${out.name}'s event arrived`, view.ticket?.status);
  }

  const finished = await tool(worker, "finish_task", { id: ticket, status: "done", result: "Two thumbnails uploaded." });
  check(finished.status === "done" || finished.ok !== false, "fake worker finishes the ticket", finished);
  const finishedAt = await until("the finished event on the app stream", () => {
    const at = frames.findIndex(f => f.kind === "event" && f.data.ticket_id === ticket && f.data.kind === "finished");
    return at >= 0 ? at : undefined;
  });
  check(seen.every(file => file.at < finishedAt), "both ticket_file events arrived before the finished event",
    { files: seen.map(file => file.at), finishedAt });

  // App downloads: the right bytes and the sniffed content type.
  for (const [i, out] of outputs.entries()) {
    const response = await appCall(appToken, `/api/tickets/${ticket}/files/${seen[i].id}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    check(response.status === 200 && response.headers.get("content-type") === out.mime
      && Buffer.from(bytes).equals(Buffer.from(out.bytes)), `app downloads ${out.name} as ${out.mime}`,
      { status: response.status, type: response.headers.get("content-type") });
  }
  const listed = await (await appCall(appToken, `/api/tickets/${ticket}/files`)).json() as any;
  check(listed.files?.filter((f: any) => f.direction === "out").length === 2, "app lists two output files", listed);

  // Scoping: another app sees nothing; this app cannot read a coordinator ticket.
  for (const path of [`/api/tickets/${ticket}`, `/api/tickets/${ticket}/files`, `/api/tickets/${ticket}/files/${seen[0].id}`,
    `/api/tickets?goal=${goal}`]) {
    const response = await appCall(otherToken, path);
    check(response.status === 404, `${other} GET ${path} is 404`, response.status);
  }
  const otherCancel = await appCall(otherToken, `/api/tickets/${ticket}/cancel`, "{}");
  check(otherCancel.status === 404, `${other} cancel of ${ticket} is 404`, otherCancel.status);
  const plain = `stage-plain-${run}`;
  await tool(coordinator, "assign_task", { id: plain, worker, body: "plain coordinator ticket" });
  for (const path of [`/api/tickets/${plain}`, `/api/tickets/${plain}/files`]) {
    const response = await appCall(appToken, path);
    check(response.status === 404, `${app} GET ${path} (coordinator ticket) is 404`, response.status);
  }

  if (opt["database-url-file"]) {
    const { connect } = await import("../ts/db");
    const sql = connect(readFileSync(opt["database-url-file"], "utf8").trim());
    const [row] = await sql`SELECT acknowledged, acked_at IS NOT NULL AS acked, creator FROM tickets WHERE id=${ticket}`;
    check(row?.acknowledged === true && row.acked === true && row.creator === app, "app ticket auto-acknowledged on finish", row);
    await sql.close();
  }

  // No coordinator notification. Reconnect the watcher (unacknowledged results replay first), then let
  // the plain ticket finish: once its result arrives, anything about the app ticket would have too.
  socket.close();
  const reconnect = new WebSocket(base.replace(/^http/, "ws") + "/v1/events", { headers: actorHeaders(coordinator) });
  const replayed: string[] = [];
  reconnect.on("message", message => { replayed.push(message.toString()); poke(); });
  await new Promise<void>((resolve, reject) => { reconnect.once("open", () => resolve()); reconnect.once("error", reject); });
  await tool(worker, "claim_task", { id: plain });
  await tool(worker, "finish_task", { id: plain, status: "done", result: "plain done" });
  await until("the plain ticket's result on the coordinator watcher", () => replayed.some(text => text.includes(plain)) || undefined);
  check(true, "coordinator watcher receives the plain ticket's result (control)");
  reconnect.close();
  await tool(coordinator, "ack_result", { id: plain });
  const leaked = [...coordinatorFrames, ...replayed].filter(text => text.includes(ticket));
  check(leaked.length === 0, "coordinator watcher (live and on reconnect) got nothing about the app ticket", leaked.slice(0, 2));
} catch (error) {
  check(false, "staging run", String(error));
} finally {
  socket.close();
  workerSocket.close();
  abort.abort();
  await streaming.catch(() => {});
  // Leave no pin behind on the throwaway broker.
  for (const actor of sessions.keys()) {
    await fetch(`${base}/v1/session/release`, { method: "POST", headers: actorHeaders(actor), body: "{}" }).catch(() => {});
  }
}
console.log(failures ? `${failures} check(s) failed` : `all checks passed (${ticket})`);
process.exit(failures ? 1 : 0);
